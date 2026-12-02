import { describe, it, expect } from 'vitest';
import { HttpsAuthStore, hostMatches, type SecretStore } from '../../src/https/HttpsAuthStore.js';

/** A SecretStorage stand-in: a Map that survives "reloads" (new store objects). */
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

const ID = 'Alice <alice@x.com>';

describe('HttpsAuthStore — where an identity\'s HTTPS token lives', () => {
  it('remember: the token goes to secret storage encrypted-at-rest by VS Code, nothing else is written', async () => {
    const secrets = fakeSecrets();
    const store = new HttpsAuthStore(secrets);
    await store.set(ID, { username: 'alice', host: 'github.com', mode: 'remember', secret: 'ghp_tok' });

    expect(JSON.parse(secrets.dump()['gitColabor.httpsAuth.' + ID])).toEqual({ username: 'alice', host: 'github.com', mode: 'remember', secret: 'ghp_tok' });
    // the record handed around in memory never carries the secret
    expect(store.get(ID)).toEqual({ username: 'alice', host: 'github.com', mode: 'remember' });
    expect(store.ready(ID, 'github.com')).toBe(true);
    expect(await store.credentials(ID, 'github.com')).toEqual({ username: 'alice', password: 'ghp_tok' });

    // a reload: a fresh store reads it back — the token still on hand
    const reloaded = new HttpsAuthStore(secrets);
    await reloaded.init();
    expect(reloaded.ready(ID, 'github.com')).toBe(true);
    expect(await reloaded.credentials(ID, 'github.com')).toEqual({ username: 'alice', password: 'ghp_tok' });
  });

  it('session: only username/host/mode are stored; the token dies with the window, and comes back when typed again', async () => {
    const secrets = fakeSecrets();
    const store = new HttpsAuthStore(secrets);
    await store.set(ID, { username: 'alice', host: 'github.com', mode: 'session', secret: 'ghp_tok' });
    expect(JSON.parse(secrets.dump()['gitColabor.httpsAuth.' + ID])).toEqual({ username: 'alice', host: 'github.com', mode: 'session' });
    expect(store.ready(ID, 'github.com')).toBe(true);

    // after a reload the record is still there, the token is not
    const reloaded = new HttpsAuthStore(secrets);
    await reloaded.init();
    expect(reloaded.get(ID)).toEqual({ username: 'alice', host: 'github.com', mode: 'session' });
    expect(reloaded.ready(ID, 'github.com')).toBe(false);
    expect(await reloaded.credentials(ID, 'github.com')).toBeUndefined();
    // … until it is typed at the next push
    reloaded.bank(ID, 'ghp_new');
    expect(reloaded.ready(ID, 'github.com')).toBe(true);
    expect(await reloaded.credentials(ID, 'github.com')).toEqual({ username: 'alice', password: 'ghp_new' });
  });

  it('ask: the username is kept, the token never is', async () => {
    const secrets = fakeSecrets();
    const store = new HttpsAuthStore(secrets);
    await store.set(ID, { username: 'alice', host: 'github.com', mode: 'ask', secret: 'typed' });
    expect(JSON.parse(secrets.dump()['gitColabor.httpsAuth.' + ID])).toEqual({ username: 'alice', host: 'github.com', mode: 'ask' });
    expect(store.ready(ID, 'github.com')).toBe(false);
    expect(await store.credentials(ID, 'github.com')).toBeUndefined();
  });

  it('the token is only handed out for the host it was recorded for', async () => {
    const store = new HttpsAuthStore(fakeSecrets());
    await store.set(ID, { username: 'alice', host: 'GitHub.com', mode: 'remember', secret: 'tok' });
    expect(store.ready(ID, 'github.com')).toBe(true); // case aside
    expect(store.ready(ID, 'gitlab.com')).toBe(false);
    expect(await store.credentials(ID, 'gitlab.com')).toBeUndefined();
    // no host recorded = any host
    await store.set('Any <any@x.com>', { username: 'any', host: '', mode: 'remember', secret: 'tok' });
    expect(store.ready('Any <any@x.com>', 'gitlab.com')).toBe(true);
    expect(hostMatches('', undefined)).toBe(true);
  });

  it('re-recording without a token keeps the token and its storage mode — only the username/host change', async () => {
    const secrets = fakeSecrets();
    const store = new HttpsAuthStore(secrets);
    await store.set(ID, { username: 'alice', host: 'github.com', mode: 'remember', secret: 'ghp_tok' });
    await store.set(ID, { username: 'alice-work', host: 'github.com', mode: 'ask' }); // mode ignored: the token decides
    expect(store.get(ID)).toEqual({ username: 'alice-work', host: 'github.com', mode: 'remember' });
    expect(await store.credentials(ID, 'github.com')).toEqual({ username: 'alice-work', password: 'ghp_tok' });
  });

  it('remembering without a token is refused; forgetting removes the stored record', async () => {
    const secrets = fakeSecrets();
    const store = new HttpsAuthStore(secrets);
    await expect(store.set(ID, { username: 'alice', host: '', mode: 'remember' })).rejects.toThrow('no token to remember');
    await store.set(ID, { username: 'alice', host: '', mode: 'remember', secret: 'tok' });
    await store.forget(ID);
    expect(secrets.dump()).toEqual({});
    expect(store.get(ID)).toBeUndefined();
    expect(store.ready(ID, undefined)).toBe(false);
  });

  it('a corrupt stored record is skipped without hiding the others', async () => {
    const secrets = fakeSecrets();
    await secrets.store('gitColabor.httpsAuth.Bad <bad@x.com>', '{not json');
    await secrets.store('gitColabor.httpsAuth.Good <good@x.com>', JSON.stringify({ username: 'g', host: '', mode: 'remember', secret: 'tok' }));
    await secrets.store('unrelated.key', 'x');
    const store = new HttpsAuthStore(secrets);
    await store.init();
    expect(store.get('Bad <bad@x.com>')).toBeUndefined();
    expect(store.ready('Good <good@x.com>', 'anything.example')).toBe(true);
  });

  it('without secret storage everything stays in memory — a "remembered" token lives there for this window', async () => {
    const store = new HttpsAuthStore(undefined);
    await store.init();
    await store.set(ID, { username: 'alice', host: '', mode: 'session', secret: 'tok' });
    expect(store.ready(ID, 'github.com')).toBe(true);
    await store.set('B <b@x.com>', { username: 'b', host: '', mode: 'remember', secret: 'tok' });
    expect(store.ready('B <b@x.com>', '')).toBe(true);
    expect(await store.credentials('B <b@x.com>', '')).toEqual({ username: 'b', password: 'tok' });
    // and is gone with the window
    expect(new HttpsAuthStore(undefined).ready('B <b@x.com>', '')).toBe(false);
  });
});
