import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('vscode', () => ({
  window: {
    showInputBox: vi.fn(),
    showQuickPick: vi.fn(),
    showInformationMessage: vi.fn(),
    showWarningMessage: vi.fn(),
    showErrorMessage: vi.fn(),
  },
  workspace: {
    getConfiguration: () => ({ get: () => undefined, inspect: () => undefined, update: vi.fn() }),
    onDidChangeConfiguration: () => ({ dispose() {} }),
    workspaceState: { get: () => undefined, update: vi.fn() },
  },
  Uri: { file: (p: string) => ({ fsPath: p }) },
  ExtensionMode: { Production: 1, Development: 2, Test: 3 },
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
}));

// "On Windows without the agent relay": Git for Windows' ssh cannot reach the
// ssh-agent service the keys were loaded into, so for git a key stays locked
// until the session holds its passphrase — whatever `identity ls` reports
// about the agent. (With the relay serving, the agent answers for the key
// and none of this asking happens.)
vi.mock('../../src/session/shell.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/session/shell.js')>()),
  agentUnlocksForGit: () => false,
  gitSshReachesAgent: () => false,
}));

import * as vscode from 'vscode';
import { needsPassphrase, useIdentitySession } from '../../src/commands/identity.js';
import type { CommandDeps } from '../../src/commands/shared.js';

const showInputBox = vscode.window.showInputBox as unknown as ReturnType<typeof vi.fn>;

/** the identity as `identity ls` reports it: an encrypted key, LOADED into the agent */
const identity = {
  id: 'x',
  name: 'Robert',
  email: 'robert@x.com',
  hasKey: true,
  keyEncrypted: true,
  sshKeyPath: '/home/me/.ssh/id_work',
  sshKeyFingerprint: 'SHA256:abc',
  inAgent: true,
};
const row = { payload: { id: 'x' } };

function fakeDeps(passphrases: Map<string, string>): CommandDeps {
  return {
    cli: {
      run: vi.fn(async (args: string[]) =>
        args.join(' ') === 'identity ls'
          ? { ok: true, data: { identities: [identity] } }
          : { ok: true, data: args.includes('--verify') ? { verified: true } : {} },
      ),
    },
    session: { apply: vi.fn(async () => {}), setSigning: vi.fn(async () => {}) },
    provider: undefined,
    sessionPassphrases: passphrases,
    log: { info() {}, warn() {}, error() {} },
  } as unknown as CommandDeps;
}

describe('on Windows without the agent relay, an agent-held key still needs its passphrase for git', () => {
  beforeEach(() => showInputBox.mockReset());

  it('using the identity asks for it — banked once it verifies, then applied', async () => {
    showInputBox.mockResolvedValue('s3cret');
    const deps = fakeDeps(new Map());
    await useIdentitySession(deps, row);
    expect(showInputBox).toHaveBeenCalledTimes(1);
    expect((showInputBox.mock.calls[0][0] as { prompt: string }).prompt).toContain('id_work');
    expect(deps.cli.run).toHaveBeenCalledWith(['identity', 'agent', 'x', '--verify']);
    expect(deps.sessionPassphrases.get('SHA256:abc')).toBe('s3cret');
    expect(deps.session.apply).toHaveBeenCalledWith(identity);
  });

  it('a passphrase banked already (the key was loaded into the agent this session) is not asked for again', async () => {
    const deps = fakeDeps(new Map([['SHA256:abc', 'earlier']]));
    await useIdentitySession(deps, row);
    expect(showInputBox).not.toHaveBeenCalled();
    expect(deps.session.apply).toHaveBeenCalledWith(identity);
  });

  it('Esc applies nothing', async () => {
    showInputBox.mockResolvedValue(undefined);
    const deps = fakeDeps(new Map());
    await useIdentitySession(deps, row);
    expect(deps.session.apply).not.toHaveBeenCalled();
    expect(deps.sessionPassphrases.size).toBe(0);
  });

  it('a config write demands it too, though the CLI reports the key in the agent', () => {
    const r = { ok: true as const, data: { identity, agent: { inAgent: true } } };
    expect(needsPassphrase(r)).toEqual({ fingerprint: 'SHA256:abc', path: '/home/me/.ssh/id_work' });
  });

  it('an unencrypted key, or none, needs nothing', () => {
    expect(needsPassphrase({ ok: true, data: { identity: { ...identity, keyEncrypted: false }, agent: { inAgent: false } } })).toBeUndefined();
    expect(needsPassphrase({ ok: true, data: { identity: { ...identity, hasKey: false }, agent: { inAgent: false } } })).toBeUndefined();
  });
});
