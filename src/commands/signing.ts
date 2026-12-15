import * as vscode from 'vscode';
import { existsSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { rowIdentityId, run, type CommandDeps } from './shared.js';
import { signingMismatchAction } from '../config.js';
import { describeSigning, identitySigningKey, signingMatch } from '../session/signing.js';
import { keyLabel } from '../session/keyLabel.js';
import { passphraseCovered } from '../session/keyLock.js';
import { globalConfigKeyPaths } from '../ssh/gitConfig.js';
import { pickKeyFile, type KeyFileCandidate } from '../ssh/pickKeyFile.js';
import type { GpgKeyJson, IdentityJson } from '../types.js';

/**
 * Commit signing follows the identity's layer. A repo-wide identity ("Use
 * for All Windows", written to repo config) signs through repo config via
 * the CLI; otherwise — a window identity, or none at all — signing lives in
 * THIS window's env injection and no config file is written. Returns the
 * repo-wide identity's id when that layer applies.
 */
function repoLayerIdentity(deps: CommandDeps): string | undefined {
  return deps.session.active() ? undefined : deps.provider?.current?.activeIdentity?.id;
}

/** Run a CLI command in every session repo (identity config is session-wide). */
async function inEveryRepo(deps: CommandDeps, args: string[]): Promise<boolean> {
  const roots = deps.git.repoRoots;
  let ok = roots.length > 0;
  for (const root of roots) {
    if ((await run(deps, args, { cwd: root })) === undefined) ok = false;
  }
  return ok;
}

/**
 * Stop signing at the identity's layer. Off means OFF: repo layer pins
 * `commit.gpgsign=false` when global/system config would still sign, the
 * window layer injects it — just dropping our keys would fall back to e.g.
 * a personal GPG key in ~/.gitconfig and keep signing.
 */
export async function stopCommitSigning(deps: CommandDeps): Promise<void> {
  const before = deps.provider?.current?.signing;
  const repoId = repoLayerIdentity(deps);
  if (repoId) {
    if (!(await inEveryRepo(deps, ['identity', 'sign', repoId, '--off']))) return;
  } else {
    await deps.session.setSigning(false);
    // window-layer off drops the per-identity preference too — switching
    // identities must not silently re-enable what was stopped
    const id = deps.provider?.current?.activeIdentity?.id ?? deps.session.get()?.id;
    if (id) await run(deps, ['identity', 'set', id, '--no-sign-commits'], { cwd: deps.git.selectedRepoRoot() });
  }
  // name the config that was signing — it keeps signing everywhere else
  // (other windows, terminal) and surprises users
  const inherited = before?.scope === 'window' ? before.below : before;
  const inheritedLocal = inherited?.scope === 'local' || inherited?.scope === 'worktree';
  const note =
    inherited?.enabled && inheritedLocal
      ? ` — overrides commit.gpgsign=true from ${inherited.scope} config${inherited.origin ? ` (${inherited.origin})` : ''}`
      : '';
  vscode.window.showInformationMessage(`Git Colabor: commit signing off (${repoId ? 'repo config' : 'this window'})${note}.`);
  await deps.provider?.reload();
}

/**
 * Turn signing on for an identity. Two explicit choices:
 *  - `ssh` — an SSH key picked now (candidates include the identity's OWN
 *            auth key first, then store keys, ~/.ssh, and global-config
 *            keys), bound as the identity's dedicated sign key
 *  - `gpg` — a GPG key picked now, bound as the sign key
 * The binding is a PREFERENCE in the store — it re-applies on every later
 * use/session of this identity.
 */
export async function startCommitSigning(deps: CommandDeps, item: unknown, kind: 'ssh' | 'gpg'): Promise<void> {
  const id = rowIdentityId(item);
  if (!id) {
    deps.log.warn('signing command invoked without an identity payload');
    return;
  }
  const data = await run<{ identities: IdentityJson[] }>(deps, ['identity', 'ls']);
  let identity = data?.identities.find((i) => i.id === id);
  if (!identity) return;
  const cwd = deps.git.selectedRepoRoot();

  if (kind === 'ssh') {
    const path = await pickSshKey(deps, identity);
    if (!path) return;
    if ((await run(deps, ['identity', 'set', id, '--sign-key', path], { cwd })) === undefined) return;
    const next = await run<{ identities: IdentityJson[] }>(deps, ['identity', 'ls']);
    identity = next?.identities.find((i) => i.id === id) ?? { ...identity, signKey: { format: 'ssh', path, fingerprint: '' } };
  } else {
    const gpgKey = await pickGpgKey(deps, identity);
    if (!gpgKey) return;
    if (gpgKey !== identity.gpgKey) {
      if ((await run(deps, ['identity', 'set', id, '--gpg-key', gpgKey], { cwd })) === undefined) return;
      identity = { ...identity, signKey: { format: 'openpgp', key: gpgKey } };
    }
  }
  await signWithIdentityKey(deps, identity);
}

/**
 * Pick an SSH key to sign with — the shared key picker (pickKeyFile) with
 * this identity's own keys ranked first, then store keys, then the ~/.ssh
 * scan, and keys referenced by the GLOBAL git config (those appear even when
 * this repo's local config shadows them). Typed paths autocomplete; Browse
 * opens ~/.ssh.
 */
async function pickSshKey(deps: CommandDeps, identity: IdentityJson): Promise<string | undefined> {
  const [data, globalPaths] = await Promise.all([
    run<{ identities: IdentityJson[] }>(deps, ['identity', 'ls']),
    globalConfigKeyPaths(deps.git.gitPath), // the git vscode.git runs — PATH may not have one
  ]);
  const candidates: KeyFileCandidate[] = [];
  const seen = new Set<string>();
  const add = (path: string | undefined, owner: string, detail: string): void => {
    if (!path || seen.has(path) || !existsSync(path)) return;
    seen.add(path);
    candidates.push({ path, label: `$(key) ${basename(path)}`, description: dirname(path), detail });
  };
  // this identity's own keys come first — its auth key is one pick away
  add(identity.sshKeyPath, identity.name, `referenced by ${identity.name} (auth key)`);
  add(identity.signKey?.format === 'ssh' ? identity.signKey.path : undefined, identity.name, `referenced by ${identity.name} (sign key)`);
  for (const i of data?.identities ?? []) {
    if (i.id === identity.id) continue;
    add(i.sshKeyPath, i.name, `referenced by ${i.name}`);
    add(i.signKey?.format === 'ssh' ? i.signKey.path : undefined, i.name, `referenced by ${i.name}`);
  }
  for (const path of globalPaths) {
    add(path, 'global', 'from global git config (not active in this repo)');
  }
  const pick = await pickKeyFile({
    title: 'SSH signing key',
    placeHolder: `SSH key to sign "${identity.name}"'s commits with`,
    candidates,
    openLabel: 'Sign with this key',
  });
  return pick?.kind === 'path' ? pick.path : undefined;
}

/** Turn signing on with the identity's effective key at the identity's layer. */
async function signWithIdentityKey(deps: CommandDeps, identity: IdentityJson): Promise<void> {
  // LAYER: a session identity owns this window (env injection); otherwise
  // the repo's config is the carrier — and `identity sign <B>` may point the
  // repo at ANY identity's key (it writes only the signing keys, never
  // user.name/email), so "sign with B's key" must not silently fall back to
  // a window layer that the terminal and other windows never see

  const signing = identitySigningKey(identity);
  if (!signing) {
    vscode.window.showWarningMessage(`Git Colabor: "${identity.name}" has no usable key to sign with.`);
    return;
  }
  if (signing.format === 'ssh' && !(await ensurePassphrase(deps, identity))) return;
  const keyKind = signing.format === 'openpgp' ? 'GPG' : 'SSH';
  const whose = identity.signKey && identity.signKey.format === 'ssh' && signing.format === 'ssh'
    ? `${identity.name}'s sign key`
    : `"${identity.name}"'s ${keyKind} key`;
  if (deps.session.active()) {
    // signing rides the window identity (the injection lives on it);
    // re-applying also refreshes its key binding. Persist the preference so
    // switching away and back re-enables signing.
    await deps.session.apply(identity);
    await deps.session.setSigning(true);
    await run(deps, ['identity', 'set', identity.id, '--sign-commits'], { cwd: deps.git.selectedRepoRoot() });
    vscode.window.showInformationMessage(`Git Colabor: commits in this window sign with ${whose}.`);
  } else {
    if (!(await inEveryRepo(deps, ['identity', 'sign', identity.id]))) return;
    await run(deps, ['identity', 'set', identity.id, '--sign-commits'], { cwd: deps.git.selectedRepoRoot() });
    vscode.window.showInformationMessage(`Git Colabor: commits in this repo sign with ${whose}.`);
  }
  await deps.provider?.reload();
}

/**
 * Encrypted SSH key held by no agent git's ssh-keygen can reach and nothing
 * banked → collect the passphrase now; commit-time signing reads it through
 * the askpass bridge. Uses the SIGN key's facts when one is bound, else the
 * auth key's.
 */
async function ensurePassphrase(deps: CommandDeps, identity: IdentityJson): Promise<boolean> {
  const signKey = identity.signKey?.format === 'ssh' ? identity.signKey : undefined;
  const fp = signKey?.fingerprint || identity.sshKeyFingerprint;
  const path = signKey?.fingerprint ? signKey.path : identity.sshKeyPath;
  const encrypted = signKey ? !!signKey.encrypted : !!identity.keyEncrypted;
  if (!encrypted || !fp || passphraseCovered(fp, identity.inAgent, (f) => deps.sessionPassphrases.has(f))) return true;
  const pass = await vscode.window.showInputBox({
    prompt: `Passphrase for ${keyLabel(path, fp)}`,
    password: true,
  });
  if (pass === undefined) return false;
  deps.sessionPassphrases.set(fp, pass);
  const v = await deps.cli.run(['identity', 'agent', identity.id, '--verify']);
  if (v.ok && (v.data as { verified?: boolean }).verified === true) return true;
  deps.sessionPassphrases.delete(fp);
  vscode.window.showWarningMessage('Git Colabor: wrong passphrase — signing not enabled.');
  return false;
}

/** Pick a secret GPG key; keys carrying the identity's email come first. */
async function pickGpgKey(deps: CommandDeps, identity: IdentityJson): Promise<string | undefined> {
  const data = await run<{ keys: GpgKeyJson[] }>(deps, ['identity', 'gpg-keys'], { cwd: deps.git.selectedRepoRoot() });
  if (!data) return undefined;
  if (data.keys.length === 0) {
    vscode.window.showWarningMessage('Git Colabor: no secret GPG key found.');
    return undefined;
  }
  const email = identity.email.toLowerCase();
  const items = data.keys
    .map((k) => {
      const owned = k.emails.includes(email);
      return {
        label: `${owned ? '$(pass-filled)' : '$(key)'} ${k.uids[0] ?? k.keyId}`,
        description: k.keyId,
        detail: owned
          ? `belongs to ${identity.email}`
          : `no user id with ${identity.email} — commits will show as Unverified`,
        fingerprint: k.fingerprint,
        owned,
      };
    })
    .sort((a, b) => Number(b.owned) - Number(a.owned));
  const sel = await vscode.window.showQuickPick(items, { placeHolder: `GPG key to sign "${identity.name}"'s commits with` });
  return sel?.fingerprint;
}

/**
 * After an identity switch: when commits would now be signed with a key that
 * is not this identity's (typically a personal GPG key inherited from
 * ~/.gitconfig), reconcile it. gitColabor.signingMismatchAction decides HOW:
 *  - "auto" (default) — signing silently follows the identity: a keyed one
 *    rebinds to its own key (same as picking "Switch to Their Key"), no dialog
 *  - "warn" — a reminder dialog: keep the current (foreign) key, switch to
 *    the identity's key, or stop signing
 */
export async function warnSigningMismatch(deps: CommandDeps): Promise<void> {
  const s = await deps.provider?.reload();
  const active = s?.activeIdentity;
  if (!s || !active) return;
  const row = s.identities.find((i) => i.id === active.id) ?? active;
  if (signingMatch(s.signing, row, s.identities) !== 'mismatch') return;
  const mine = identitySigningKey(row);
  if (signingMismatchAction() === 'auto') {
    // silently follow: rebind to the identity's key (a key-less identity has
    // no key to rebind to — its switch already turned signing off)
    if (mine) await signWithIdentityKey(deps, row);
    return;
  }
  const keep = 'Keep Current Key';
  const sign = 'Switch to Their Key';
  const stop = 'Stop Signing';
  const choice = await vscode.window.showWarningMessage(
    `Git Colabor: "${row.name}"'s commits would be signed with ${describeSigning(s.signing)} — not their key, so they show as Unverified.`,
    ...(mine ? [sign] : []),
    keep,
    stop,
  );
  if (choice === stop) await stopCommitSigning(deps);
  else if (choice === sign && mine) await signWithIdentityKey(deps, row);
  // Keep Current Key — reminder served, the foreign key stays
}
