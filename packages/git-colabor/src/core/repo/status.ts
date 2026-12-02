import { insideWorkTree, topLevel } from '../git/rev.js';
import { remoteOf, type RemoteInfo } from '../git/remote.js';
import { getSelected } from '../coauthors/state.js';
import { listIdentities } from '../identity/map.js';
import { genKey } from '../authors/types.js';
import { readState } from './state.js';
import type { HeldBy } from '../types.js';

export type CoAuthorBrief = { key: string; name: string; email: string };

export type RepoStatus = {
  inRepo: boolean;
  repo: string | null;
  /** the remote a push goes to and how it authenticates (ssh key vs https credentials) */
  remote: RemoteInfo | null;
  activeIdentityId: string | null;
  heldBy: HeldBy | null;
  selected: CoAuthorBrief[];
  available: CoAuthorBrief[];
};

/**
 * Snapshot of a repo's colabor state: active identity, selected + available
 * co-authors. Used by the CLI `identity status` command and (transitively) the extension TreeView.
 */
export async function repoStatus(cwd?: string): Promise<RepoStatus> {
  const inRepo = cwd ? await insideWorkTree(cwd) : false;
  if (!inRepo) {
    return {
      inRepo: false,
      repo: cwd ?? null,
      remote: null,
      activeIdentityId: null,
      heldBy: null,
      selected: [],
      available: [],
    };
  }
  const [state, selected, identityMap, remote, repo] = await Promise.all([
    readState(cwd),
    getSelected(cwd),
    listIdentities(),
    remoteOf(cwd),
    // canonical repo root (topLevel resolves symlinks, e.g. /var →
    // /private/var on macOS) — the standing-down store and every per-repo
    // comparison key off this exact form
    topLevel(cwd),
  ]);
  const selectedEmails = new Set(selected.map((a) => a.email));
  const available = identityMap.identities
    .filter((i) => !selectedEmails.has(i.email))
    .map((i) => ({ key: genKey(i.name, i.email), name: i.name, email: i.email }));
  return {
    inRepo: true,
    repo,
    remote,
    activeIdentityId: state.activeIdentity ?? null,
    heldBy: state.heldBy ?? null,
    selected: selected.map(toBrief),
    available,
  };
}

function toBrief(a: { key: string; name: string; email: string }): CoAuthorBrief {
  return { key: a.key, name: a.name, email: a.email };
}
