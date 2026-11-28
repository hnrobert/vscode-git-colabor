import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The minimum of the `vscode` module the tree provider touches on a reload
// and on a root render — enough to run the REAL provider through
// "CLI fails, fails, recovers".
vi.mock('vscode', () => {
  class TreeItem {
    label: string;
    contextValue?: string;
    description?: string;
    tooltip?: unknown;
    iconPath?: unknown;
    command?: { command: string; arguments?: unknown[] };
    constructor(label: string) {
      this.label = label;
    }
  }
  class EventEmitter<T> {
    listeners: Array<(v: T) => void> = [];
    event = (l: (v: T) => void): { dispose(): void } => {
      this.listeners.push(l);
      return { dispose() {} };
    };
    fire(v: T): void {
      this.listeners.forEach((l) => l(v));
    }
  }
  // constructed with (id, color?) / (id) — the real ones store what the tree renders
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

type Failure = { ok: false; error: { code: string; message: string; exitCode: number }; data: null };

const GENERIC: Failure = { ok: false, error: { code: 'INTERNAL', message: 'unexpected', exitCode: 1 }, data: null };
const GIT_MISSING: Failure = {
  ok: false,
  error: { code: 'GIT_NOT_FOUND', message: 'cannot start git ("git"): spawn git ENOENT', exitCode: 1 },
  data: null,
};
const OK_STATUS = {
  ok: true as const,
  data: {
    repo: '/r',
    inRepo: true,
    signing: { enabled: false, key: null, format: 'openpgp', scope: null, origin: null },
    activeIdentity: null,
    identities: [],
    configIdentities: { repo: null, global: null },
    selected: [],
    available: [],
  },
};
const GIT_MISSING_LABEL = 'Git not found';

/** a provider whose `identity status` fails for the first N calls, then answers */
function harness(failures: number, failure: Failure = GENERIC) {
  let statusCalls = 0;
  const cli = {
    run: async (args: string[]) => {
      if (args[0] === 'identity' && args[1] === 'status') {
        statusCalls++;
        return statusCalls <= failures ? failure : OK_STATUS;
      }
      return { ok: true, data: { candidates: [], added: [] } }; // coauthor suggest / identity import
    },
  };
  const git = { selectedRepoRoot: () => '/r', hasRepositories: true, api: {}, repoRoots: ['/r'], repositories: [] };
  const provider = new IdentityTreeProvider(cli as unknown as CliClient, git as unknown as GitApi);
  return { provider, calls: () => statusCalls };
}

describe('IdentityTreeProvider — reload retry while the CLI fails', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows the cause, retries every 5 s, and stops at the first success', async () => {
    const { provider, calls } = harness(2);

    await provider.reload();
    expect(calls()).toBe(1);
    expect(provider.current).toBeUndefined();
    // the view says WHY it is empty instead of rendering nothing
    const rows = await provider.getChildren();
    expect(rows).toHaveLength(1);
    expect(rows[0].label).toBe('Cannot read repository status — retrying');
    expect(rows[0].description).toBe('INTERNAL: unexpected');

    // not before 5 s …
    await vi.advanceTimersByTimeAsync(4_999);
    expect(calls()).toBe(1);
    // … then exactly one attempt per interval
    await vi.advanceTimersByTimeAsync(1);
    expect(calls()).toBe(2);
    expect(provider.current).toBeUndefined(); // still failing → still the error row
    expect(await provider.getChildren()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls()).toBe(3); // this one succeeds
    expect(provider.current?.repo).toBe('/r');

    // healthy → nothing left to retry, however long we wait
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(calls()).toBe(3);
  });

  it('a failing CLI never exceeds one attempt per interval', async () => {
    const { provider, calls } = harness(Number.MAX_SAFE_INTEGER);
    await provider.reload();
    // UI refreshes keep arriving and keep failing inside the same interval
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(500);
      await provider.reload();
    }
    expect(calls()).toBe(7); // the UI-driven ones only — no extra retries yet
    await vi.advanceTimersByTimeAsync(1_000); // t = 4 s: still nothing
    expect(calls()).toBe(7);
    await vi.advanceTimersByTimeAsync(1_000); // t = 5 s: the ONE scheduled retry
    expect(calls()).toBe(8);
  });

  it('dispose() drops a pending retry', async () => {
    const { provider, calls } = harness(Number.MAX_SAFE_INTEGER);
    await provider.reload();
    provider.dispose();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls()).toBe(1);
  });
});

describe('IdentityTreeProvider — git that cannot be started', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
  });

  it('is a plain notice — what was tried, and nothing to click', async () => {
    const { provider } = harness(Number.MAX_SAFE_INTEGER, GIT_MISSING);
    await provider.reload();

    const rows = await provider.getChildren();
    expect(rows).toHaveLength(1);
    expect(rows[0].label).toBe(GIT_MISSING_LABEL);
    // names the binary that could not be started
    expect(rows[0].description).toBe('GIT_NOT_FOUND: cannot start git ("git"): spawn git ENOENT');
    // no install prompt, no setting to open
    expect(rows[0].command).toBeUndefined();
    expect(rows[0].tooltip).not.toMatch(/install|download|git\.path/i);
  });

  it('keeps retrying while git is missing, and the notice gives way to the normal view once git starts', async () => {
    const { provider, calls } = harness(1, GIT_MISSING);
    await provider.reload();
    expect((await provider.getChildren()).map((r) => r.label)).toEqual([GIT_MISSING_LABEL]);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls()).toBe(2);
    const labels = (await provider.getChildren()).map((r) => r.label);
    expect(labels[0]).toBe('Identity'); // the regular view is back
    expect(labels).not.toContain(GIT_MISSING_LABEL);
  });
});
