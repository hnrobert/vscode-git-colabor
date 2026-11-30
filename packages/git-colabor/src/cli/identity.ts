import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync, accessSync, constants } from 'node:fs';
import { parseCommandArgs, type CmdParsed, type GlobalFlags } from './parse-args.js';
import { Errors } from '../core/errors.js';
import { ok } from './json.js';
import {
  addIdentity,
  findByIdentityEmail,
  getKeyBinding,
  getIdentity,
  hideIdentityEmail,
  listHiddenEmails,
  listIdentities,
  readMap,
  removeIdentity,
  setDefault,
  setPushKey,
  setSignCommits,
  setSignKey,
  unhideIdentityEmail,
} from '../core/identity/map.js';
import { historyCommitters } from '../core/git/committers.js';
import { getConfig } from '../core/git/config.js';
import { importKey } from '../core/identity/keys.js';
import { applyIdentity, applyResolvedIdentity } from '../core/identity/apply.js';
import { idOf } from '../core/identity/map.js';
import { setCommitSigning, signingStatus } from '../core/identity/sign.js';
import { logoutIdentity } from '../core/identity/logout.js';
import { appendAudit, readAudit } from '../core/logging/audit.js';
import { agentFingerprints, keyInAgent, listAgent, loadKey, removeKey, verifyKey } from '../core/identity/agent.js';
import { insideWorkTree, sameRepo, topLevel } from '../core/git/rev.js';
import { repoStatus } from '../core/repo/status.js';
import { resolveActive } from '../core/identity/resolve.js';
import { auditLogPath, mapPath } from '../core/paths.js';
import type { Diagnostic, Identity, JsonResult, Source, Warning } from '../core/types.js';

export type IdCtx = {
  cwd?: string;
  flags: GlobalFlags;
  askpassScriptPath?: string;
  socketPath?: string;
  token?: string;
};

const USE_SPEC = { valueFlags: ['--source', '--as-name', '--as-email', '--config-scope'], boolFlags: [] };
const ADD_SPEC = {
  valueFlags: ['--name', '--email', '--key', '--host', '--source'],
  boolFlags: ['--default'],
};
const AUDIT_SPEC = { valueFlags: ['--repo', '--since', '--tail'] };
const APPLY_SPEC = { valueFlags: ['--name', '--email', '--ssh-command', '--source'] };
const SET_SPEC = {
  valueFlags: ['--name', '--email', '--key', '--gpg-key', '--sign-key', '--scope', '--alias'],
  multiFlags: ['--reserved-repo-add', '--reserved-repo-remove'],
  boolFlags: ['--no-key', '--no-gpg-key', '--no-sign-key', '--sign-commits', '--no-sign-commits', '--no-alias'],
};
const SIGN_SPEC = { valueFlags: [], boolFlags: ['--off'] };
const LOGOUT_SPEC = { valueFlags: [], boolFlags: ['--no-agent'] };
const UNSET_SPEC = { valueFlags: ['--scope'], boolFlags: [] };
const AGENT_SPEC = { valueFlags: [], boolFlags: ['--remove', '--verify'] };

/** Row shape consumed by the extension — key facts derived from the bindings table. */
function identityToJson(i: Identity, defaultId?: string, agentPrints?: Set<string>, binding?: Awaited<ReturnType<typeof getKeyBinding>>) {
  const push = binding?.pushKey;
  const sign = binding?.signKey;
  return {
    id: idOf(i.name, i.email), // derived ref — never stored
    name: i.name,
    email: i.email,
    alias: i.alias ?? null,
    host: i.host,
    // reference mode: a key counts only while the referenced file is still there
    hasKey: !!push && existsSync(push.path),
    sshKeyPath: push?.path,
    sshKeyFingerprint: push?.fingerprint,
    keyEncrypted: !!push?.encrypted,
    /** key fingerprint currently held by ssh-agent (live check) */
    inAgent: !!push?.fingerprint && (agentPrints?.has(push.fingerprint) ?? false),
    signKey: sign
      ? sign.format === 'openpgp'
        ? { format: sign.format, key: sign.key }
        : {
            format: sign.format,
            path: sign.path,
            fingerprint: sign.fingerprint,
            ...(sign.encrypted ? { encrypted: true } : {}),
          }
      : null,
    fromConfig: !!i.fromConfig,
    scope: i.scope ?? 'machine',
    /** canonical roots of the repos a project-scope identity is RESERVED for (see Identity.reservedRepos) */
    reservedRepos: i.reservedRepos ?? [],
    isDefault: !!defaultId && ckey(i) === defaultId.toLowerCase(),
    /** the user turned commit signing on for this identity */
    signCommits: !!binding?.signCommits,
  };
}

/** composite store key of a row (see map.ts — `name <email>` lowercased) */
const ckey = (i: Identity): string => `${i.name.trim().toLowerCase()} <${i.email.trim().toLowerCase()}>`;

function asSource(v: string | undefined): Source {
  return v === 'ext' ? 'ext' : 'cli';
}

export async function dispatch(command: string | undefined, tokens: string[], ctx: IdCtx): Promise<JsonResult> {
  switch (command) {
    case undefined:
    case 'ls':
      return ls();
    case 'use':
      return use(parseCommandArgs(tokens, USE_SPEC), ctx);
    case 'add':
      return add(parseCommandArgs(tokens, ADD_SPEC));
    case 'import':
      return importFromHistory(ctx);
    case 'set':
      return setIdentity(parseCommandArgs(tokens, SET_SPEC), ctx);
    case 'sign':
      return sign(parseCommandArgs(tokens, SIGN_SPEC), ctx);
    case 'gpg-keys':
      return gpgKeys(ctx);
    case 'unhide':
      return unhide(parseCommandArgs(tokens));
    case 'hidden':
      return hiddenLs();
    case 'rm':
      return rm(parseCommandArgs(tokens));
    case 'logout':
      return logout(parseCommandArgs(tokens, LOGOUT_SPEC), ctx);
    case 'unset-config':
      return unsetConfigForIdentity(parseCommandArgs(tokens, UNSET_SPEC), ctx);
    case 'agent':
      return agentKey(parseCommandArgs(tokens, AGENT_SPEC), ctx);
    case 'hide':
      return hideIdentityCmd(parseCommandArgs(tokens));
    case 'audit':
      return audit(parseCommandArgs(tokens, AUDIT_SPEC));
    case 'doctor':
      return doctor(ctx);
    case 'status':
      return status(ctx);
    case '_apply':
      return hiddenApply(parseCommandArgs(tokens, APPLY_SPEC), ctx);
    default:
      throw Errors.usage(`unknown identity command "${command}"`);
  }
}

async function ls(): Promise<JsonResult> {
  const { identities, defaultIdentity } = await listIdentities();
  const prints = await agentFingerprints();
  const hidden = new Set(await listHiddenEmails());
  const visible = identities.filter((i) => !hidden.has(i.email.toLowerCase()));
  return ok({ identities: visible.map((i) => identityToJson(i, defaultIdentity, prints, i.keyBindings)), defaultIdentity });
}

/** `identity hide <email>` — hide an identity on this machine (display + import). */
async function hideIdentityCmd(p: CmdParsed): Promise<JsonResult> {
  const email = p.positionals[0];
  if (!email) throw Errors.usage('git colabor identity hide <email>');
  await hideIdentityEmail(email);
  await appendAudit({
    action: 'identity.hide',
    source: process.env.GIT_COLABOR_SOURCE === 'ext' ? 'ext' : 'cli',
    message: email.toLowerCase(),
  });
  return ok({ hidden: email.toLowerCase() });
}

/**
 * The ONLY path that puts a key into ssh-agent: `identity agent <id>` loads
 * it, `--remove` takes it out, `--verify` proves the session passphrase is
 * correct without loading.
 */
async function agentKey(p: CmdParsed, ctx: IdCtx): Promise<JsonResult> {
  const id = p.positionals[0];
  if (!id) throw Errors.usage('git colabor identity agent <email> [--remove | --verify]');
  const identity = await getIdentity(id);
  const binding = await getKeyBinding(id);
  if (!binding.pushKey) throw Errors.usage(`identity "${id}" (email) has no SSH push key`);
  const { path: keyPath, fingerprint } = binding.pushKey;
  const remove = p.bools.has('--remove');
  const verify = p.bools.has('--verify');
  if (remove && verify) throw Errors.usage('--remove and --verify are mutually exclusive');

  if (remove) {
    const removed = await removeKey(keyPath);
    await appendAudit({
      action: 'key.remove',
      source: process.env.GIT_COLABOR_SOURCE === 'ext' ? 'ext' : 'cli',
      identity: id,
      identityName: identity.name,
      fingerprint,
    });
    return ok({ removed, inAgent: await keyInAgent(fingerprint) }, removed ? [] : [
      { code: 'not-in-agent', message: 'key was not loaded in ssh-agent' },
    ]);
  }

  // what SSH_ASKPASS names for the ssh-keygen/ssh-add spawned HERE: the
  // shell wrapper, except on Windows where those are native tools that
  // cannot execve a script (the .cmd shim instead)
  const wrappers = await import('../core/identity/apply.js');
  const askpassScriptPath = ctx.askpassScriptPath
    ? process.platform === 'win32'
      ? await wrappers.ensureAskpassCmd(ctx.askpassScriptPath)
      : await wrappers.ensureAskpassWrapper(ctx.askpassScriptPath)
    : undefined;
  if (verify) {
    try {
      const verified = await verifyKey({ keyPath, fingerprint, askpassScriptPath, socketPath: ctx.socketPath, token: ctx.token });
      return ok({ verified, inAgent: await keyInAgent(fingerprint) });
    } catch (e) {
      // bridge wiring failure or ssh-level error — report it as a warning
      // with the reason instead of a bare `verified: false` that reads as
      // "wrong passphrase" even when the password was correct
      return ok(
        { verified: false, inAgent: await keyInAgent(fingerprint) },
        [{ code: 'verify-error', message: e instanceof Error ? e.message : String(e) }],
      );
    }
  }

  const loaded = await loadKey({ keyPath, fingerprint, askpassScriptPath, socketPath: ctx.socketPath, token: ctx.token, useAppleKeychain: true });
  if (loaded.loaded) {
    await appendAudit({
      action: 'key.load',
      source: process.env.GIT_COLABOR_SOURCE === 'ext' ? 'ext' : 'cli',
      identity: id,
      identityName: identity.name,
      fingerprint,
      message: `via ${loaded.via}`,
    });
  }
  return ok(
    { loaded: loaded.loaded, via: loaded.via, inAgent: await keyInAgent(fingerprint), message: loaded.message },
    loaded.loaded ? [] : [{ code: 'key-not-loaded', message: loaded.message ?? `via ${loaded.via}` }],
  );
}

/**
 * A bare-email ref hitting SEVERAL identities: interactive sessions pick from
 * a numbered list; --json / non-tty keep the usage error (machines cannot
 * answer prompts — the error already lists the full-form candidates).
 */
async function resolveRefOrPrompt(ref: string, ctx: IdCtx): Promise<string> {
  try {
    await getIdentity(ref);
    return ref;
  } catch (e) {
    const byEmail = await findByIdentityEmail(ref);
    const canPrompt = !ctx.flags.json && process.stdin.isTTY && process.stdout.isTTY;
    if (byEmail.length > 1 && canPrompt) {
      const lines = byEmail.map((x, i) => `  ${i + 1}. ${idOf(x.name, x.email)}${x.alias ? `  (${x.alias})` : ''}`);
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const answer = await new Promise<string | undefined>((done) =>
        rl.question(`email "${ref}" matches ${byEmail.length} identities:\n${lines.join('\n')}\npick one [1-${byEmail.length}]: `, (a) => done(a)),
      ).finally(() => rl.close());
      const n = Number((answer ?? '').trim());
      if (Number.isInteger(n) && n >= 1 && n <= byEmail.length) {
        return idOf(byEmail[n - 1].name, byEmail[n - 1].email);
      }
    }
    throw e;
  }
}

async function use(p: CmdParsed, ctx: IdCtx): Promise<JsonResult> {
  const rawRef = p.positionals[0];
  if (!rawRef) throw Errors.usage('git colabor identity use <ref>');
  const id = await resolveRefOrPrompt(rawRef, ctx);
  const scopeVal = p.values['--config-scope'];
  if (scopeVal !== undefined && scopeVal !== 'local' && scopeVal !== 'global') {
    throw Errors.usage(`--config-scope must be local|global, got "${scopeVal}"`);
  }
  const { identity, result } = await applyIdentity(id, {
    source: asSource(p.values['--source']),
    cwd: ctx.cwd,
    asName: p.values['--as-name'],
    asEmail: p.values['--as-email'],
    askpassScriptPath: ctx.askpassScriptPath,
    socketPath: ctx.socketPath,
    token: ctx.token,
    configScope: scopeVal === 'global' ? 'global' : 'local',
  });
  const warnings: Warning[] = [];
  if (result.keyMissing) {
    warnings.push({
      code: 'key-missing',
      message: `push key file missing or unreadable — applied without a key (no core.sshCommand)`,
    });
  }
  if (result.keyDegraded) {
    warnings.push({
      code: 'key-degraded',
      message: `passphrase unavailable — identity applied WITHOUT the push/sign key; retry via the extension or ssh-add`,
    });
  }
  return ok(
    {
      identity: identityToJson(identity, undefined, undefined, identity.keyBindings),
      applied: {
        userName: result.name,
        userEmail: result.email,
        sshCommand: result.sshCommand ?? null,
        configScope: scopeVal === 'global' ? 'global' : 'local',
      },
      keyApplied: result.keyApplied,
      agent: result.agent ?? null,
    },
    warnings,
  );
}

async function add(p: CmdParsed): Promise<JsonResult> {
  const name = p.values['--name'];
  const email = p.values['--email'];
  if (!name || !email) {
    throw Errors.usage('git colabor identity add --name <n> --email <e> [--key <path>] [--host <h>] [--default]');
  }
  const warnings: Warning[] = [];
  let encrypted: boolean | null = null;
  const keySource = p.values['--key'];
  let imported: Awaited<ReturnType<typeof importKey>> | undefined;
  if (keySource) {
    if (!existsSync(keySource)) throw Errors.usage(`key file not found: ${keySource}`);
    imported = await importKey(keySource);
    encrypted = imported.encrypted;
    if (imported.encrypted) {
      warnings.push({ code: 'encrypted-key', message: 'key is encrypted; it loads via the extension askpass session or an ssh-agent' });
    } else {
      warnings.push({ code: 'unencrypted-key', message: 'key is UNENCRYPTED — anyone who reads the key file can use it. Consider encrypting it.' });
    }
  }
  const identity = await addIdentity({ name, email, host: p.values['--host'] });
  const id = idOf(identity.name, identity.email);
  // key is a PREFERENCE: record it in the bindings table, apply nothing here
  if (imported) {
    await setPushKey(id, { path: imported.path, fingerprint: imported.fingerprint, ...(imported.encrypted ? { encrypted: true } : {}) });
  }
  if (p.bools.has('--default')) await setDefault(id);
  // the row as it stands NOW — addIdentity's object predates the binding
  // (every store call re-reads the file), and the extension reads the key
  // facts off this reply to ask for the passphrase right away
  const current = imported ? await getIdentity(id) : identity;
  return ok({ identity: identityToJson(current, undefined, undefined, current.keyBindings), encrypted }, warnings);
}

/**
 * Add every distinct committer from the repo history as a (key-less)
 * identity. Idempotent via deterministic ids; skips hidden emails.
 */
export async function importFromHistory(ctx: IdCtx): Promise<JsonResult> {
  if (!(await insideWorkTree(ctx.cwd))) throw Errors.notARepo(ctx.cwd);
  const committers = await historyCommitters(ctx.cwd);
  const map = await readMap();
  const known = new Set(Object.values(map.identities).map((i) => i.email.toLowerCase()));
  const hidden = new Set(Object.keys(map.hidden ?? {}));
  const added: Identity[] = [];
  for (const c of committers) {
    const id = c.email.toLowerCase();
    if (known.has(id) || hidden.has(id)) continue;
    const identity = await addIdentity({ name: c.name, email: c.email, scope: 'project' }) // history import ⟺ project scope;
    known.add(id);
    added.push(identity);
  }
  if (added.length > 0) {
    await appendAudit({
      action: 'identity.import',
      source: process.env.GIT_COLABOR_SOURCE === 'ext' ? 'ext' : 'cli',
      message: `imported ${added.length} committer(s) from history`,
    });
  }
  const warnings: Warning[] = committers.length === 0 ? [{ code: 'empty', message: 'no commits found in history' }] : [];
  return ok({ added, skipped: committers.length - added.length }, warnings);
}

async function rm(p: CmdParsed): Promise<JsonResult> {
  const id = p.positionals[0];
  if (!id) throw Errors.usage('git colabor identity rm <id>');
  let email: string | undefined;
  let wasImported = false;
  try {
    const identity = await getIdentity(id);
    email = identity.email;
    // history-derived — hide so re-import cannot resurrect. One with a
    // reserved repo (--reserved-repo-add) was placed by hand: removing it
    // needs no hiding
    wasImported = identity.scope === 'project' && !identity.reservedRepos?.length;
  } catch {
    // fall through — removeIdentity reports the not-found error
  }
  await removeIdentity(id);
  if (wasImported && email) await hideIdentityEmail(email);
  return ok({ removed: id, hidden: wasImported ? (email ?? '').toLowerCase() : undefined });
}

/**
 * Edit an identity in place. --key/--gpg-key set PREFERENCES (bindings table
 * only — nothing is applied until the next use/session).
 */
async function setIdentity(p: CmdParsed, ctx: IdCtx): Promise<JsonResult> {
  const id = p.positionals[0];
  if (!id) {
    throw Errors.usage(
      'git colabor identity set <ref> --name <n> | --email <e> | --alias <a> | --no-alias | --key <path> | --no-key | --gpg-key <k> | --no-gpg-key | --sign-key <path> | --no-sign-key | --sign-commits | --no-sign-commits | --scope <s> | --reserved-repo-add <path> | --reserved-repo-remove <path>',
    );
  }
  await getIdentity(id); // validates existence
  const warnings: Warning[] = [];
  const { updateIdentity } = await import('../core/identity/map.js');
  const patch: Parameters<typeof updateIdentity>[1] = {};
  if (p.values['--name']) patch.name = p.values['--name'];
  if (p.values['--email']) patch.email = p.values['--email'];
  if (p.values['--scope']) {
    const s = p.values['--scope'];
    if (s !== 'machine' && s !== 'project') throw Errors.usage(`--scope must be machine|project, got "${s}"`);
    patch.scope = s;
  }
  // the RESERVED repos of a project-scope identity: ADDITIVE. Nothing is
  // written unless asked for — a project identity is listed in every repo
  // whose history knows it anyway; a reserved repo is one where it should
  // appear before it has a single commit there. (The extension's "Where
  // should it live?" folder entries pass the chosen folder.)
  const adds = p.multi['--reserved-repo-add'] ?? [];
  const removes = p.multi['--reserved-repo-remove'] ?? [];
  if (adds.length > 0 || removes.length > 0) {
    if (patch.scope === 'machine') {
      throw Errors.usage('--reserved-repo-add/--reserved-repo-remove are for project scope — a machine-scope identity is listed in every repo anyway');
    }
    patch.scope = 'project'; // reservations only mean something there
    // canonical top levels — the form `identity status` reports, so the two
    // compare (a path that cannot even be entered is no repo)
    const repoOf = async (p: string): Promise<string | undefined> =>
      (await insideWorkTree(p).catch(() => false)) ? topLevel(p) : undefined;
    const roots = await Promise.all(adds.map(repoOf));
    const missing = adds.find((_, i) => roots[i] === undefined);
    if (missing !== undefined) throw Errors.usage(`--reserved-repo-add "${missing}" is not inside a git repository`);
    // a repo that is gone can still be released: its path compares as given
    const gone = await Promise.all(removes.map(async (r) => (await repoOf(r)) ?? r));
    const current = (await getIdentity(id)).reservedRepos ?? [];
    const reserved = current.filter((r) => !gone.some((g) => sameRepo(r, g)));
    for (const root of roots) {
      if (root !== undefined && !reserved.some((r) => sameRepo(r, root))) reserved.push(root);
    }
    patch.reservedRepos = reserved.length > 0 ? reserved : undefined;
  }
  let keyTouched = false;
  if (p.bools.has('--no-key')) {
    await setPushKey(id, undefined);
    keyTouched = true;
  }
  if (p.values['--key']) {
    const keySource = p.values['--key'];
    if (!existsSync(keySource)) throw Errors.usage(`key file not found: ${keySource}`);
    const imp = await importKey(keySource);
    await setPushKey(id, { path: imp.path, fingerprint: imp.fingerprint, ...(imp.encrypted ? { encrypted: true } : {}) });
    keyTouched = true;
    if (imp.encrypted) {
      warnings.push({ code: 'encrypted-key', message: 'key is encrypted; it loads via the extension askpass session or an ssh-agent' });
    }
  }
  if (p.bools.has('--no-gpg-key') || p.bools.has('--no-sign-key')) {
    await setSignKey(id, undefined);
    keyTouched = true;
  }
  if (p.values['--gpg-key']) {
    const { listSigningKeys } = await import('../core/identity/gpg.js');
    const [key, ...more] = await listSigningKeys(ctx.cwd, p.values['--gpg-key']);
    if (!key) throw Errors.usage(`no usable secret GPG signing key matches "${p.values['--gpg-key']}"`);
    if (more.length > 0) throw Errors.usage(`"${p.values['--gpg-key']}" matches several GPG keys — pass a fingerprint`);
    await setSignKey(id, { format: 'openpgp', key: key.fingerprint });
    keyTouched = true;
  }
  const aliasVal = p.values['--alias'];
  if (aliasVal !== undefined) {
    // short handle: no spaces/@/angle brackets (would shadow the other ref
    // forms), not a bare number (would shadow the 1-based index ref)
    if (!/^[A-Za-z0-9._@-]+$/.test(aliasVal)) {
      throw Errors.usage(`alias must be letters/digits/dot/dash/underscore/@, got "${aliasVal}"`);
    }
    if (/^\d+$/.test(aliasVal)) {
      throw Errors.usage(`alias cannot be a bare number ("${aliasVal}") — it would shadow the 1-based list index ref`);
    }
    if (aliasVal.includes(' <') || aliasVal.includes('>')) {
      throw Errors.usage(`alias cannot contain angle brackets ("${aliasVal}") — it would shadow the "Name <email>" ref form`);
    }
    patch.alias = aliasVal;
  }
  if (p.values['--sign-key']) {
    const signSource = p.values['--sign-key'];
    if (!existsSync(signSource)) throw Errors.usage(`key file not found: ${signSource}`);
    const imp = await importKey(signSource);
    await setSignKey(id, { format: 'ssh', path: imp.path, fingerprint: imp.fingerprint, ...(imp.encrypted ? { encrypted: true } : {}) });
    keyTouched = true;
    if (imp.encrypted) {
      warnings.push({ code: 'encrypted-key', message: 'sign key is encrypted; it signs via the extension askpass session or an ssh-agent' });
    }
  }
  if (p.bools.has('--sign-commits')) {
    await setSignCommits(id, true);
    keyTouched = true;
  }
  if (p.bools.has('--no-sign-commits')) {
    await setSignCommits(id, false);
    keyTouched = true;
  }
  const clearAlias = p.bools.has('--no-alias');
  if (clearAlias) keyTouched = true; // --no-alias alone is a valid call
  if (Object.keys(patch).length === 0 && !keyTouched) {
    throw Errors.usage(
      'identity set needs at least one of --name / --email / --alias / --no-alias / --key / --no-key / --gpg-key / --no-gpg-key / --sign-key / --no-sign-key / --sign-commits / --no-sign-commits / --scope',
    );
  }
  const next =
    Object.keys(patch).length > 0 || clearAlias ? await updateIdentity(id, patch, { clearAlias }) : await getIdentity(id);
  await appendAudit({
    action: 'identity.set',
    source: process.env.GIT_COLABOR_SOURCE === 'ext' ? 'ext' : 'cli',
    identity: id,
    identityName: next.name,
    message: `set ${[...Object.keys(patch), ...(keyTouched ? ['key'] : [])].join(', ')}`,
  });
  return ok({ identity: identityToJson(next, undefined, undefined, next.keyBindings) }, warnings);
}

async function logout(p: CmdParsed, ctx: IdCtx): Promise<JsonResult> {
  const r = await logoutIdentity({
    source: 'cli',
    cwd: ctx.cwd,
    id: p.positionals[0],
    removeAgentKey: !p.bools.has('--no-agent'),
  });
  return ok({ identity: r.identity, cleared: r.cleared });
}

/**
 * `identity unset-config <id> [--scope local|global]` — strip an identity's
 * name/email/keys from one git-config file (content-matched; another
 * person's config survives). Local scope also arms the standing-down guard
 * so auto-apply does not silently re-write what was just removed; any
 * explicit local `identity use` clears it again.
 */
async function unsetConfigForIdentity(p: CmdParsed, ctx: IdCtx): Promise<JsonResult> {
  const id = p.positionals[0];
  if (!id) throw Errors.usage('git colabor identity unset-config <email> [--scope local|global]');
  const scope = p.values['--scope'];
  if (scope !== undefined && scope !== 'local' && scope !== 'global') {
    throw Errors.usage(`--scope must be local|global, got "${scope}"`);
  }
  const identity = await getIdentity(id);
  const binding = await getKeyBinding(id);
  const { clearIdentityConfigLayer } = await import('../core/identity/configClear.js');
  const cleared = await clearIdentityConfigLayer(
    { name: identity.name, email: identity.email, pushKeyPath: binding.pushKey?.path, signKey: binding.signKey },
    { cwd: ctx.cwd, scope: scope === 'global' ? 'global' : 'local' },
  );
  await appendAudit({
    action: 'identity.logout',
    source: process.env.GIT_COLABOR_SOURCE === 'ext' ? 'ext' : 'cli',
    identity: id,
    identityName: identity.name,
    repo: await (await import('../core/git/rev.js')).topLevel(ctx.cwd).catch(() => undefined),
    message: `unset-config ${scope ?? 'local'}: ${[cleared.identityLayer ? 'identity' : null, cleared.sshCommand ? 'ssh key' : null, cleared.signing ? 'sign key' : null].filter(Boolean).join(' + ') || 'nothing matched'}`,
  });
  return ok({ identity: { id, name: identity.name }, cleared: { ...cleared, scope: scope ?? 'local' } });
}

async function audit(p: CmdParsed): Promise<JsonResult> {
  const entries = await readAudit({
    repo: p.values['--repo'],
    since: p.values['--since'],
    tail: p.values['--tail'] ? Number(p.values['--tail']) : undefined,
  });
  return ok({ entries });
}

/** Remove an email from the hidden list (restore for auto-import). */
async function unhide(p: CmdParsed): Promise<JsonResult> {
  const email = p.positionals[0];
  if (!email) throw Errors.usage('git colabor identity unhide <email>');
  const removed = await unhideIdentityEmail(email);
  if (!removed) throw Errors.usage(`"${email}" is not hidden`);
  return ok({ unhid: email.toLowerCase() });
}

/** List all hidden emails. */
async function hiddenLs(): Promise<JsonResult> {
  return ok({ hidden: await listHiddenEmails() });
}

/** Toggle opt-in commit signing for the repo with the identity's sign key (GPG if bound, else SSH). */
async function sign(p: CmdParsed, ctx: IdCtx): Promise<JsonResult> {
  const id = p.positionals[0];
  const on = !p.bools.has('--off');
  if (!id && on) throw Errors.usage('git colabor identity sign <id> | identity sign [id] --off');
  const r = await setCommitSigning({ source: 'cli', cwd: ctx.cwd, id, on, askpassScriptPath: ctx.askpassScriptPath });
  return ok(r);
}

/** Secret GPG keys usable for commit signing (for `identity set --gpg-key`). */
async function gpgKeys(ctx: IdCtx): Promise<JsonResult> {
  const { listSigningKeys } = await import('../core/identity/gpg.js');
  return ok({ keys: await listSigningKeys(ctx.cwd) });
}

async function hiddenApply(p: CmdParsed, ctx: IdCtx): Promise<JsonResult> {
  const name = p.values['--name'];
  const email = p.values['--email'];
  if (!name || !email) throw Errors.usage('internal _apply requires --name and --email');
  const result = await applyResolvedIdentity({
    name,
    email,
    sshCommand: p.values['--ssh-command'],
    opts: { source: asSource(p.values['--source']), cwd: ctx.cwd },
  });
  return ok({
    applied: { userName: result.name, userEmail: result.email, sshCommand: result.sshCommand ?? null },
  });
}

async function status(ctx: IdCtx): Promise<JsonResult> {
  const rs = await repoStatus(ctx.cwd);

  // per-scope config identities (repo-local / global): BOTH user.name and
  // user.email must be set at the scope to form an identity. EMAIL is the
  // person key: an email match maps to that store row (name preference only
  // picks AMONG email matches — no same-email forks, mirroring resolveActive);
  // a hidden email with no row is reported without enrolling (hide wins).
  const scopeIdentity = async (scope: 'local' | 'global'): Promise<{ name: string; email: string; id: string } | null> => {
    const [n, e] = await Promise.all([getConfig('user.name', scope, ctx.cwd), getConfig('user.email', scope, ctx.cwd)]);
    if (!n || !e) return null;
    const norm = (s: string): string => s.trim().toLowerCase();
    const match = Object.values((await readMap()).identities).find(
      (i) => norm(i.email) === norm(e) && norm(i.name) === norm(n),
    );
    if (match) return { name: n, email: e, id: idOf(match.name, match.email) };
    if ((await listHiddenEmails()).includes(e.toLowerCase())) return { name: n, email: e, id: '' };
    const added = await addIdentity({ name: n, email: e, scope: 'machine', fromConfig: true });
    return { name: n, email: e, id: idOf(added.name, added.email) };
  };
  const configIdentities = {
    repo: rs.inRepo ? await scopeIdentity('local') : null,
    global: await scopeIdentity('global'),
  };

  const { identities, defaultIdentity } = await listIdentities();
  const prints = await agentFingerprints();

  // config-driven active identity: the effective (name, email) matches the
  // store (auto-enrolling unknowns); the tree marks it active
  const resolved = rs.inRepo ? await resolveActive(ctx.cwd, { enroll: true }) : undefined;
  const active = resolved?.identity;
  const activeId = active ? ckey(active) : undefined;

  const hidden = new Set(await listHiddenEmails());
  // reserved repos are additive and the tree reads them off each row
  // (`reservedRepos`): which repos a project identity is listed in is decided
  // there, where the repo's committers are known too
  const rows = identities
    .filter((i) => ckey(i) === activeId || !hidden.has(i.email.toLowerCase()))
    .map((i) => ({
      ...identityToJson(i, defaultIdentity, prints, i.keyBindings),
      active: ckey(i) === activeId,
    }));

  return ok({
    repo: rs.repo,
    inRepo: rs.inRepo,
    // what `git commit` will actually do here, and which scope decides it
    signing: await signingStatus(ctx.cwd),
    activeIdentity: active ? identityToJson(active, defaultIdentity, prints, active.keyBindings) : null,
    enrolled: resolved?.enrolled ?? false,
    identities: rows,
    // which identity each git-config SCOPE names (repo-local / global) —
    // drives the "found in repo config" / "found in git global config" rows
    configIdentities,
    selected: rs.selected,
    available: rs.available,
  });
}

async function doctor(ctx: IdCtx): Promise<JsonResult> {
  const diags: Diagnostic[] = [];
  const check = (check: string, fn: () => boolean | string, detail?: string) => {
    try {
      const r = fn();
      diags.push({ check, status: r === true ? 'ok' : r === false ? 'warn' : 'ok', detail: typeof r === 'string' ? r : detail });
    } catch (e) {
      diags.push({ check, status: 'fail', detail: e instanceof Error ? e.message : String(e) });
    }
  };

  const hasBin = (b: string) =>
    process.platform === 'win32'
      ? spawnSync('where', [b]).status === 0
      : spawnSync(`command -v ${b}`, { shell: true }).status === 0;
  check('git', () => hasBin('git'));
  check('ssh-keygen', () => hasBin('ssh-keygen'));
  check('ssh-add', () => hasBin('ssh-add'));

  try {
    accessSync(mapPath(), constants.R_OK | constants.W_OK);
    check('identity map', () => true, mapPath());
  } catch {
    check('identity map', () => true, `${mapPath()} (will be created on first add)`);
  }

  check('audit log', () => true, auditLogPath());
  check('askpass bundle', () => (!!ctx.askpassScriptPath && existsSync(ctx.askpassScriptPath)) as boolean, ctx.askpassScriptPath);

  const agentOut = await listAgent();
  check('ssh-agent', () => !agentOut.includes('Could not open a connection'), agentOut.split('\n')[0]);

  const inRepo = ctx.cwd ? await insideWorkTree(ctx.cwd) : false;
  check('inside git repo', () => inRepo, ctx.cwd);
  if (inRepo && ctx.cwd) {
    const resolved = await resolveActive(ctx.cwd);
    check('active identity', () => !!resolved, resolved?.identity.name ?? '(none — config has no match)');
  }

  return ok({ diagnostics: diags });
}
