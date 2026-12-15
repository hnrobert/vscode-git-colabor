import { describe, it, expect, vi } from 'vitest';

// The minimum of the `vscode` module the tree provider touches on a render
vi.mock('vscode', () => {
  class TreeItem {
    label: string;
    description?: string;
    tooltip?: unknown;
    iconPath?: unknown;
    command?: { command: string; arguments?: unknown[] };
    constructor(label: string) {
      this.label = label;
    }
  }
  class EventEmitter<T> {
    event = (l: (v: T) => void): { dispose(): void } => {
      void l;
      return { dispose() {} };
    };
    fire(_v: T): void {}
  }
  return {
    TreeItem,
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    ThemeIcon: class {},
    ThemeColor: class {},
    EventEmitter,
    // no remembered identities in any settings layer
    workspace: { getConfiguration: () => ({ inspect: () => undefined, get: () => [] }) },
  };
});

import { IdentityTreeProvider } from '../../src/tree/IdentityTreeProvider.js';
import type { CliClient } from '../../src/cli/CliClient.js';
import type { GitApi } from '../../src/git-ext/GitApi.js';
import type { StatusIdentityJson, StatusJson } from '../../src/types.js';

type Repo = '/r' | '/other';

const row = (name: string, email: string, extra: Partial<StatusIdentityJson> = {}): StatusIdentityJson => ({
  id: `${name} <${email}>`,
  name,
  email,
  hasKey: false,
  isDefault: false,
  scope: 'project',
  ...extra,
});

/** Who has commits where: /r knows "Old Hand" and "Bound Elsewhere"; /other only "Old Hand". */
const HISTORY: Record<Repo, { name: string; email: string }[]> = {
  '/r': [
    { name: 'Old Hand', email: 'old@x.com' },
    { name: 'Bound Elsewhere', email: 'else@x.com' },
  ],
  '/other': [{ name: 'Old Hand', email: 'old@x.com' }],
};

/**
 * A multi-root workspace seen from one repo: "Bound Here" was put on /r's
 * list ("Where should it live?" → that folder), someone else put "Bound
 * Elsewhere" on /other's, "Old Hand" is a plain history import, and
 * "Never Seen" is a project identity no history knows.
 */
function harness(repo: Repo | null = '/r', opts: { listedAs?: string } = {}) {
  const identities = [
    row('Machine', 'machine@x.com', { scope: 'machine' }),
    row('Bound Here', 'here@x.com', { reservedRepos: [opts.listedAs ?? '/r'] }),
    row('Bound Elsewhere', 'else@x.com', { reservedRepos: ['/other'] }),
    row('Old Hand', 'old@x.com'), // history import — no list
    row('Never Seen', 'none@x.com'), // no list, no history anywhere
  ];
  const status: StatusJson = {
    repo,
    inRepo: repo !== null,
    heldBy: null,
    signing: { enabled: false, key: null, format: 'openpgp', scope: null, origin: null },
    activeIdentity: null,
    identities,
    configIdentities: { repo: null, global: null },
    selected: [],
    available: [],
  };
  const cli = {
    run: async (args: string[]) => {
      if (args[1] === 'status') return { ok: true, data: status };
      if (args[0] === 'coauthor') return { ok: true, data: { candidates: repo ? HISTORY[repo] : [] } };
      return { ok: true, data: { added: [] } };
    },
  };
  const git = {
    selectedRepoRoot: () => repo ?? undefined,
    hasRepositories: true,
    api: {},
    repoRoots: ['/r', '/other'],
    repositories: [],
  };
  return new IdentityTreeProvider(cli as unknown as CliClient, git as unknown as GitApi);
}

const identityRows = async (provider: IdentityTreeProvider): Promise<Array<{ label: string; description?: string }>> => {
  const group = (await provider.getChildren()).find((i) => i.kind === 'identities-group');
  if (!group) throw new Error('no identities group');
  // a TreeItem description may also be boolean (VS Code's type)
  return (await provider.getChildren(group)).map((i) => ({ label: String(i.label), description: typeof i.description === 'string' ? i.description : undefined }));
};

const labels = async (provider: IdentityTreeProvider): Promise<string[]> => (await identityRows(provider)).map((r) => r.label);

describe('project-scope identities and their reserved repos (the "Where should it live?" folder entries)', () => {
  it('a reserved repo shows the identity before it has a commit here; reserving never HIDES it where history knows it', async () => {
    const provider = harness();
    await provider.reload();
    // /r is reserved for "Bound Here" → shows without a commit. "Bound Elsewhere" is reserved
    // for the OTHER folder only, but /r's history knows them → shows all the same
    expect(await labels(provider)).toEqual(['Machine', 'Bound Here', 'Bound Elsewhere', 'Old Hand']);
    const rows = await identityRows(provider);
    expect(rows.find((r) => r.label === 'Bound Here')?.description).toContain('reserved for this repo');
    expect(rows.find((r) => r.label === 'Bound Elsewhere')?.description).toContain('found in repo history');
    expect(rows.find((r) => r.label === 'Old Hand')?.description).toContain('found in repo history');
  });

  it('seen from the other folder: its own entry shows, the first folder’s needs history', async () => {
    const provider = harness('/other');
    await provider.reload();
    expect(await labels(provider)).toEqual(['Machine', 'Bound Elsewhere', 'Old Hand']);
    const rows = await identityRows(provider);
    expect(rows.find((r) => r.label === 'Bound Elsewhere')?.description).toContain('reserved for this repo');
  });

  it('a trailing separator in the stored entry is still this repo', async () => {
    const provider = harness('/r', { listedAs: '/r/' });
    await provider.reload();
    expect(await labels(provider)).toContain('Bound Here');
  });

  it('without a repository nothing project-scoped shows, reserved or not', async () => {
    const provider = harness(null);
    await provider.reload();
    expect(await labels(provider)).toEqual(['Machine']);
  });
});
