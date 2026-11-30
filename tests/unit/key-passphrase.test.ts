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
import { promptKeyPassphrase } from '../../src/commands/identity.js';
import type { CommandDeps } from '../../src/commands/shared.js';

const showInputBox = vscode.window.showInputBox as unknown as ReturnType<typeof vi.fn>;

/** just the slice of CommandDeps the prompt reads */
const deps = (): CommandDeps =>
  ({
    sessionPassphrases: new Map(),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn() },
  }) as unknown as CommandDeps;

const key = { keyEncrypted: true, sshKeyFingerprint: 'SHA256:abc' };

describe('promptKeyPassphrase — asked right after an encrypted key is attached', () => {
  beforeEach(() => showInputBox.mockReset());

  it('asks for the passphrase of an encrypted key and banks it for the session', async () => {
    showInputBox.mockResolvedValue('s3cret');
    const d = deps();
    await promptKeyPassphrase(d, key, 'key attached');
    expect(showInputBox).toHaveBeenCalledTimes(1);
    expect((showInputBox.mock.calls[0][0] as { password?: boolean }).password).toBe(true);
    expect(d.sessionPassphrases.get('SHA256:abc')).toBe('s3cret');
    expect(d.log.info).toHaveBeenCalledWith(expect.stringContaining('key attached'));
  });

  it('a plain key never asks', async () => {
    await promptKeyPassphrase(deps(), { keyEncrypted: false, sshKeyFingerprint: 'SHA256:abc' }, 'x');
    await promptKeyPassphrase(deps(), undefined, 'x');
    expect(showInputBox).not.toHaveBeenCalled();
  });

  it('a passphrase banked already (key wizard) is not asked for again', async () => {
    const d = deps();
    d.sessionPassphrases.set('SHA256:abc', 'from-wizard');
    await promptKeyPassphrase(d, key, 'x');
    expect(showInputBox).not.toHaveBeenCalled();
    expect(d.sessionPassphrases.get('SHA256:abc')).toBe('from-wizard');
  });

  it('Esc leaves the key locked (nothing banked — the row keeps its warning)', async () => {
    showInputBox.mockResolvedValue(undefined);
    const d = deps();
    await promptKeyPassphrase(d, key, 'x');
    expect(d.sessionPassphrases.size).toBe(0);
  });

  it('an empty answer is no passphrase for an encrypted key — not banked', async () => {
    showInputBox.mockResolvedValue('');
    const d = deps();
    await promptKeyPassphrase(d, key, 'x');
    expect(d.sessionPassphrases.size).toBe(0);
  });
});
