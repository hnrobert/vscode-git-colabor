import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setConfig, unsetConfig } from '../git/config.js';
import { dataDir } from '../paths.js';
import { topLevel } from '../git/rev.js';
import { appendAudit } from '../logging/audit.js';
import { keyInAgent } from './agent.js';
import { getIdentity, getKeyBinding, idOf, setPushKey } from './map.js';
import { keyUsable, fingerprintOfFile } from './keys.js';
import { disableSigning, writeIdentitySigning } from './sign.js';
import { discoverSessionBridge } from '../secrets/session-bridge.js';
import { getEffectiveConfig, getConfig } from '../git/config.js';
import { askpassCmdScript, askpassWrapperScript, gitAgentSocket, sshCommandFor } from '../git/shell.js';
import type { Identity, Source } from '../types.js';

export type ApplyOpts = {
  source: Source;
  cwd?: string;
  /** askpass bridge (push-time passphrase delivery) */
  askpassScriptPath?: string;
  socketPath?: string;
  token?: string;
  /** which git-config file the identity is written to (default: repo-local) */
  configScope?: 'local' | 'global';
};

export type ApplyResult = {
  name: string;
  email: string;
  sshCommand?: string;
  /** did the push key actually make it into the apply (false = degraded)? */
  keyApplied: boolean;
  /** key preferred but the file was missing/unreadable */
  keyMissing?: boolean;
  /** key preferred but no passphrase could be obtained at apply time */
  keyDegraded?: boolean;
  /** is the push key fingerprint currently held by ssh-agent */
  agent?: { inAgent: boolean };
};

async function safeTopLevel(cwd?: string): Promise<string | undefined> {
  try {
    return await topLevel(cwd);
  } catch {
    return undefined;
  }
}

/**
 * The single writer: repo-local STANDARD git keys only — user.name /
 * user.email / core.sshCommand / signing keys. No colabor.* markers, no
 * state.json, no backups, no session locks: the repo reads as if a human
 * configured it, and the active identity is derived from config at status
 * time (see resolve.ts).
 */
export async function applyResolvedIdentity(args: {
  name: string;
  email: string;
  sshCommand?: string;
  identity?: Identity;
  opts: ApplyOpts;
}): Promise<ApplyResult> {
  const { name, email, sshCommand, identity, opts } = args;
  const scope = opts.configScope === 'global' ? 'global' : 'local';

  await setConfig('user.name', name, scope, opts.cwd);
  await setConfig('user.email', email, scope, opts.cwd);
  if (sshCommand) {
    await setConfig('core.sshCommand', sshCommand, scope, opts.cwd);
  } else if (identity) {
    // no key in effect — a leftover key from a previous identity is exactly
    // what triggers stray passphrase prompts; clear it
    await unsetConfig('core.sshCommand', scope, opts.cwd);
    // signing follows the identity — no key to sign with means OFF, with no
    // dialog asking about it: check the EFFECTIVE state (an outer scope may
    // still sign with a foreign key) and pin this scope off when it would
    const eff = await getEffectiveConfig('commit.gpgsign', opts.cwd, 'bool');
    if (eff?.value === 'true') await disableSigning(opts.cwd, scope);
  }

  // report-only: is the push key already in the agent?
  const binding = identity ? await getKeyBinding(idOf(identity.name, identity.email)) : undefined;
  let agent: ApplyResult['agent'];
  if (binding?.pushKey) {
    agent = { inAgent: await keyInAgent(binding.pushKey.fingerprint) };
  }

  await appendAudit({
    action: 'identity.use',
    source: opts.source,
    identity: identity ? idOf(identity.name, identity.email) : undefined,
    identityName: identity?.name ?? name,
    fingerprint: binding?.pushKey?.fingerprint,
    repo: await safeTopLevel(opts.cwd),
  });

  return { name, email, sshCommand, keyApplied: !!sshCommand, agent };
}

/**
 * The executable SSH_ASKPASS wrapper around the bundled askpass.cjs.
 * Content-compared, idempotent.
 */
export async function ensureAskpassWrapper(askpassScriptPath: string): Promise<string> {
  const wrapperPath = join(dataDir(), 'askpass-wrapper.sh');
  const content = askpassWrapperScript(process.execPath, askpassScriptPath);
  try {
    const existing = await readFile(wrapperPath, 'utf8');
    if (existing === content) return wrapperPath;
  } catch {
    // not there yet — write below
  }
  await writeFile(wrapperPath, content, { mode: 0o700 });
  await chmod(wrapperPath, 0o700);
  return wrapperPath;
}

/**
 * The Windows twin of that wrapper, for the native tools this CLI spawns
 * itself (`ssh-keygen -y`, `ssh-add`) — see askpassCmdScript. The `.sh` one
 * stays what git's shell runs at push time. Content-compared, idempotent.
 */
export async function ensureAskpassCmd(askpassScriptPath: string): Promise<string> {
  const wrapperPath = join(dataDir(), 'askpass-wrapper.cmd');
  const content = askpassCmdScript(process.execPath, askpassScriptPath, homedir());
  try {
    const existing = await readFile(wrapperPath, 'utf8');
    if (existing === content) return wrapperPath;
  } catch {
    // not there yet — write below
  }
  await mkdir(dataDir(), { recursive: true });
  await writeFile(wrapperPath, content);
  return wrapperPath;
}

/**
 * Resolve an identity, then apply it. The push key is a PREFERENCE from the
 * bindings table — applied best-effort: file missing or passphrase
 * unavailable → degraded apply (identity switches, key does not).
 */
export async function applyIdentity(
  id: string,
  opts: ApplyOpts & { asName?: string; asEmail?: string },
): Promise<{ identity: Identity; result: ApplyResult }> {
  const identity = await getIdentity(id);
  const binding = await getKeyBinding(id);
  const push = binding.pushKey;

  let sshCommand: string | undefined;
  let keyMissing = false;
  const keyDegraded = false;

  if (push) {
    if (await keyUsable(push.path)) {
      // self-heal the derived fingerprint (file may have been rotated)
      const fp = await fingerprintOfFile(push.path).catch(() => undefined);
      if (fp && fp !== push.fingerprint) {
        await setPushKey(id, { ...push, fingerprint: fp });
        push.fingerprint = fp;
      }
      // Bake the SSH_ASKPASS prefix only when the extension bridge is
      // reachable; REQUIRE=force kills the tty fallback, so a bare bridge-less
      // bake would break every push for pure-CLI users
      const bridge = (opts.socketPath && opts.token) || discoverSessionBridge();
      sshCommand = sshCommandFor(push.path, {
        askpassWrapper: opts.askpassScriptPath && bridge ? await ensureAskpassWrapper(opts.askpassScriptPath) : undefined,
        agentSocket: gitAgentSocket(),
      });
    } else {
      keyMissing = true;
    }
  }

  const result = await applyResolvedIdentity({
    name: opts.asName ?? identity.name,
    email: opts.asEmail ?? identity.email,
    sshCommand,
    identity,
    opts,
  });
  result.keyMissing = keyMissing;
  result.keyDegraded = keyDegraded;

  // signing re-bind: when the target scope already signs, point it at this
  // identity's sign key; when the identity carries the per-identity signing
  // preference (its user once turned signing on), re-ENABLE signing —
  // switching away (to a key-less identity) and back must restore it
  if (identity) {
    const scope = opts.configScope === 'global' ? 'global' : 'local';
    const gpgsign = await getConfig('commit.gpgsign', scope, opts.cwd);
    if (gpgsign === 'true' || binding.signCommits) {
      const okSign = await writeIdentitySigning(identity, opts.cwd, opts.askpassScriptPath, scope);
      if (!okSign && gpgsign === 'true') await disableSigning(opts.cwd, scope);
    }
  }

  return { identity, result };
}
