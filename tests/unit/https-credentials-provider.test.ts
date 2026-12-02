import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('vscode', () => ({
  window: {
    showInputBox: vi.fn(),
    showQuickPick: vi.fn(),
    showInformationMessage: vi.fn(),
    showWarningMessage: vi.fn(),
    showErrorMessage: vi.fn(),
  },
  Uri: { file: (p: string) => ({ fsPath: p }) },
  ProviderResult: undefined,
}));

import * as vscode from 'vscode';
import { registerHttpsAuthProvider } from '../../src/commands/httpsAuth.js';
import { HttpsAuthStore } from '../../src/https/HttpsAuthStore.js';
import type { GitApi } from '../../src/git-ext/GitApi.js';

type Provider = { getCredentials(uri: { scheme: string; authority: string }): Promise<{ username: string; password: string } | undefined> };
const ID = 'Alice <alice@x.com>';

const showInputBox = vscode.window.showInputBox as unknown as ReturnType<typeof vi.fn>;

/** the URI shape vscode.git hands a provider: what git's prompt named */
const uri = (scheme: string, authority: string) => ({ scheme, authority });

function harness(active: () => string | undefined) {
  let captured: Provider | undefined;
  const git = {
    registerCredentialsProvider: (p: Provider) => {
      captured = p;
      return { dispose() {} };
    },
  } as unknown as GitApi;
  const store = new HttpsAuthStore(undefined);
  const d = registerHttpsAuthProvider(git, store, active);
  if (!captured) throw new Error('provider was not registered');
  return { provider: captured, store, disposable: d };
}

describe('the HTTPS credential provider handed to vscode.git', () => {
  beforeEach(() => showInputBox.mockReset());

  it('is registered once and returns the disposable', () => {
    const { disposable } = harness(() => undefined);
    expect(disposable).toBeDefined();
  });

  it('answers only https prompts, only for the active identity, only for its host', async () => {
    const { provider, store } = harness(() => ID);
    await store.set(ID, { username: 'alice', host: 'github.com', mode: 'session', secret: 'tok' });
    // `user@host:port` in the prompt's URL — the host is what was recorded
    expect(await provider.getCredentials(uri('https', 'alice@github.com') as never)).toEqual({ username: 'alice', password: 'tok' });
    expect(await provider.getCredentials(uri('https', 'github.com:443') as never)).toEqual({ username: 'alice', password: 'tok' });
    // another host: nothing — VS Code's own prompt takes over
    expect(await provider.getCredentials(uri('https', 'gitlab.com') as never)).toBeUndefined();
    expect(showInputBox).not.toHaveBeenCalled();
    // ssh remotes and repos without an active identity never see it
    expect(await provider.getCredentials(uri('ssh', 'github.com') as never)).toBeUndefined();
    expect(await (await harness(() => undefined)).provider.getCredentials(uri('https', 'github.com') as never)).toBeUndefined();
  });

  it('"never stored": the token is typed at the prompt and not kept', async () => {
    const { provider, store } = harness(() => ID);
    await store.set(ID, { username: 'alice', host: 'github.com', mode: 'ask' });
    showInputBox.mockResolvedValueOnce('typed');
    expect(await provider.getCredentials(uri('https', 'github.com') as never)).toEqual({ username: 'alice', password: 'typed' });
    expect(store.ready(ID, 'github.com')).toBe(false); // asked again next time
    // cancelled prompt → nothing (git's own error follows)
    showInputBox.mockResolvedValueOnce(undefined);
    expect(await provider.getCredentials(uri('https', 'github.com') as never)).toBeUndefined();
  });

  it('"session only" after a reload: typed once, then banked for the session', async () => {
    const { provider, store } = harness(() => ID);
    await store.set(ID, { username: 'alice', host: 'github.com', mode: 'session' }); // the token died with the last window
    showInputBox.mockResolvedValueOnce('typed');
    expect(await provider.getCredentials(uri('https', 'github.com') as never)).toEqual({ username: 'alice', password: 'typed' });
    expect(store.ready(ID, 'github.com')).toBe(true);
    showInputBox.mockClear();
    expect(await provider.getCredentials(uri('https', 'github.com') as never)).toEqual({ username: 'alice', password: 'typed' });
    expect(showInputBox).not.toHaveBeenCalled(); // on hand now
  });
});
