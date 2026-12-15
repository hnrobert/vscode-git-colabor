import { describe, it, expect, vi } from 'vitest';

// The minimum of the `vscode` module the tree provider touches on a render;
// ThemeIcon/ThemeColor remember their ids so a test can read a row's tint
vi.mock('vscode', () => {
  class TreeItem {
    label: string;
    description?: string;
    tooltip?: unknown;
    iconPath?: unknown;
    command?: { command: string; arguments?: unknown[] };
    contextValue?: string;
    constructor(label: string) {
      this.label = label;
    }
  }
  class ThemeColor {
    constructor(public id: string) {}
  }
  class ThemeIcon {
    constructor(public id: string, public color?: ThemeColor) {}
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
    ThemeIcon,
    ThemeColor,
    EventEmitter,
    workspace: { getConfiguration: () => ({ inspect: () => undefined, get: () => [] }) },
  };
});

import { IdentityTreeProvider } from '../../src/tree/IdentityTreeProvider.js';
import { HttpsAuthStore } from '../../src/https/HttpsAuthStore.js';
import type { CliClient } from '../../src/cli/CliClient.js';
import type { GitApi } from '../../src/git-ext/GitApi.js';
import type { RemoteJson, StatusIdentityJson, StatusJson } from '../../src/types.js';

const GREEN = 'gitDecoration.addedResourceForeground';

type Remote = Pick<RemoteJson, 'transport' | 'host'> | null;

/**
 * Four identities seen in one repo: one with only an SSH key, one with
 * HTTPS credentials for this repo's host, one with credentials for another
 * host, and one that never stores its token.
 */
async function harness(remote: Remote) {
  const httpsAuth = new HttpsAuthStore(undefined);
  await httpsAuth.set('Https <https@x.com>', { username: 'alice', host: 'github.com', mode: 'session', secret: 'tok' });
  await httpsAuth.set('Other Host <other@x.com>', { username: 'bob', host: 'gitlab.com', mode: 'remember', secret: 'tok' });
  await httpsAuth.set('Asks <asks@x.com>', { username: 'carol', host: 'github.com', mode: 'ask' });
  const row = (name: string, email: string, extra: Partial<StatusIdentityJson> = {}): StatusIdentityJson => ({
    id: `${name} <${email}>`,
    name,
    email,
    hasKey: false,
    isDefault: false,
    scope: 'machine',
    ...extra,
  });
  const status: StatusJson = {
    repo: '/r',
    inRepo: true,
    remote: remote ? { name: 'origin', url: 'https://x/y.git', ...remote } : null,
    heldBy: null,
    signing: { enabled: false, key: null, format: 'openpgp', scope: null, origin: null },
    activeIdentity: null,
    identities: [
      row('Keyed', 'keyed@x.com', { hasKey: true }),
      row('Https', 'https@x.com'),
      row('Other Host', 'other@x.com'),
      row('Asks', 'asks@x.com'),
    ],
    configIdentities: { repo: null, global: null },
    selected: [],
    available: [],
  };
  const cli = {
    run: async (args: string[]) => {
      if (args[1] === 'status') return { ok: true, data: status };
      if (args[0] === 'coauthor') return { ok: true, data: { candidates: [] } };
      return { ok: true, data: { added: [] } };
    },
  };
  const git = { selectedRepoRoot: () => '/r', hasRepositories: true, api: {}, repoRoots: ['/r'], repositories: [] };
  const provider = new IdentityTreeProvider(cli as unknown as CliClient, git as unknown as GitApi);
  provider.httpsAuth = httpsAuth;
  await provider.reload();
  return provider;
}

type Row = { label: string; green: boolean; description: string; contextValue: string; tooltip: string };

async function rows(provider: IdentityTreeProvider): Promise<Row[]> {
  const group = (await provider.getChildren()).find((i) => i.kind === 'identities-group');
  if (!group) throw new Error('no identities group');
  return (await provider.getChildren(group)).map((i) => ({
    label: String(i.label),
    green: (i.iconPath as { color?: { id: string } } | undefined)?.color?.id === GREEN,
    // a TreeItem description may also be boolean (VS Code's type)
    description: typeof i.description === 'string' ? i.description : '',
    contextValue: i.contextValue ?? '',
    tooltip: String(i.tooltip ?? ''),
  }));
}
const byLabel = async (provider: IdentityTreeProvider, label: string): Promise<Row> => {
  const r = (await rows(provider)).find((x) => x.label === label);
  if (!r) throw new Error(`no row ${label}`);
  return r;
};

describe('the green mark follows the transport the repo pushes over', () => {
  it('https remote: green means HTTPS credentials on hand for that host — an SSH key does not count', async () => {
    const p = await harness({ transport: 'https', host: 'github.com' });
    expect((await byLabel(p, 'Https')).green).toBe(true);
    expect((await byLabel(p, 'Https')).description).toContain('https alice@github.com');
    expect((await byLabel(p, 'Https')).description).not.toContain('asks');
    expect((await byLabel(p, 'Https')).contextValue).toContain('-h'); // drives "Forget HTTPS Credentials"
    expect((await byLabel(p, 'Https')).tooltip).toContain('HTTPS auth: alice@github.com');

    expect((await byLabel(p, 'Keyed')).green).toBe(false);
    expect((await byLabel(p, 'Keyed')).description).not.toContain('https');
    // credentials for another host, or never stored, are not "ready"
    const other = await byLabel(p, 'Other Host');
    expect(other.green).toBe(false);
    expect(other.description).toContain('https bob@gitlab.com (other host)');
    const asks = await byLabel(p, 'Asks');
    expect(asks.green).toBe(false);
    expect(asks.description).toContain('https carol@github.com (asks on push)');
  });

  it('ssh remote: green still means the SSH key; HTTPS credentials are shown but do not count', async () => {
    const p = await harness({ transport: 'ssh', host: 'github.com' });
    expect((await byLabel(p, 'Keyed')).green).toBe(true);
    const https = await byLabel(p, 'Https');
    expect(https.green).toBe(false);
    expect(https.description).toContain('https alice@github.com');
  });

  it('no remote: the SSH key decides, as before', async () => {
    const p = await harness(null);
    expect((await byLabel(p, 'Keyed')).green).toBe(true);
    expect((await byLabel(p, 'Https')).green).toBe(false);
  });
});
