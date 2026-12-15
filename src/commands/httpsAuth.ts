import * as vscode from 'vscode';
import { hostMatches, type HttpsAuthMode, type HttpsAuthRecord, type HttpsAuthStore } from '../https/HttpsAuthStore.js';
import type { GitApi } from '../git-ext/GitApi.js';
import type { IdentityJson } from '../types.js';
import { rowIdentityId, run, type CommandDeps } from './shared.js';

/**
 * Hand the identity's HTTPS credentials to git. vscode.git asks its
 * registered credential providers for every https username prompt the git
 * it spawns raises (SCM push/pull/fetch, and git in the integrated terminal
 * through its integrated askpass) — the same hook the built-in GitHub
 * sign-in uses. The answer is the ACTIVE identity's credentials when it has
 * any for that host; anything else falls through to VS Code's own prompt,
 * so repos without an HTTPS-enabled identity behave exactly as before.
 */
export function registerHttpsAuthProvider(
  git: GitApi,
  store: HttpsAuthStore,
  activeIdentity: () => string | undefined,
): vscode.Disposable | undefined {
  const provider = {
    async getCredentials(uri: vscode.Uri): Promise<{ username: string; password: string } | undefined> {
      if (uri.scheme !== 'https' && uri.scheme !== 'http') return undefined;
      const host = uri.authority.replace(/^.*@/, '').replace(/:\d+$/, '');
      const id = activeIdentity();
      if (!id) return undefined;
      const ready = await store.credentials(id, host);
      if (ready) return ready;
      // no token on hand — "never stored", or a session token the reload
      // dropped: type it now, each time git asks
      const rec = store.get(id);
      if (!rec || !hostMatches(rec.host, host)) return undefined;
      const secret = await vscode.window.showInputBox({
        prompt: `HTTPS token for ${rec.username}@${host}`,
        password: true,
        ignoreFocusOut: true,
      });
      if (!secret) return undefined;
      if (rec.mode === 'session') store.bank(id, secret);
      return { username: rec.username, password: secret };
    },
  };
  return git.registerCredentialsProvider(provider);
}

/** What the three ways of keeping a token read as in a picker. */
const MODE_LABEL: Record<HttpsAuthMode, string> = {
  remember: 'Remember — encrypted by VS Code',
  session: 'This session only',
  ask: 'Never store',
};

/** The host of the selected repo's https remote, when it is one */
function selectedHttpsHost(deps: CommandDeps): string | undefined {
  const remote = deps.provider?.current?.remote;
  return remote && (remote.transport === 'https' || remote.transport === 'http') ? remote.host ?? undefined : undefined;
}

const pickMode = async (): Promise<HttpsAuthMode | undefined> =>
  (
    await vscode.window.showQuickPick(
      [
        { label: '$(lock) Remember', description: 'encrypted by VS Code', mode: 'remember' as const },
        { label: '$(clock) This session only', description: 'asked again after a reload', mode: 'session' as const },
        { label: '$(eye-closed) Never store', description: 'entered on every push', mode: 'ask' as const },
      ],
      { placeHolder: 'Keep the token?', matchOnDescription: true },
    )
  )?.mode;

/**
 * The host the credentials are for: the selected repo's https remote, else
 * what the record already says, else asked once. undefined = cancelled.
 */
async function hostFor(deps: CommandDeps, existing: HttpsAuthRecord | undefined): Promise<string | undefined> {
  const fromRepo = selectedHttpsHost(deps);
  if (fromRepo) return fromRepo;
  if (existing?.host !== undefined) return existing.host;
  const typed = await vscode.window.showInputBox({
    prompt: 'The host these credentials work on',
    placeHolder: 'github.com — leave empty for any host',
    ignoreFocusOut: true,
  });
  return typed === undefined ? undefined : typed.trim().toLowerCase();
}

/** What the Password row says about the token right now. */
async function tokenState(store: HttpsAuthStore, id: string): Promise<string> {
  const rec = store.get(id);
  if (!rec) return 'not set';
  if (await store.credentials(id, undefined)) return rec.mode === 'session' ? 'set — kept for this session' : 'set';
  return rec.mode === 'ask' ? 'entered on every push' : 'asked on the next push';
}

type Step = 'username' | 'password' | 'storage' | 'clear';

/** Resolve the row's identity; undefined when the row is stale or the CLI fails. */
async function identityOf(deps: CommandDeps, id: string): Promise<IdentityJson | undefined> {
  return (await run<{ identities: IdentityJson[] }>(deps, ['identity', 'ls']))?.identities.find((i) => i.id === id);
}

/** The username input; undefined = cancelled or left empty. */
async function askUsername(identity: IdentityJson, current?: string): Promise<string | undefined> {
  const typed = await vscode.window.showInputBox({
    prompt: `HTTPS username for ${identity.name}`,
    placeHolder: 'login name, or the token name',
    value: current,
    ignoreFocusOut: true,
  });
  return typed === undefined || typed.trim() === '' ? undefined : typed.trim();
}

/** A password/token input; undefined = cancelled or left empty. */
async function askToken(prompt: string, placeHolder?: string): Promise<string | undefined> {
  const typed = await vscode.window.showInputBox({ prompt, placeHolder, password: true, ignoreFocusOut: true });
  return typed ? typed : undefined;
}

/** Store + repaint; false (with the reason shown) when the store refuses. */
async function save(deps: CommandDeps, store: HttpsAuthStore, id: string, input: Parameters<HttpsAuthStore['set']>[1]): Promise<boolean> {
  try {
    await store.set(id, input);
  } catch (e) {
    void vscode.window.showErrorMessage(`Git Colabor: could not store the HTTPS credentials (${e instanceof Error ? e.message : String(e)}).`);
    return false;
  }
  await deps.provider?.reload();
  return true;
}

/**
 * "Add / Change HTTPS Auth Credentials…" — which one it is follows the
 * store, not the menu bit (a row can lag a step behind): nothing recorded
 * yet goes straight through username → token → where the token lives;
 * a record opens the small menu below.
 */
export async function changeHttpsAuth(deps: CommandDeps, item: unknown): Promise<void> {
  const id = rowIdentityId(item);
  const store = deps.httpsAuth;
  if (!id || !store) return;
  const identity = await identityOf(deps, id);
  if (!identity) return;
  if (store.get(id)) return httpsCredentialsMenu(deps, store, id, identity);

  const username = await askUsername(identity);
  if (!username) return;
  const token = await askToken(`Password or personal access token for ${username}@${selectedHttpsHost(deps) ?? 'the host'}`);
  if (!token) return;
  const host = await hostFor(deps, undefined);
  if (host === undefined) return;
  const mode = await pickMode();
  if (!mode) return;
  if (!(await save(deps, store, id, { username, host, mode, secret: token }))) return;
  void vscode.window.showInformationMessage(`Git Colabor: HTTPS credentials for "${identity.name}" set (${username}@${host || 'any host'}).`);
}

/**
 * The menu for an identity that already has HTTPS credentials — the SSH key
 * picker's counterpart for an https remote: each row shows the current state
 * and opens one step, then comes back here (Esc leaves). A step asks only
 * what it does not know yet: the host comes from the selected repo's remote
 * or the record, and a replacement token stays where the old one was —
 * "Keep Token" moves it without retyping.
 */
async function httpsCredentialsMenu(deps: CommandDeps, store: HttpsAuthStore, id: string, identity: IdentityJson): Promise<void> {
  let changed = false;
  for (;;) {
    const rec = store.get(id);
    if (!rec) return;
    const host = rec.host || selectedHttpsHost(deps);
    const items: Array<vscode.QuickPickItem & { step: Step }> = [
      { label: '$(person) Username', description: rec.username, step: 'username' },
      { label: '$(key) Password or Token', description: await tokenState(store, id), step: 'password' },
      { label: '$(lock) Keep Token', description: MODE_LABEL[rec.mode], step: 'storage' },
      { label: '$(circle-slash) No HTTPS Credentials', step: 'clear' },
    ];
    const picked = await vscode.window.showQuickPick(items, {
      title: `HTTPS Credentials — ${identity.name}${host ? ` · ${host}` : ''}`,
      matchOnDescription: true,
    });
    if (!picked) break; // Esc — done
    if (picked.step === 'username') changed = (await setUsername(deps, store, id, identity)) || changed;
    else if (picked.step === 'password') changed = (await setPassword(deps, store, id, rec)) || changed;
    else if (picked.step === 'storage') changed = (await setStorage(deps, store, id, rec)) || changed;
    else {
      await store.forget(id);
      await deps.provider?.reload();
      void vscode.window.showInformationMessage(`Git Colabor: HTTPS credentials for "${identity.name}" removed.`);
      return;
    }
  }
  if (!changed) return;
  const rec = store.get(id);
  void vscode.window.showInformationMessage(
    `Git Colabor: HTTPS credentials for "${identity.name}" — ${rec?.username}@${rec?.host || 'any host'} · ${rec ? MODE_LABEL[rec.mode] : 'none'}.`,
  );
}

/** Username row: the token and its storage mode stay as they are. */
async function setUsername(deps: CommandDeps, store: HttpsAuthStore, id: string, identity: IdentityJson): Promise<boolean> {
  const rec = store.get(id);
  if (!rec) return false;
  const username = await askUsername(identity, rec.username);
  if (!username) return false;
  return save(deps, store, id, { username, host: rec.host, mode: rec.mode });
}

/** Password row: the replacement token stays where the old one was. */
async function setPassword(deps: CommandDeps, store: HttpsAuthStore, id: string, rec: HttpsAuthRecord): Promise<boolean> {
  const token = await askToken(`Password or personal access token for ${rec.username}@${rec.host || selectedHttpsHost(deps) || 'the host'}`, 'replaces the current token');
  if (!token) return false;
  return save(deps, store, id, { ...rec, secret: token });
}

/** "Keep Token" row: move the token on hand to another storage mode — asked for only when none is on hand. */
async function setStorage(deps: CommandDeps, store: HttpsAuthStore, id: string, rec: HttpsAuthRecord): Promise<boolean> {
  const mode = await pickMode();
  if (!mode || mode === rec.mode) return false;
  let secret = (await store.credentials(id, undefined))?.password;
  if (!secret) {
    secret = await askToken(`Password or personal access token for ${rec.username} — to keep it ${mode === 'remember' ? 'on this computer' : 'for this session'}`);
    if (!secret) return false;
  }
  return save(deps, store, id, { ...rec, mode, secret });
}
