import * as vscode from 'vscode';
import { ColaborItem } from './items.js';
import { ReloadRetry } from './ReloadRetry.js';
import { pickRepository } from '../scm/Sync.js';
import { parseCoAuthors } from '../scm/trailers.js';
import { coAuthorMemoryScopeMap } from '../config.js';
import type { CliClient } from '../cli/CliClient.js';
import type { GitApi } from '../git-ext/GitApi.js';
import { hostMatches, type HttpsAuthRecord } from '../https/HttpsAuthStore.js';
import {
  describeSigning,
  overlayWindowSigning,
  sameKey,
  signingMatch,
  signingTooltip,
  type WindowSigning,
} from '../session/signing.js';
import type { StatusIdentityJson, StatusJson } from '../types.js';

type Candidate = { name: string; email: string };

/**
 * TreeDataProvider for the `gitColabor.identitiesView` SCM view. Renders the active identity,
 * the identity list, and one merged co-author list whose rows show `+`/`-` depending on whether
 * that author's trailer is present in the SCM commit-message input. Clicking a row toggles it.
 * Candidates are the priority-filtered identity list
 * (user/machine/workspace settings), and the repo's historical commit authors.
 */
export class IdentityTreeProvider implements vscode.TreeDataProvider<ColaborItem> {
  private readonly _onDidChange = new vscode.EventEmitter<ColaborItem | undefined>();
  readonly onDidChangeTreeData = this._onDidChange.event;

  private status: StatusJson | undefined;
  /** why the last `identity status` failed (`CODE: message`) — shown as rows
   *  instead of a silently blank view; undefined again once a reload succeeds */
  private loadError: string | undefined;
  /** the failed call's error code — `GIT_NOT_FOUND` gets its own guidance rows */
  private loadErrorCode: string | undefined;
  /** per-window identity overlay (see SessionIdentityController); when set it
   *  is displayed as THE active identity without any repo-state backing */
  private sessionOverride: { id: string; name: string; email: string; sshCommand?: string } | undefined;
  /** per-window signing layer, overlaid on the CLI's effective (file-scope) signing */
  private windowSigning: WindowSigning;
  /** authors found in the repo's commit history (`coauthor suggest`) */
  private historyCandidates: Candidate[] = [];
  /** repo root already auto-imported for (identity import is idempotent, run once per repo) */
  private importedRoot: string | undefined;
  /** startup gate: hold the FIRST paint until the repo set is known (see reload) */
  private firstPaintDone = false;
  private startupTimer: NodeJS.Timeout | undefined;
  /** a reload whose CLI call failed is tried again every 5 s until one succeeds
   *  (one attempt per interval — see ReloadRetry; nothing runs while healthy) */
  private readonly reloadRetry = new ReloadRetry(() => void this.reload().catch(() => {}));
  /** window-scoped always-co-authors (set at activation); drives the -aw row bit */
  windowAlways?: { isPinned(email: string): boolean };
  /** set at activation: is this identity's encrypted key locked (no agent git's
   *  ssh can reach holds it, no banked passphrase)? The ACTIVE row swaps ✓ for a
   *  green warning. */
  keyLocked?: (row: StatusIdentityJson) => boolean;
  /** set at activation: each identity's HTTPS credentials (username/host/mode
   *  + whether a token is on hand) — what green means on an https remote */
  httpsAuth?: { get(id: string): HttpsAuthRecord | undefined; ready(id: string, host: string | null | undefined): boolean };
  /** fired after each reload with the latest status (for status bar / SCM sync) */
  readonly onDidReload = new vscode.EventEmitter<StatusJson | undefined>();
  /** most recent status (for the status bar) */
  get current(): StatusJson | undefined {
    return this.status;
  }

  constructor(private readonly cli: CliClient, private readonly git: GitApi) { }

  setSessionOverride(s: { id: string; name: string; email: string; sshCommand?: string } | undefined, signing: WindowSigning): void {
    this.sessionOverride = s;
    this.windowSigning = signing;
  }

  /** Re-fetch `identity status` + repo committers (in parallel) and paint once. */
  async reload(): Promise<StatusJson | undefined> {
    // Startup flash guard: the vscode.git API populates `repositories` a
    // moment after activation, so an immediate first reload resolves no repo
    // (`inRepo=false`) and paints the UNFILTERED machine-wide identity list —
    // every key ever seen — for one frame before the repo view replaces it.
    // Hold the first paint until a repository is known; a grace period (long
    // while the git API itself is still activating) guarantees repo-less
    // workspaces still get their "Open a git repository" hint.
    if (!this.firstPaintDone && !this.git.hasRepositories) {
      if (this.startupTimer === undefined) {
        const apiKnown = this.git.api !== undefined;
        this.startupTimer = setTimeout(
          () => {
            this.startupTimer = undefined;
            this.firstPaintDone = true;
            void this.reload();
          },
          apiKnown ? 2500 : 10_000,
        );
      }
      return undefined;
    }
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = undefined;
    }
    this.firstPaintDone = true;

    const root = this.git.selectedRepoRoot();
    const [statusRes, suggRes] = await Promise.all([
      this.cli.run(['identity', 'status'], { cwd: root }),
      root
        ? this.cli.run(['coauthor', 'suggest', '--json'], { cwd: root }).catch(() => undefined)
        : Promise.resolve(undefined),
    ]);
    this.status = statusRes.ok ? (statusRes.data as StatusJson) : undefined;
    this.loadError = statusRes.ok ? undefined : `${statusRes.error.code}: ${statusRes.error.message}`;
    this.loadErrorCode = statusRes.ok ? undefined : statusRes.error.code;
    // keep trying while the CLI fails; stop the moment it answers again
    if (statusRes.ok) this.reloadRetry.cancel();
    else this.reloadRetry.arm();
    // session-identity overlay: the env-injected per-window identity plays
    // the active role on screen even though repo state says otherwise
    if (this.sessionOverride && this.status) {
      const s = this.sessionOverride;
      const rows = this.status.identities.map((i) => ({ ...i, active: i.id === s.id }));
      const row = rows.find((i) => i.id === s.id);
      const pseudo = {
        id: s.id,
        name: s.name,
        email: s.email,
        hasKey: !!s.sshCommand,
        isDefault: false,
        active: true,
      };
      this.status = {
        ...this.status,
        identities: row ? rows : [...rows, pseudo],
        activeIdentity: row ? { ...row, active: true } : pseudo,
      };
    }
    // (config-derived identities need no overlay: the CLI resolves the active
    // identity FROM git config and reports per-scope ones in configIdentities,
    // which identityItems/filterByPriority render as labeled tier rows)
    // window-scoped signing outranks every config file (env injection), so
    // it replaces the effective state; the file state stays as `below`
    if (this.status) this.status = { ...this.status, signing: overlayWindowSigning(this.status.signing, this.windowSigning) };
    // always set (never leave stale data from a previous repo)
    this.historyCandidates = suggRes?.ok
      ? ((suggRes.data as { candidates?: Candidate[] }).candidates ?? []).map((a) => ({
        name: a.name,
        email: a.email,
      }))
      : [];
    // single paint with complete, correct data for the CURRENT repo
    this._onDidChange.fire(undefined);
    this.onDidReload.fire(this.status);

    // auto-import committers (once per repo, background, idempotent)
    if (root && this.status?.inRepo && root !== this.importedRoot) {
      this.importedRoot = root;
      void this.cli
        .run(['identity', 'import', '--json'], { cwd: root })
        .then((r) => {
          const added = r.ok ? ((r.data as { added?: unknown[] }).added ?? []) : [];
          if (added.length > 0) void this.reload();
        })
        .catch(() => { });
    }
    return this.status;
  }

  refresh(): void {
    this._onDidChange.fire(undefined);
  }

  /**
   * The explicit Reload command resets the once-per-repo history-import
   * guard, so committers that appeared after the last import (e.g. an
   * out-of-band `git config --local` switch + commit) show up without a
   * window restart. Import itself is idempotent.
   */
  forgetImported(): void {
    this.importedRoot = undefined;
  }

  getTreeItem(element: ColaborItem): ColaborItem {
    return element;
  }

  async getChildren(element?: ColaborItem): Promise<ColaborItem[]> {
    if (!this.status) return this.loadError ? this.statusErrorItems() : [];
    if (!element) return this.roots();
    switch (element.kind) {
      case 'identities-group':
        return this.identityItems();
      case 'coauthor-group':
        return this.coAuthorItems();
      default:
        return [];
    }
  }

  /**
   * The view is empty because `identity status` failed: say why instead of a
   * blank panel whose only trace is the output channel. Git that cannot be
   * started is a plain notice — what was tried, nothing to click: VS Code
   * raises its own "Git not found" warning, and this view does not tell
   * people to install things.
   */
  private statusErrorItems(): ColaborItem[] {
    const gitMissing = this.loadErrorCode === 'GIT_NOT_FOUND';
    const every = `${ReloadRetry.INTERVAL_MS / 1000} s`;
    return [
      new ColaborItem(gitMissing ? 'Git not found' : 'Cannot read repository status — retrying', 'status-error', {
        description: this.loadError,
        tooltip: gitMissing
          ? `Git Colabor could not start git, so there is nothing to show.\n\nChecking again every ${every}.`
          : `${this.loadError}\n\nRetrying every ${every}.\nDetails: Git Colabor output channel (View → Output).`,
        icon: gitMissing ? 'warning' : 'error',
      }),
    ];
  }

  dispose(): void {
    this.reloadRetry.cancel();
    if (this.startupTimer) clearTimeout(this.startupTimer);
    this.startupTimer = undefined;
  }

  private roots(): ColaborItem[] {
    const s = this.status!;
    const items: ColaborItem[] = [];

    items.push(
      new ColaborItem('Identity', 'identities-group', {
        collapsible: vscode.TreeItemCollapsibleState.Expanded,
        // count matches what the list actually shows (filtered), not the
        // raw identity map size — prevents "10" in the title vs "1" below
        description: String(this.filterByPriority(s.identities).length),
        icon: 'person',
      }),
    );

    // guidance rows sit BELOW the Identities group; the active identity is
    // marked ✓ inside it, never duplicated at the top.
    if (!s.inRepo) {
      items.push(new ColaborItem('Open a git repository to begin', 'no-identity', { icon: 'info' }));
    } else if (!s.activeIdentity) {
      const empty = this.filterByPriority(s.identities).length === 0;
      if (empty) {
        // nothing to pick — the row itself is the way in (same command as
        // the view-title + button)
        const add = new ColaborItem('No identity active — click to add an identity', 'no-identity', {
          icon: 'warning',
          tooltip: 'Open the Add Identity wizard',
        });
        add.command = { command: 'gitColabor.addIdentity', title: 'Add Identity' };
        items.push(add);
      } else {
        items.push(new ColaborItem('No identity active — pick one above', 'no-identity', { icon: 'warning' }));
      }
    }

    if (s.inRepo) {
      items.push(this.signingItem());
      items.push(
        new ColaborItem('Co-authors', 'coauthor-group', {
          collapsible: vscode.TreeItemCollapsibleState.Expanded,
          description: `${this.inputBoxEmails().size}/${this.coAuthorCandidates().length} in message`,
          icon: 'organization',
        }),
      );
    }
    return items;
  }

  /**
   * The EFFECTIVE commit signing and the layer it comes from (this window /
   * repo config / global / system) — signing is decided by layered git
   * config, so the row names the layer instead of implying colabor owns it.
   * Warns when the key is not the active identity's. Its payload is the
   * active identity, so the identity-row signing commands work here too.
   */
  private signingItem(): ColaborItem {
    const s = this.status!;
    const sg = s.signing;
    const active = s.activeIdentity ? (s.identities.find((i) => i.id === s.activeIdentity!.id) ?? s.activeIdentity) : undefined;
    const match = signingMatch(sg, active, s.identities);
    const item = new ColaborItem('Signing', 'signing', {
      description: describeSigning(sg),
      tooltip: signingTooltip(sg, match, active?.email),
      icon: !sg.enabled ? 'circle-slash' : match === 'mismatch' ? 'warning' : 'verified',
      iconColor: match === 'mismatch' ? 'list.warningForeground' : undefined,
      payload: active ? { id: active.id, name: active.name, email: active.email } : undefined,
    });
    // -on = signing (Stop), -i = an identity is active (Sign with GPG Key…),
    // -k = it has an SSH key, -ss/-sk = already signing with its auth/bound key
    const activeSignKey = active?.signKey;
    item.contextValue =
      'signing' +
      (sg.enabled ? '-on' : '') +
      (active ? '-i' : '') +
      (active?.hasKey ? '-k' : '') +
      (sg.enabled && sg.format === 'ssh' && sameKey(sg.key, active?.sshKeyPath) ? '-ss' : '') +
      (sg.enabled && sg.format === 'ssh' && activeSignKey?.format === 'ssh' && sameKey(sg.key, activeSignKey.path) ? '-sk' : '');
    return item;
  }

  /**
   * Is the current repo a RESERVED repo of this identity (`reservedRepos`,
   * "Where should it live?" → a folder)? Both sides are
   * `git rev-parse --show-toplevel` output; separator style (and, on
   * Windows, case) aside they must compare equal.
   */
  private reservedForThisRepo(id: StatusIdentityJson): boolean {
    const repoKey = (p: string): string => {
      const k = p.replace(/\\/g, '/').replace(/\/+$/, '');
      return process.platform === 'win32' ? k.toLowerCase() : k;
    };
    const here = this.status?.repo;
    return here !== null && here !== undefined && !!id.reservedRepos?.some((r) => repoKey(r) === repoKey(here));
  }

  /**
   * Display priority (what git actually says outranks where the person is
   * remembered): the CURRENT identity (session / highest config in effect) >
   * repo-config identity > global-config identity > "found in vscode memory"
   * > machine store > repo history. Same-email rows collapse into the
   * highest tier (email = the person). Project-scope rows are repo-bound:
   * they show when their email is in this repo's committer history (or git
   * config / VS Code memory vouches for it), OR when this is one of the
   * identity's RESERVED repos (`reservedRepos` — "Where should it live?" → a
   * folder, `--reserved-repo-add`), which is only ever ADDITIVE: a repo whose
   * history knows the identity shows it whatever that list says.
   */
  private filterByPriority(identities: StatusIdentityJson[]): StatusIdentityJson[] {
    const cfg = this.status?.configIdentities;
    const repoCfgId = cfg?.repo?.id;
    const globalCfgId = cfg?.global?.id;
    const repoEmails = new Set(this.historyCandidates.map((c) => c.email.toLowerCase()));
    const inRepo = !!this.status?.inRepo;
    // VS Code settings memory is cross-repo by definition: an identity
    // remembered there ("found in vscode memory") shows in EVERY repo, even
    // when its store scope is project and the person never committed here
    const remembered = new Set(
      [...coAuthorMemoryScopeMap(identities.map((i) => i.email)).entries()]
        .filter(([, m]) => m.user)
        .map(([email]) => email),
    );
    const tier = (id: StatusIdentityJson): number => {
      if (id.active) return 0;
      if (repoCfgId && id.id === repoCfgId) return 1;
      if (globalCfgId && id.id === globalCfgId) return 2;
      if (remembered.has(id.email.toLowerCase())) return 3;
      return id.scope === 'machine' ? 4 : 5;
    };
    const sorted = [...identities].sort((a, b) => tier(a) - tier(b));
    const seen = new Set<string>();
    const out: StatusIdentityJson[] = [];
    for (const id of sorted) {
      // (name, email) is the identity's primary key: exact duplicates
      // (a keyed row and a keyless row for the same person, imported vs
      // manually added) collapse into one; the same email with a DIFFERENT
      // name is a different identity and stays visible.
      const personKey = `${id.name.trim().toLowerCase()}|${id.email.toLowerCase()}`;
      if (id.active) {
        seen.add(personKey);
        if (id.sshKeyPath) seen.add(`${id.name}|${id.sshKeyPath}|${id.host ?? ''}`);
        out.push(id);
        continue;
      }
      // project-scope rows are repo-bound: WITHOUT a repo they never show at
      // all; with one, when the repo's committers (or vscode memory / config
      // tiers below) vouch for them — or when this is a reserved repo of
      // theirs, before the first commit here
      const isProject = id.scope === 'project';
      const email = id.email.toLowerCase();
      if (isProject && !this.reservedForThisRepo(id) && tier(id) > 2 && (!inRepo || !repoEmails.has(email)) && !remembered.has(email)) continue;
      if (isProject && !inRepo) continue;
      const key = id.sshKeyPath ? `${id.name}|${id.sshKeyPath}|${id.host ?? ''}` : personKey;
      if (seen.has(key) || seen.has(personKey)) continue;
      seen.add(key);
      seen.add(personKey);
      out.push(id);
    }
    return out.sort((a, b) => tier(a) - tier(b));
  }

  /**
   * Identity rows filtered by the priority display rule:
   *   machine (identities.json) > project (repo scan)
   * "vscode memory" is a display flag layered on top (settings-remembered
   * rows keep their machine/project store scope), not a priority level.
   * A lower-priority identity is HIDDEN when a higher-priority one has the
   * same name + key + remote. Identities with no key and no remote match by
   * email. The active identity always shows regardless of scope.
   */
  private identityItems(): ColaborItem[] {
    const s = this.status!;
    const memoryMap = coAuthorMemoryScopeMap(s.identities.map((i) => i.email));
    const visible = this.filterByPriority(s.identities);
    return visible.map((i) => {
      // the effective signing key is this identity's own SSH / GPG key
      // (sameKey ignores the .pub sibling used for agent-based signing).
      // signKey comes from the keyBindings table via the CLI's ls/status JSON.
      const sk = i.signKey;
      const signsAuthKey = s.signing.enabled && s.signing.format === 'ssh' && sameKey(s.signing.key, i.sshKeyPath);
      const signsBoundKey = s.signing.enabled && s.signing.format === 'ssh' && sk?.format === 'ssh' && sameKey(s.signing.key, sk.path);
      const signsSsh = signsAuthKey || signsBoundKey;
      const signsGpg = s.signing.enabled && s.signing.format === 'openpgp'
        && (sameKey(s.signing.key, (i as { gpgKey?: string }).gpgKey) || (sk?.format === 'openpgp' && sameKey(s.signing.key, sk.key)));
      const signingWithThisKey = signsSsh || signsGpg;
      // the active row is a plain CHECK; when its encrypted key is locked
      // (passphrase skipped) it becomes a GREEN WARNING instead — click the
      // row to re-enter. Green otherwise means "ready to push as this
      // identity over THIS repo's transport": the SSH key on an ssh remote,
      // HTTPS credentials for the remote's host on an https one.
      const locked = i.active && this.keyLocked?.(i) === true;
      const icon = locked ? 'warning' : i.active ? 'check' : 'account';
      const remote = s.remote;
      const httpsTransport = remote?.transport === 'https' || remote?.transport === 'http';
      const https = this.httpsAuth?.get(i.id);
      const httpsReady = !!https && this.httpsAuth?.ready(i.id, remote?.host) === true;
      const green = locked || (httpsTransport ? httpsReady : i.hasKey);
      const httpsNote = !https
        ? ''
        : ` · https ${https.username}@${https.host || '*'}${
            httpsReady ? '' : !hostMatches(https.host, remote?.host) ? ' (other host)' : ' (asks on push)'
          }`;
      // source label reflects where this identity was found — git config
      // scopes outrank every memory: the config file itself vouches for the
      // person, and the row's Unset actions target exactly that file
      const cfg = s.configIdentities;
      const isRepoCfg = !!cfg?.repo?.id && i.id === cfg.repo.id;
      const isGlobalCfg = !!cfg?.global?.id && i.id === cfg.global.id;
      const saved = memoryMap.get(i.email.toLowerCase()) ?? { user: false, workspace: false };
      const sourceLabel = isRepoCfg
        ? 'found in repo config'
        : isGlobalCfg
          ? 'found in git global config'
          : saved.user
            ? 'found in vscode memory'
            : i.scope === 'machine'
              ? 'found in machine memory'
              : this.reservedForThisRepo(i)
                ? 'reserved for this repo'
                : 'found in repo history';
      const item = new ColaborItem(i.name, i.active ? 'active-identity' : 'identity', {
        description: `${i.alias ? `${i.alias} · ` : ''}${i.email} · ${sourceLabel}${i.isDefault ? ' · default' : ''}${i.disabled ? ' · disabled' : ''}${i.inAgent ? ' · in agent' : ''}${locked ? ' · key locked' : ''}${httpsNote}${this.sessionOverride?.id === i.id ? ' · session only' : ''}`,
        tooltip: `${i.name} <${i.email}>${i.alias ? ` — ${i.alias}` : ''}${i.sshKeyPath ? `\n${i.sshKeyPath}${i.sshKeyFingerprint ? `\n${i.sshKeyFingerprint}` : ''}` : i.sshKeyFingerprint ? `\n${i.sshKeyFingerprint}` : ''}${i.active ? '\n(active)' : ''}${signingWithThisKey ? '\n(signing commits)' : ''}${i.inAgent ? '\n(key in ssh-agent)' : ''}${https ? `\nHTTPS auth: ${https.username}@${https.host || 'any host'}` : ''}\n(${sourceLabel})${isRepoCfg ? "\n(named by this repo's git config)" : ''}${isGlobalCfg ? '\n(named by the global git config)' : ''}${i.disabled ? '\n(disabled — click to retry with a passphrase)' : ''}${locked ? '\n(⚠ key locked — click the row to enter its passphrase)' : ''}`,
        icon,
        iconColor: green ? 'gitDecoration.addedResourceForeground' : undefined,
        payload: { id: i.id, name: i.name, email: i.email },
      });
      // contextValue bits drive the right-click menus: -rv = remembered in
      // vscode settings (a settings-layer flag — the inspect() API only
      // surfaces the highest-priority effective layer, so user/workspace
      // merge into one "vscode memory" label), -rm = machine scope,
      // -k = usable key, -a = key loaded in
      // ssh-agent, -cr/-cg = named by the repo-local / global git config
      // (drives the Unset-in-config menu items), -ss = commits sign with
      // this identity's AUTH key, -sk = with its BOUND sign key
      // (keyBindings), -sg = with its GPG key, -h = HTTPS credentials recorded
      const rememberedInVSCode = saved.user;
      const isMachineScope = i.scope === 'machine';
      item.contextValue =
        item.kind +
        (rememberedInVSCode ? '-rv' : '') +
        (isMachineScope ? '-rm' : '') +
        (i.hasKey ? '-k' : '') +
        (https ? '-h' : '') +
        (i.inAgent ? '-a' : '') +
        (isRepoCfg ? '-cr' : '') +
        (isGlobalCfg ? '-cg' : '') +
        (signsAuthKey ? '-ss' : '') +
        (signsBoundKey ? '-sk' : '') +
        (signsGpg ? '-sg' : '');
      // clicking a non-active row applies it; the ACTIVE row is a no-op
      // EXCEPT when its key is locked — re-applying the same identity
      // re-runs the passphrase prompt (the row's tooltip promises exactly that)
      if (!i.active || locked) {
        item.command = { command: 'gitColabor._useIdentityById', title: 'Use Identity', arguments: [i.id] };
      }
      return item;
    });
  }

  /**
   * Merged, email-deduped co-author candidates, ordered by proximity:
   * current selection → priority-filtered identities
   * (minus the currently-active one — you don't co-author yourself) →
   * remembered co-authors (all settings layers) → repo commit history.
   */
  /**
   * Co-author candidates STRICTLY mirror the identity display list (same
   * priority filter, same dedup) minus the currently active identity. No
   * .git-coauthors, no settings memory, only what appears
   * in the Identities group can be a co-author.
   */
  private coAuthorCandidates(): Candidate[] {
    const s = this.status;
    if (!s) return [];
    const activeEmail = s.activeIdentity?.email.toLowerCase();
    return this.filterByPriority(s.identities)
      .filter((i) => i.email.toLowerCase() !== activeEmail)
      .map((i) => ({ name: i.name, email: i.email }));
  }

  /**
   * One merged co-author list. Each row's icon is `-` when the author's
   * trailer is present in the SCM commit-message input, `+` otherwise;
   * clicking toggles it. The contextValue carries which memory scopes
   * (user/machine/workspace) remember the author, driving the right-click
   * save/remove menu items.
   */
  private coAuthorItems(): ColaborItem[] {
    const candidates = this.coAuthorCandidates();
    if (candidates.length === 0) {
      return [
        new ColaborItem('No co-authors found — add identities or commit with others', 'no-identity', {
          icon: 'info',
        }),
      ];
    }
    const present = this.inputBoxEmails();
    // the persistent repo selection (colabor.selected — what Solo clears):
    // these authors are in EVERY commit message until soloed
    const always = new Set(candidates.filter((a) => this.windowAlways?.isPinned(a.email)).map((a) => a.email.toLowerCase()));
    const items: ColaborItem[] = [];
    for (const a of candidates) {
      const id = a.email.toLowerCase();
      const isInMessage = present.has(id);
      const isAlways = always.has(id);
      const item = new ColaborItem(a.name, 'coauthor-item', {
        description: `${a.email}${isAlways ? ' · always' : ''}`,
        tooltip: `${a.name} <${a.email}>\nclick to ${isInMessage ? 'remove' : 'append'} in the commit message${isAlways ? '\nalways included — Solo clears' : ''}`,
        icon: isInMessage ? 'diff-remove' : 'diff-insert',
        contextValue: `coauthor-item${isAlways ? '-aw' : ''}`,
        payload: { name: a.name, email: a.email },
      });
      item.command = {
        command: 'gitColabor._toggleCoAuthor',
        title: isInMessage ? 'Remove co-author' : 'Add co-author',
        arguments: [a.name, a.email],
      };
      items.push(item);
    }
    return items;
  }

  /** Lowercased emails of the co-author trailers currently in the SCM input box. */
  private inputBoxEmails(): Set<string> {
    const value = pickRepository(this.git)?.inputBox.value ?? '';
    return new Set(parseCoAuthors(value).map((a) => a.email.toLowerCase()));
  }
}
