import * as vscode from 'vscode';
import type { CommandDeps } from './shared.js';
import {
  addIdentity,
  forgetIdentity,
  hideThisIdentity,
  logoutIdentity,
  modifyIdentityField,
  rememberIdentity,
  removeIdentity,
  toggleAgentKey,
  useIdentity,
  useIdentityById,
  useIdentitySession,
  useWriteRepoConfig,
  useWriteGlobalConfig,
  unsetRepoConfig,
  unsetGlobalConfig,
} from './identity.js';
import { showHiddenIdentities, soloCoAuthors, toggleAlwaysCoAuthor, toggleCoAuthor } from './coauthor.js';
import { changeHttpsAuth, forgetHttpsAuth } from './httpsAuth.js';
import { doctor, showAudit } from './misc.js';
import { startCommitSigning, stopCommitSigning } from './signing.js';

export type { CommandDeps } from './shared.js';

export function registerCommands(context: vscode.ExtensionContext, deps: CommandDeps): void {
  const reg = (cmd: string, fn: (...args: unknown[]) => Promise<void> | Thenable<void> | void) =>
    context.subscriptions.push(
      vscode.commands.registerCommand(cmd, (...args: unknown[]) => {
        Promise.resolve(fn(...args)).catch((e) =>
          deps.log.error(e instanceof Error ? e.message : String(e)),
        );
      }),
    );

  const refresh = async (): Promise<void> => {
    await deps.provider?.reload();
  };

  reg('gitColabor.doctor', () => doctor(deps));
  reg('gitColabor.useIdentity', (item) => useIdentity(deps, item).then(refresh));
  // explicit config-level applies (what the default Use writes follows
  // gitColabor.useTarget; these menu items name their target file)
  reg('gitColabor._useIdentitySession', (item) => useIdentitySession(deps, item).then(refresh));
  reg('gitColabor._useWriteRepoConfig', (item) => useWriteRepoConfig(deps, item).then(refresh));
  reg('gitColabor._useWriteGlobalConfig', (item) => useWriteGlobalConfig(deps, item).then(refresh));
  reg('gitColabor._unsetRepoConfig', (item) => unsetRepoConfig(deps, item));
  reg('gitColabor._unsetGlobalConfig', (item) => unsetGlobalConfig(deps, item));
  reg('gitColabor.addIdentity', () => addIdentity(deps).then(refresh));
  reg('gitColabor.removeIdentity', (item) => removeIdentity(deps, item).then(refresh));
  reg('gitColabor.logoutIdentity', (item) => logoutIdentity(deps, item).then(refresh));
  reg('gitColabor.soloCoAuthors', () => soloCoAuthors(deps).then(refresh));
  reg('gitColabor.showHiddenIdentities', () => showHiddenIdentities(deps).then(refresh));
  reg('gitColabor.showAudit', () => showAudit(deps));
  reg('gitColabor.reload', async () => {
    // re-run the history import too — new out-of-band committers
    // (manual git config + commit) otherwise need a window restart
    deps.provider?.forgetImported();
    await refresh();
    vscode.window.showInformationMessage('Git Colabor: reloaded.');
  });
  reg('gitColabor.openSettings', () =>
    vscode.commands.executeCommand('workbench.action.openSettings', '@ext:hnrobert.vscode-git-colabor'),
  );

  // Tree-item click targets (invoked with arguments from the TreeItem command).
  reg('gitColabor._useIdentityById', (id) => useIdentityById(deps, String(id)));
  reg('gitColabor._toggleCoAuthor', (name, email) => toggleCoAuthor(deps, String(name), String(email)));
  reg('gitColabor._alwaysCoAuthor', (item) => toggleAlwaysCoAuthor(deps, item, 'on'));
  reg('gitColabor._unalwaysCoAuthor', (item) => toggleAlwaysCoAuthor(deps, item, 'off'));

  // Right-click remember/forget in vscode user settings (the sole quick action).
  reg('gitColabor._rememberOnUser', (item) => rememberIdentity(deps, item, 'vscode'));
  reg('gitColabor._forgetFromUser', (item) => forgetIdentity(deps, item, 'vscode'));
  reg('gitColabor._rememberOnMachine', (item) => rememberIdentity(deps, item, 'machine'));
  reg('gitColabor._forgetFromMachine', (item) => forgetIdentity(deps, item, 'machine'));

  // Machine-level hide (display + import); hide outranks remember. Restore
  // via "Show Hidden Identities…".
  reg('gitColabor._hideThisIdentity', (item) => hideThisIdentity(deps, item).then(refresh));

  // Right-click modify section (name / email).
  reg('gitColabor._changeIdentityName', (item) => modifyIdentityField(deps, item, 'name'));
  reg('gitColabor._changeIdentityEmail', (item) => modifyIdentityField(deps, item, 'email'));

  // Right-click key section: HTTPS credentials (Add before any are recorded,
  // Change after — the menu picks by the row's -h bit), add (key-less
  // identities) / change, agent, signing.
  reg('gitColabor._addIdentityHttpsAuth', (item) => changeHttpsAuth(deps, item));
  reg('gitColabor._changeIdentityHttpsAuth', (item) => changeHttpsAuth(deps, item));
  reg('gitColabor._forgetIdentityHttpsAuth', (item) => forgetHttpsAuth(deps, item));
  reg('gitColabor._addIdentityKey', (item) => modifyIdentityField(deps, item, 'key', { allowClearKey: false }).then(refresh));
  reg('gitColabor._changeIdentityKey', (item) => modifyIdentityField(deps, item, 'key').then(refresh));

  // Opt-in commit signing at the identity's layer: this window, or repo config.
  reg('gitColabor._signCommitsWithSshKey', (item) => startCommitSigning(deps, item, 'ssh'));
  reg('gitColabor._signCommitsWithGpgKey', (item) => startCommitSigning(deps, item, 'gpg'));
  reg('gitColabor._stopSigningCommits', () => stopCommitSigning(deps));

  // Manual ssh-agent key management (the only path that loads keys into the agent).
  reg('gitColabor._loadKeyIntoAgent', (item) => toggleAgentKey(deps, item, 'load').then(refresh));
  reg('gitColabor._removeKeyFromAgent', (item) => toggleAgentKey(deps, item, 'remove').then(refresh));
}
