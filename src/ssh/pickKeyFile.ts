import * as vscode from 'vscode';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { githubFetch } from '../config.js';
import { githubOwnerOfKey } from './githubOwners.js';
import {
  expandTilde,
  isPrivateKeyFile,
  lastSeparator,
  nativeStyle,
  pathCompletions,
  type CompletionRow,
  type DirCache,
} from './keyFileCompletions.js';

/**
 * The ONE SSH-private-key picker (auth key, sign key) — a path browser
 * rooted at ~/.ssh. The input is PREFILLED with the absolute `~/.ssh/` path
 * (absolute-path completion from the first keystroke, no tilde ambiguity)
 * and lists that directory: folders first, then classified private keys
 * (encrypted ones locked). Typing narrows by path prefix (labels complete
 * the typed text — the QuickPick input is filter text and hides anything
 * else); a bare word searches the default listing through the platform's
 * own fuzzy filter. Candidates (e.g. the identity's own keys) pin to the
 * top and the extras (Browse / Generate / Paste / No SSH key) pin to the
 * bottom of EVERY listing — `alwaysShow` keeps them above the filter. The
 * highlight starts on the first key, never on a directory or an action. Esc skips.
 */

export type KeyFileCandidate = {
  /** absolute path of an existing private key */
  path: string;
  /** row label, e.g. "$(key) id_ed25519" */
  label: string;
  /** usually the directory */
  description?: string;
  /** e.g. "referenced by Robert He (auth key)" */
  detail?: string;
};

export type KeyFilePick =
  | { kind: 'path'; path: string }
  | { kind: 'generate' }
  | { kind: 'paste' }
  | { kind: 'skip' };

type Item = vscode.QuickPickItem & {
  keyPath?: string;
  /** completion entry: a directory to drill into */
  dirPath?: string;
  /** a path the user typed or browsed to — content-checked before accepting */
  unverified?: boolean;
  generate?: boolean;
  paste?: boolean;
  skip?: boolean;
  browse?: boolean;
};

/**
 * Pick an SSH private key. Returns undefined when cancelled; a `path` result
 * is always a content-checked private key (candidate rows count as checked).
 */
export async function pickKeyFile(opts: {
  title: string;
  placeHolder: string;
  /** pre-ranked known keys pinned to the top (e.g. the identity's own) */
  candidates?: KeyFileCandidate[];
  generate?: boolean;
  paste?: boolean;
  skip?: boolean;
  openLabel?: string;
}): Promise<KeyFilePick | undefined> {
  const cache: DirCache = new Map();
  const home = homedir();
  const sshDir = join(home, '.ssh');
  // native spelling from the first keystroke (`C:\Users\x\.ssh\` on
  // Windows), so what the user sees and what they type are one convention
  const initial = `${sshDir}${nativeStyle.win32 ? '\\' : '/'}`;

  // pinned top: candidates (already ranked)
  const seen = new Set<string>();
  const pinned: Item[] = [];
  for (const c of opts.candidates ?? []) {
    if (!c.path || seen.has(c.path) || !existsSync(c.path)) continue;
    seen.add(c.path);
    pinned.push({ label: c.label, description: c.description, detail: c.detail, keyPath: c.path, alwaysShow: true });
  }
  // pinned bottom: the extras, present in EVERY listing
  const extras: Item[] = [{ label: '$(file) Browse for a key file…', detail: 'pick any private key file on disk', browse: true, alwaysShow: true }];
  if (opts.generate) extras.push({ label: '$(add) Generate New Key…', detail: 'ed25519 / rsa / ecdsa — directory, file name, comment, optional passphrase', generate: true, alwaysShow: true });
  if (opts.paste) extras.push({ label: '$(clippy) Paste Private Key…', detail: 'paste an existing private key, choose where to save it', paste: true, alwaysShow: true });
  // one "no key" entry — Esc is the skip (cancel, change nothing)
  if (opts.skip) extras.push({ label: '$(circle-slash) No SSH key', skip: true, alwaysShow: true });

  const pick = vscode.window.createQuickPick<Item>();
  pick.title = opts.title;
  pick.placeholder = opts.placeHolder;
  pick.value = initial; // absolute ~/.ssh — path completion from the first keystroke

  // GitHub-owner annotation: each listed private key is probed async
  // (`ssh -T git@github.com` → "Hi <username>!"). While probing, the row
  // shows "detecting owner…"; the result replaces it (a key GitHub doesn't
  // know just loses the placeholder). Cached per session, so reopening the
  // picker is instant; disabled with gitColabor.githubFetch.
  const ownerState = new Map<string, 'pending' | string | null>();
  // strip a previous annotation suffix so results can REPLACE the placeholder
  // (and a no-owner result REMOVES it — the state map, not the text, decides)
  const stripOwner = (d: string | undefined): string | undefined =>
    d?.replace(/\s*(→ github\.com\/[A-Za-z0-9-]+|· detecting owner…)\s*$/, '');
  const annotate = (items: Item[]): Item[] =>
    items.map((it) => {
      if (!it.keyPath) return it;
      const state = ownerState.get(it.keyPath);
      if (state === undefined) return it;
      const base = stripOwner(it.detail) ?? '';
      if (state === null) return it.detail === base ? it : { ...it, detail: base };
      return {
        ...it,
        detail:
          state !== 'pending' && typeof state === 'string'
            ? `${base} → github.com/${state}`
            : `${base} · detecting owner…`,
      };
    });
  // re-render the CURRENT listing, preserving the user's cursor:
  // reassigning pick.items resets activeItems to the first row
  const reannotate = (): void => {
    const prev = pick.activeItems[0];
    const next = annotate([...pick.items]);
    pick.items = next;
    if (prev) {
      const same = (i: Item): boolean =>
        i === prev ||
        (!!prev.keyPath && i.keyPath === prev.keyPath) ||
        (!!prev.dirPath && i.dirPath === prev.dirPath) ||
        (!prev.keyPath && !prev.dirPath && i.label === prev.label);
      const match = next.find(same);
      if (match) pick.activeItems = [match];
    }
  };
  const probeOwners = (items: Item[]): void => {
    if (!githubFetch()) return;
    let started = 0;
    for (const it of items) {
      if (!it.keyPath || ownerState.has(it.keyPath)) continue;
      ownerState.set(it.keyPath, 'pending');
      started++;
      void githubOwnerOfKey(it.keyPath).then((login) => {
        ownerState.set(it.keyPath!, login ?? null);
        reannotate();
      });
    }
    if (started > 0) reannotate(); // show the placeholders right away
  };

  const refresh = (value: string): void => {
    pick.busy = true;
    pathCompletions(value, home, cache, sshDir)
      .then((rows: CompletionRow[]) => {
        const items = annotate([
          ...pinned,
          ...rows.map((r) => ({ ...r, unverified: true })),
          ...(rows.length > 0
            ? extras
            : [{ label: `$(error) ${value} — no matches` } as Item, ...extras]),
        ]);
        pick.items = items;
        // Enter lands on the first KEY — that is what the user came for.
        // Directories lead the listing (the agent's socket dir, old-key
        // folders…), and Enter on one of those drills in instead of picking.
        // Nothing to pick → the "no matches" row, never an action row: Enter
        // on "No SSH key" / "Browse…" would do something nobody asked for
        const firstKey = rows.find((r) => !!r.keyPath);
        const active =
          (firstKey && items.find((i) => i.keyPath === firstKey.keyPath)) ||
          (rows.length > 0 ? items[pinned.length] : items[0]);
        pick.activeItems = [active];
        pick.busy = false;
        probeOwners(items);
      })
      .catch((e: unknown) => {
        pick.busy = false;
        vscode.window.showWarningMessage(`Git Colabor: path completion failed: ${e instanceof Error ? e.message : String(e)}`);
      });
  };
  pick.onDidChangeValue(refresh);
  refresh(initial);

  return new Promise<KeyFilePick | undefined>((resolve) => {
    const finish = (r: KeyFilePick | undefined): void => {
      pick.hide();
      resolve(r);
    };
    pick.onDidAccept(async () => {
      const item = pick.activeItems[0];
      if (item?.dirPath) {
        // drills in (onDidChangeValue refreshes), keeping the separator the
        // user is typing — the LAST one in the input, which may end in a prefix
        const sepAt = lastSeparator(pick.value, nativeStyle);
        pick.value = item.dirPath + (sepAt >= 0 ? pick.value.charAt(sepAt) : '/');
        return;
      }
      if (item?.browse) {
        const pickedFile = await vscode.window.showOpenDialog({
          canSelectMany: false,
          openLabel: opts.openLabel ?? 'Use this key',
          title: 'Pick an SSH private key file',
          defaultUri: vscode.Uri.file(existsSync(sshDir) ? sshDir : home),
        });
        const path = pickedFile?.[0]?.fsPath;
        if (!path) return; // dialog cancelled — back to the picker
        finish((await isPrivateKeyFile(path)) ? { kind: 'path', path } : warnNotAKey());
        return;
      }
      if (item?.generate) return finish({ kind: 'generate' });
      if (item?.paste) return finish({ kind: 'paste' });
      if (item?.skip) return finish({ kind: 'skip' });
      if (item?.keyPath) {
        if (item.unverified && !(await isPrivateKeyFile(item.keyPath))) {
          void warnNotAKey();
          return;
        }
        return finish({ kind: 'path', path: item.keyPath });
      }
      // no active item — the typed value itself, when it names a file
      const typed = expandTilde(pick.value.trim(), home);
      if (typed !== '' && existsSync(typed)) {
        finish((await isPrivateKeyFile(typed)) ? { kind: 'path', path: typed } : warnNotAKey());
      }
    });
    pick.onDidHide(() => {
      resolve(undefined);
      pick.dispose();
    });
    pick.show();
  });
}

function warnNotAKey(): undefined {
  vscode.window.showWarningMessage('Git Colabor: that file does not look like a private key (no PRIVATE KEY header).');
  return undefined;
}
