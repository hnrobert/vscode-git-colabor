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

type Deps = CommandDeps & { provider: { reload: ReturnType<typeof vi.fn> } };

function depsWith(store: HttpsAuthStore, opts: { httpsRemote?: boolean } = {}): Deps {
  const reload = vi.fn(async () => undefined);
  const remote = opts.httpsRemote === false ? null : { name: 'origin', url: `https://${HOST}/g/r.git`, transport: 'https', host: HOST };
  return {
    httpsAuth: store,
    cli: {
      run: async () => ({
        ok: true,
        data: { identities: [{ id: ID, name: 'Alice', email: 'alice@x.com', hasKey: false, isDefault: false }] },
      }),
    },
    provider: { reload, current: { remote } },
  } as unknown as Deps;
}

const ITEM = { payload: { id: ID } };
const remembered = async (): Promise<{ store: HttpsAuthStore; secrets: ReturnType<typeof fakeSecrets> }> => {
  const secrets = fakeSecrets();
  const store = new HttpsAuthStore(secrets);
  await store.set(ID, { username: 'alice', host: HOST, mode: 'remember', secret: 'ghp_tok' });
  return { store, secrets };
};

beforeEach(() => {
  quickPick.mockReset();
  inputBox.mockReset();
  info.mockReset();
});

describe('Add — nothing recorded yet: straight through, no menu', () => {
  it('username → token → where the token lives; the host comes from the repo', async () => {
    const secrets = fakeSecrets();
    const store = new HttpsAuthStore(secrets);
    const deps = depsWith(store);
    script(['Remember'], ['alice', 'ghp_tok']);

    await changeHttpsAuth(deps, ITEM);

    // the storage picker is the only picker — no menu in between
    expect(quickPick).toHaveBeenCalledTimes(1);
    expect(inputBox).toHaveBeenCalledTimes(2);
    expect(store.get(ID)).toEqual({ username: 'alice', host: HOST, mode: 'remember' });
    expect(await store.credentials(ID, HOST)).toEqual({ username: 'alice', password: 'ghp_tok' });
    expect(deps.provider.reload).toHaveBeenCalled();
    expect(info).toHaveBeenLastCalledWith('Git Colabor: HTTPS credentials for "Alice" set (alice@gitlab.example.com).');
  });

  it('Esc at the token (or at the storage picker) saves nothing', async () => {
    const store = new HttpsAuthStore(fakeSecrets());
    script([], ['alice', undefined]);
    await changeHttpsAuth(depsWith(store), ITEM);

    script([undefined], ['alice', 'tok']);
    await changeHttpsAuth(depsWith(store), ITEM);

    expect(store.get(ID)).toBeUndefined();
    expect(info).not.toHaveBeenCalled();
  });

  it('without an https remote in the window the host is asked once', async () => {
    const store = new HttpsAuthStore(fakeSecrets());
    script(['Never store'], ['alice', 'tok', 'GitLab.Example.com']);

    await changeHttpsAuth(depsWith(store, { httpsRemote: false }), ITEM);

    expect(store.get(ID)).toEqual({ username: 'alice', host: 'gitlab.example.com', mode: 'ask' });
    expect(store.ready(ID, 'gitlab.example.com')).toBe(false); // never stored
  });
});

describe('Change — a record exists: the small menu', () => {
  it('is what opens; its rows show the current state', async () => {
    const { store } = await remembered();
    quickPick.mockImplementationOnce(async (items: Array<{ label: string; description?: string }>) => {
      expect(items.map((i) => [i.label.replace(/\$\([^)]*\) /, ''), i.description])).toEqual([
        ['Username', 'alice'],
        ['Password or Token', 'set'],
        ['Keep Token', 'Remember — encrypted by VS Code'],
        ['No HTTPS Credentials', undefined],
      ]);
      return undefined;
    });

    await changeHttpsAuth(depsWith(store), ITEM);

    expect(inputBox).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });

  it('Username row: the token and its storage mode stay as they are', async () => {
    const { store } = await remembered();
    script(['Username', undefined], ['alice-work']);

    await changeHttpsAuth(depsWith(store), ITEM);

    expect(store.get(ID)).toEqual({ username: 'alice-work', host: HOST, mode: 'remember' });
    expect(await store.credentials(ID, HOST)).toEqual({ username: 'alice-work', password: 'ghp_tok' });
    expect(info).toHaveBeenLastCalledWith(expect.stringContaining('alice-work@gitlab.example.com'));
  });

  it('Password row: the replacement stays where the old token was — not asked again', async () => {
    const { store } = await remembered();
    script(['Password or Token', undefined], ['new']);

    await changeHttpsAuth(depsWith(store), ITEM);

    expect(quickPick).toHaveBeenCalledTimes(2); // the menu twice — no storage picker in between
    expect(await store.credentials(ID, HOST)).toEqual({ username: 'alice', password: 'new' });
  });

  it('"Keep Token" moves the token on hand without retyping it', async () => {
    const { store, secrets } = await remembered();
    script(['Keep Token', 'This session only', undefined], []);

    await changeHttpsAuth(depsWith(store), ITEM);

    expect(store.get(ID)?.mode).toBe('session');
    expect(await store.credentials(ID, HOST)).toEqual({ username: 'alice', password: 'ghp_tok' });
    expect(JSON.parse(Object.values(secrets.dump())[0])).not.toHaveProperty('secret'); // no longer on disk
  });

  it('"No HTTPS Credentials" removes the record', async () => {
    const { store, secrets } = await remembered();
    script(['No HTTPS Credentials'], []);

    await changeHttpsAuth(depsWith(store), ITEM);

    expect(store.get(ID)).toBeUndefined();
    expect(secrets.dump()).toEqual({});
    expect(info).toHaveBeenLastCalledWith('Git Colabor: HTTPS credentials for "Alice" removed.');
  });

  it('Esc inside a step comes back to the menu and changes nothing', async () => {
    const { store } = await remembered();
    script(['Username', undefined], [undefined]);

    await changeHttpsAuth(depsWith(store), ITEM);

    expect(quickPick).toHaveBeenCalledTimes(2);
    expect(store.get(ID)).toEqual({ username: 'alice', host: HOST, mode: 'remember' });
    expect(info).not.toHaveBeenCalled();
  });
});
