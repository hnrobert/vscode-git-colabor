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

import * as vscode from 'vscode';
import { useIdentitySession } from '../../src/commands/identity.js';
import type { CommandDeps } from '../../src/commands/shared.js';
import { passphraseCovered } from '../../src/session/keyLock.js';
import { gitSshReachesAgent } from '../../src/session/shell.js';

const showInputBox = vscode.window.showInputBox as unknown as ReturnType<typeof vi.fn>;
const banked = (f: string): boolean => f === 'SHA256:abc';
/** what the gate asks: does an agent holding the key spare the passphrase? — depends on whether git's ssh reaches it */
const agentSpare = (reachable: boolean) => (inAgent: boolean | undefined): boolean => inAgent === true && reachable;

describe('passphraseCovered — what spares the passphrase of an encrypted key', () => {
  it('a passphrase banked in the session', () => {
    expect(passphraseCovered('SHA256:abc', false, banked, agentSpare(false))).toBe(true);
    expect(passphraseCovered('SHA256:other', false, banked, agentSpare(false))).toBe(false);
  });

  it('an agent holding the key — but only one git\'s ssh can reach', () => {
    expect(passphraseCovered('SHA256:x', true, () => false, agentSpare(true))).toBe(true);
    expect(passphraseCovered('SHA256:x', undefined, () => false, agentSpare(true))).toBe(false);
    // Windows: the agent is out of git's reach — the banked passphrase is all there is
    expect(passphraseCovered('SHA256:x', true, () => false, agentSpare(false))).toBe(false);
    expect(passphraseCovered('SHA256:abc', true, banked, agentSpare(false))).toBe(true);
  });

  it('by default the agent counts exactly where git reaches it', () => {
    expect(passphraseCovered('SHA256:x', true, () => false)).toBe(gitSshReachesAgent());
  });
});

describe.skipIf(process.platform === 'win32')('off Windows, an agent-held key needs no passphrase for git', () => {
  const base = {
    id: 'x',
    name: 'Robert',
    email: 'robert@x.com',
    hasKey: true,
    keyEncrypted: true,
    sshKeyPath: '/home/me/.ssh/id_work',
    sshKeyFingerprint: 'SHA256:abc',
  };
  const row = { payload: { id: 'x' } };

  function fakeDeps(inAgent: boolean): CommandDeps {
    return {
      cli: {
        run: vi.fn(async (args: string[]) =>
          args.join(' ') === 'identity ls'
            ? { ok: true, data: { identities: [{ ...base, inAgent }] } }
            : { ok: true, data: { verified: true } },
        ),
      },
      session: { apply: vi.fn(async () => {}), setSigning: vi.fn(async () => {}) },
      provider: undefined,
      sessionPassphrases: new Map(),
      log: { info() {}, warn() {}, error() {} },
    } as unknown as CommandDeps;
  }

  beforeEach(() => showInputBox.mockReset());

  it('the agent answers for it: no prompt', async () => {
    showInputBox.mockResolvedValue('s3cret');
    await useIdentitySession(fakeDeps(true), row);
    expect(showInputBox).not.toHaveBeenCalled();
  });

  it('not in the agent and nothing banked: asked for', async () => {
    showInputBox.mockResolvedValue('s3cret');
    const deps = fakeDeps(false);
    await useIdentitySession(deps, row);
    expect(showInputBox).toHaveBeenCalledTimes(1);
    expect(deps.sessionPassphrases.get('SHA256:abc')).toBe('s3cret');
  });
});
