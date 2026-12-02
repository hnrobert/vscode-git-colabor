/**
 * HTTPS credentials per identity — the username/password (or personal access
 * token) git needs for an https remote, the counterpart of an identity's SSH
 * key on an ssh one.
 *
 * WHERE THE SECRET LIVES is the user's call, asked when it is entered:
 *  - remember: VS Code's SecretStorage — encrypted by the OS keychain
 *    (Electron safeStorage), stored on the CLIENT machine even in a remote
 *    window, never synced, never in a config file;
 *  - session: this window's memory, like SSH key passphrases;
 *  - ask: not kept at all — typed at every push.
 * The username, host and mode are not secret and always survive a reload.
 * Nothing here is ever written to identities.json or a git config.
 */

export type HttpsAuthMode = 'remember' | 'session' | 'ask';

/** An identity's HTTPS credentials, minus the secret. */
export type HttpsAuthRecord = {
  username: string;
  /** the host the credentials work on ('' = any) */
  host: string;
  mode: HttpsAuthMode;
};

/** The slice of VS Code's SecretStorage this store uses (tests hand in a Map-backed fake). */
export type SecretStore = {
  get(key: string): PromiseLike<string | undefined>;
  store(key: string, value: string): PromiseLike<void>;
  delete(key: string): PromiseLike<void>;
  keys(): PromiseLike<string[]>;
};

type Entry = HttpsAuthRecord & {
  /** a remembered token exists in secret storage */
  stored: boolean;
};

type Stored = HttpsAuthRecord & { secret?: string };

const PREFIX = 'gitColabor.httpsAuth.';
const key = (id: string): string => PREFIX + id;

function parseRecord(raw: string | undefined): Stored | undefined {
  if (!raw) return undefined;
  try {
    const v = JSON.parse(raw) as Partial<Stored>;
    if (typeof v.username !== 'string' || typeof v.host !== 'string') return undefined;
    if (v.mode !== 'remember' && v.mode !== 'session' && v.mode !== 'ask') return undefined;
    return { username: v.username, host: v.host, mode: v.mode, ...(typeof v.secret === 'string' && v.secret ? { secret: v.secret } : {}) };
  } catch {
    return undefined;
  }
}

/** An empty recorded host matches every host; otherwise the names must agree, case aside. */
export function hostMatches(recordHost: string, host: string | null | undefined): boolean {
  if (!recordHost || !host) return true;
  return recordHost.toLowerCase() === host.toLowerCase();
}

export class HttpsAuthStore {
  private readonly entries = new Map<string, Entry>();
  /** session-only tokens — in memory, gone with the window */
  private readonly sessionTokens = new Map<string, string>();
  /** re-render on every change */
  onChange?: () => void;

  constructor(private readonly secrets: SecretStore | undefined) {}

  /** Load what earlier sessions left: the non-secret parts only. */
  async init(): Promise<void> {
    if (!this.secrets) return;
    let keys: string[] = [];
    try {
      keys = await this.secrets.keys();
    } catch {
      return; // storage unavailable — nothing remembered is visible
    }
    for (const k of keys) {
      if (!k.startsWith(PREFIX)) continue;
      try {
        const rec = parseRecord(await this.secrets.get(k));
        if (rec) this.entries.set(k.slice(PREFIX.length), { ...rec, stored: rec.mode === 'remember' && !!rec.secret });
      } catch {
        // one unreadable record must not hide the rest
      }
    }
  }

  get(id: string): HttpsAuthRecord | undefined {
    const e = this.entries.get(id);
    return e ? { username: e.username, host: e.host, mode: e.mode } : undefined;
  }

  /**
   * A token is on hand for a push to `host` right now: remembered or banked
   * for this session — what the tree's green mark means on an https remote.
   */
  ready(id: string, host: string | null | undefined): boolean {
    const e = this.entries.get(id);
    if (!e || !hostMatches(e.host, host)) return false;
    return this.sessionTokens.has(id) || (e.mode === 'remember' && e.stored);
  }

  /** Username + token for a push to `host`, when one is on hand. */
  async credentials(id: string, host: string | null | undefined): Promise<{ username: string; password: string } | undefined> {
    const e = this.entries.get(id);
    if (!e || !hostMatches(e.host, host)) return undefined;
    const banked = this.sessionTokens.get(id);
    if (banked !== undefined) return { username: e.username, password: banked };
    if (e.mode !== 'remember' || !this.secrets) return undefined;
    try {
      const secret = parseRecord(await this.secrets.get(key(id)))?.secret;
      return secret ? { username: e.username, password: secret } : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Record credentials. An omitted `secret` keeps the token already on hand
   * (and with it the mode) — the user only changed the username or host.
   * `remember` throws when there is no token to remember.
   */
  async set(id: string, input: { username: string; host: string; mode: HttpsAuthMode; secret?: string }): Promise<void> {
    const prev = this.entries.get(id);
    const keep = input.secret === undefined && prev !== undefined;
    const mode = keep ? prev.mode : input.mode;
    const secret = input.secret ?? (prev?.stored ? await this.storedSecret(id) : this.sessionTokens.get(id));
    if (mode === 'remember' && !secret) throw new Error('no token to remember');
    // without secret storage nothing can be remembered — a "remembered"
    // token then lives in memory for this window, like a session one
    const persist = this.secrets !== undefined;
    if (this.secrets) {
      await this.secrets.store(key(id), JSON.stringify({ username: input.username, host: input.host, mode, ...(mode === 'remember' && secret ? { secret } : {}) } satisfies Stored));
    }
    this.sessionTokens.delete(id);
    if (secret && (mode === 'session' || (mode === 'remember' && !persist))) this.sessionTokens.set(id, secret);
    this.entries.set(id, { username: input.username, host: input.host, mode, stored: persist && mode === 'remember' && !!secret });
    this.onChange?.();
  }

  /** Drop everything — the secret-storage record and any session token. */
  async forget(id: string): Promise<void> {
    try {
      await this.secrets?.delete(key(id));
    } catch {
      // the record may already be gone; the in-memory view is cleared regardless
    }
    this.sessionTokens.delete(id);
    this.entries.delete(id);
    this.onChange?.();
  }

  /** A token typed at push time for a session-scoped record — kept until the window goes. */
  bank(id: string, secret: string): void {
    if (!this.entries.has(id)) return;
    this.sessionTokens.set(id, secret);
    this.onChange?.();
  }

  private async storedSecret(id: string): Promise<string | undefined> {
    if (!this.secrets) return undefined;
    try {
      return parseRecord(await this.secrets.get(key(id)))?.secret;
    } catch {
      return undefined;
    }
  }
}
