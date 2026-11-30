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

const row = (name: string, email: string, extra: Partial<StatusIdentityJson> = {}): StatusIdentityJson => ({
  id: `${name} <${email}>`,
  name,
  email,
  hasKey: false,
  isDefault: false,
  scope: 'project',
  ...extra,
});

/**
 * A multi-root workspace seen from one repo: the user added "Bound Here" to
 * /r, someone else's identity is bound to /other, and the history knows
 * "Old Hand" and — being the same person — "Bound Elsewhere" too.
 */
function harness(repo: '/r' | '/other' | null = '/r', opts: { boundAs?: string } = {}) {
  const inRepo = repo !== null;
  const identities = [
    row('Machine', 'machine@x.com', { scope: 'machine' }),
    row('Bound Here', 'here@x.com', { repos: [opts.boundAs ?? '/r'] }),
    row('Bound Elsewhere', 'else@x.com', { repos: ['/other'] }),
    row('Old Hand', 'old@x.com'), // history import — unbound
    row('Never Seen', 'none@x.com'), // unbound, no history anywhere
  ];
  const status: StatusJson = {
    repo,
    inRepo,
    heldBy: null,
    signing: { enabled: false, key: null, format: 'openpgp', scope: null, origin: null },
    activeIdentity: null,
    identities,
    configIdentities: { repo: null, global: null },
    selected: [],
    available: [],
  };
  const candidates = [
    { name: 'Old Hand', email: 'old@x.com' },
    { name: 'Bound Elsewhere', email: 'else@x.com' },
  ];
  const cli = {
    run: async (args: string[]) => {
      if (args[1] === 'status') return { ok: true, data: status };
      if (args[0] === 'coauthor') return { ok: true, data: { candidates } };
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
  return (await provider.getChildren(group)).map((i) => ({ label: String(i.label), description: i.description }));
};

const labels = async (provider: IdentityTreeProvider): Promise<string[]> => (await identityRows(provider)).map((r) => r.label);

describe('project-scope identities bound to a folder (the "Where should it live?" picker)', () => {
  it('show in that folder only — history no longer decides for them', async () => {
    const provider = harness();
    await provider.reload();
    // "Bound Here" has no commits here and still shows; "Bound Elsewhere" does
    // have commits here and does not — it lives in the other folder
    expect(await labels(provider)).toEqual(['Machine', 'Bound Here', 'Old Hand']);
    const rows = await identityRows(provider);
    expect(rows.find((r) => r.label === 'Bound Here')?.description).toContain('added to this repo');
    expect(rows.find((r) => r.label === 'Old Hand')?.description).toContain('found in repo history');
  });

  it('seen from the other folder the two swap', async () => {
    const provider = harness('/other');
    await provider.reload();
    expect(await labels(provider)).toEqual(['Machine', 'Bound Elsewhere', 'Old Hand']);
  });

  it('a trailing separator in the stored binding is still this repo', async () => {
    const provider = harness('/r', { boundAs: '/r/' });
    await provider.reload();
    expect(await labels(provider)).toContain('Bound Here');
  });

  it('without a repository nothing project-scoped shows, bound or not', async () => {
    const provider = harness(null);
    await provider.reload();
    expect(await labels(provider)).toEqual(['Machine']);
  });
});
