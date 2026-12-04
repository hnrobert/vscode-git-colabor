import type { HttpsAuthRecord } from '../https/HttpsAuthStore.js';

/**
 * Git config pairs that switch git's OWN credential helpers off for the
 * hosts an identity's HTTPS credentials cover.
 *
 * git asks the credential helpers of a URL first, and after a successful
 * request hands the credentials it used to all of them (`approve`). Around
 * a token this extension supplies through vscode.git's credential-provider
 * hook that is pure downside: a helper that does not work in this session
 * fails loudly — Git Credential Manager on a remote Windows host prints
 * `fatal: Unable to persist credentials with the 'wincredman' credential
 * store` twice per push — and one that does work files the identity's token
 * as the machine's default for that host.
 *
 * An empty helper value resets the helper list for the URLs it matches
 * (gitcredentials(7)); git then goes straight to askpass, where the
 * provider answers. Nothing is written to any config file — these pairs
 * ride the window's GIT_CONFIG_* env layer.
 */
export function credentialHelperBypass(record: HttpsAuthRecord | undefined): Array<[string, string]> {
  if (!record) return [];
  const scopes = record.host ? [`https://${record.host}`, `http://${record.host}`] : [''];
  return scopes.map((scope) => [`credential${scope ? `.${scope}` : ''}.helper`, '']);
}
