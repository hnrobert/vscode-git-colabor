import * as vscode from 'vscode';
import { hostMatches, type HttpsAuthMode, type HttpsAuthStore } from '../https/HttpsAuthStore.js';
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

/** the host of the selected repo's https remote, when it is one */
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
 * "Add / Change HTTPS Auth Credentials…": username, then the password/token, then
 * where the token should live. The token field left empty keeps the token
 * already on hand (only the username/host change). Nothing is written to
 * disk until the storage choice is made.
 */
export async function changeHttpsAuth(deps: CommandDeps, item: unknown): Promise<void> {
  const id = rowIdentityId(item);
  const store = deps.httpsAuth;
  if (!id || !store) return;
  const identity = (await run<{ identities: IdentityJson[] }>(deps, ['identity', 'ls']))?.identities.find((i) => i.id === id);
  if (!identity) return;
  const existing = store.get(id);

  const username = await vscode.window.showInputBox({
    prompt: `HTTPS username for ${identity.name}`,
    placeHolder: 'login name, or the token name',
    value: existing?.username,
    ignoreFocusOut: true,
  });
  if (username === undefined) return;
  if (username.trim() === '') {
    void vscode.window.showWarningMessage('Git Colabor: an HTTPS username is required.');
    return;
  }

  const secret = await vscode.window.showInputBox({
    prompt: 'Password or personal access token',
    placeHolder: existing ? 'leave empty to keep the current token' : undefined,
    password: true,
    ignoreFocusOut: true,
  });
  if (secret === undefined) return;
  if (secret === '' && !existing) {
    void vscode.window.showWarningMessage('Git Colabor: a password or token is required.');
    return;
  }

  // the host is the selected repo's when it has an https remote, else what
  // the record already says, else asked once
  let host = selectedHttpsHost(deps) ?? existing?.host ?? '';
  if (!host) {
    const typed = await vscode.window.showInputBox({
      prompt: 'The host these credentials work on',
      placeHolder: 'github.com — leave empty for any host',
      ignoreFocusOut: true,
    });
    if (typed === undefined) return;
    host = typed.trim().toLowerCase();
  }

  // an untouched token field keeps the token and its storage mode
  const mode = secret === '' && existing ? existing.mode : await pickMode();
  if (!mode) return;

  try {
    await store.set(id, { username: username.trim(), host, mode, ...(secret ? { secret } : {}) });
  } catch (e) {
    void vscode.window.showErrorMessage(`Git Colabor: could not store the HTTPS credentials (${e instanceof Error ? e.message : String(e)}).`);
    return;
  }
  await deps.provider?.reload();
  void vscode.window.showInformationMessage(
    `Git Colabor: HTTPS credentials for "${identity.name}" set (${username.trim()}@${host || 'any host'}).`,
  );
}

/** "Forget HTTPS Credentials": the secret-storage record and any session token. */
export async function forgetHttpsAuth(deps: CommandDeps, item: unknown): Promise<void> {
  const id = rowIdentityId(item);
  if (!id || !deps.httpsAuth) return;
  const name = deps.httpsAuth.get(id)?.username;
  await deps.httpsAuth.forget(id);
  await deps.provider?.reload();
  void vscode.window.showInformationMessage(`Git Colabor: HTTPS credentials${name ? ` for ${name}` : ''} forgotten.`);
}
