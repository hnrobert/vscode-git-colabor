import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('vscode', () => ({
  window: {
    showQuickPick: vi.fn(),
    showInputBox: vi.fn(),
    showInformationMessage: vi.fn(),
    showWarningMessage: vi.fn(),
    showErrorMessage: vi.fn(),
  },
  Uri: { file: (p: string) => ({ fsPath: p }) },
}));

import * as vscode from 'vscode';
import { changeHttpsAuth } from '../../src/commands/httpsAuth.js';
import { HttpsAuthStore, type SecretStore } from '../../src/https/HttpsAuthStore.js';
import type { CommandDeps } from '../../src/commands/shared.js';

const ID = 'Alice <alice@x.com>';
const HOST = 'gitlab.example.com';
const quickPick = vscode.window.showQuickPick as unknown as ReturnType<typeof vi.fn>;
const inputBox = vscode.window.showInputBox as unknown as ReturnType<typeof vi.fn>;
const info = vscode.window.showInformationMessage as unknown as ReturnType<typeof vi.fn>;

/** A SecretStorage stand-in that survives "reloads". */
function fakeSecrets(): SecretStore & { dump(): Record<string, string> } {
  const map = new Map<string, string>();
  return {
    get: async (k) => map.get(k),
    store: async (k, v) => {
      map.set(k, v);
    },
    delete: async (k) => {
      map.delete(k);
    },
    keys: async () => [...map.keys()],
    dump: () => Object.fromEntries(map),
  };
}

/**
 * Scripted answers, in call order: a string picks the row whose label
 * contains it (menu or storage picker alike), undefined is Esc; the inputs
 * are typed into the input boxes in order.
 */
function script(picks: Array<string | undefined>, inputs: Array<string | undefined>): void {
  const p = [...picks];
  const t = [...inputs];
  quickPick.mockImplementation(async (items: Array<{ label: string }>) => {
    const next = p.shift();
    if (next === undefined) return undefined;
    const hit = items.find((i) => i.label.includes(next));
    if (!hit) throw new Error(`no row "${next}" among: ${items.map((i) => i.label).join(' | ')}`);
    return hit;
  });
  inputBox.mockImplementation(async () => t.shift());
}

function depsWith(store: HttpsAuthStore): CommandDeps & { provider: { reload: ReturnType<typeof vi.fn> } } {
  const reload = vi.fn(async () => undefined);
  return {
    httpsAuth: store,
    cli: {
      run: async () => ({
        ok: true,
        data: { identities: [{ id: ID, name: 'Alice', email: 'alice@x.com', hasKey: false, isDefault: false }] },
      }),
    },
    provider: { reload, current: { remote: { name: 'origin', url: `https://${HOST}/g/r.git`, transport: 'https', host: HOST } } },
  } as unknown as CommandDeps & { provider: { reload: ReturnType<typeof vi.fn> } };
}

const ITEM = { payload: { id: ID } };

beforeEach(() => {
  quickPick.mockReset();
  inputBox.mockReset();
  info.mockReset();
});

describe('the HTTPS credentials menu (the SSH key picker\'s counterpart)', () => {
  it('username then token in one go: the host comes from the repo, the first token is asked where to live', async () => {
    const secrets = fakeSecrets();
    const store = new HttpsAuthStore(secrets);
    const deps = depsWith(store);
    script(['Username', 'Password or Token', 'Remember', undefined], ['alice', 'ghp_tok']);

    await changeHttpsAuth(deps, ITEM);

    expect(store.get(ID)).toEqual({ username: 'alice', host: HOST, mode: 'remember' });
    expect(await store.credentials(ID, HOST)).toEqual({ username: 'alice', password: 'ghp_tok' });
    expect(Object.values(secrets.dump())).toHaveLength(1);
    expect(deps.provider.reload).toHaveBeenCalled();
    expect(info).toHaveBeenLastCalledWith(expect.stringContaining('alice@gitlab.example.com'));
  });

  it('starting from the Password row asks the username first; "Never store" keeps nothing', async () => {
    const secrets = fakeSecrets();
    const store = new HttpsAuthStore(secrets);
    script(['Password or Token', 'Never store', undefined], ['bob', 'tok2']);

    await changeHttpsAuth(depsWith(store), ITEM);

    expect(store.get(ID)).toEqual({ username: 'bob', host: HOST, mode: 'ask' });
    expect(store.ready(ID, HOST)).toBe(false);
    expect(JSON.parse(Object.values(secrets.dump())[0])).not.toHaveProperty('secret');
  });

  it('a username alone opens the record — nothing to keep yet', async () => {
    const store = new HttpsAuthStore(fakeSecrets());
    script(['Username', undefined], ['alice']);

    await changeHttpsAuth(depsWith(store), ITEM);

    expect(store.get(ID)).toEqual({ username: 'alice', host: HOST, mode: 'ask' });
    expect(store.ready(ID, HOST)).toBe(false); // no token → the row is not green
  });

  it('replacing a remembered token is not asked again where to keep it', async () => {
    const store = new HttpsAuthStore(fakeSecrets());
    await store.set(ID, { username: 'alice', host: HOST, mode: 'remember', secret: 'old' });
    script(['Password or Token', undefined], ['new']);

    await changeHttpsAuth(depsWith(store), ITEM);

    expect(quickPick).toHaveBeenCalledTimes(2); // the menu twice — no storage picker in between
    expect(store.get(ID)?.mode).toBe('remember');
    expect(await store.credentials(ID, HOST)).toEqual({ username: 'alice', password: 'new' });
  });

  it('"Keep Token" moves the token on hand without retyping it', async () => {
    const secrets = fakeSecrets();
    const store = new HttpsAuthStore(secrets);
    await store.set(ID, { username: 'alice', host: HOST, mode: 'remember', secret: 'ghp_tok' });
    script(['Keep Token', 'This session only', undefined], []);

    await changeHttpsAuth(depsWith(store), ITEM);

    expect(store.get(ID)?.mode).toBe('session');
    expect(await store.credentials(ID, HOST)).toEqual({ username: 'alice', password: 'ghp_tok' });
    expect(JSON.parse(Object.values(secrets.dump())[0])).not.toHaveProperty('secret'); // no longer on disk
  });

  it('"No HTTPS Credentials" removes the record', async () => {
    const secrets = fakeSecrets();
    const store = new HttpsAuthStore(secrets);
    await store.set(ID, { username: 'alice', host: HOST, mode: 'remember', secret: 'ghp_tok' });
    script(['No HTTPS Credentials'], []);

    await changeHttpsAuth(depsWith(store), ITEM);

    expect(store.get(ID)).toBeUndefined();
    expect(secrets.dump()).toEqual({});
    expect(info).toHaveBeenLastCalledWith('Git Colabor: HTTPS credentials for "Alice" removed.');
  });

  it('Esc inside a step comes back to the menu and changes nothing', async () => {
    const store = new HttpsAuthStore(fakeSecrets());
    await store.set(ID, { username: 'alice', host: HOST, mode: 'ask' });
    script(['Username', undefined], [undefined]);

    await changeHttpsAuth(depsWith(store), ITEM);

    expect(quickPick).toHaveBeenCalledTimes(2);
    expect(store.get(ID)).toEqual({ username: 'alice', host: HOST, mode: 'ask' });
    expect(info).not.toHaveBeenCalled();
  });

  it('the menu shows the current state on its rows', async () => {
    const store = new HttpsAuthStore(fakeSecrets());
    await store.set(ID, { username: 'alice', host: HOST, mode: 'session', secret: 'tok' });
    quickPick.mockImplementationOnce(async (items: Array<{ label: string; description?: string }>) => {
      expect(items.map((i) => [i.label.replace(/\$\([^)]*\) /, ''), i.description])).toEqual([
        ['Username', 'alice'],
        ['Password or Token', 'set — kept for this session'],
        ['Keep Token', 'This session only'],
        ['No HTTPS Credentials', undefined],
      ]);
      return undefined;
    });

    await changeHttpsAuth(depsWith(store), ITEM);

    // with nothing recorded yet the last two rows are not offered
    const empty = new HttpsAuthStore(fakeSecrets());
    quickPick.mockImplementationOnce(async (items: Array<{ label: string; description?: string }>) => {
      expect(items.map((i) => i.label.replace(/\$\([^)]*\) /, ''))).toEqual(['Username', 'Password or Token']);
      return undefined;
    });
    await changeHttpsAuth(depsWith(empty), ITEM);
  });
});
