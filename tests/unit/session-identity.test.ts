import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// SessionIdentityController touches vscode only in its types
vi.mock('vscode', () => ({}));

// the agent relay (Windows): while it serves, git's ssh can use the agent —
// its socket goes into the ssh command and the sign wrapper, and an
// agent-held key signs through its public half. `relay.up` is its switch.
const relay = vi.hoisted(() => ({ up: false }));
vi.mock('../../src/session/shell.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/session/shell.js')>()),
  gitAgentSocket: () => (relay.up ? '/c/Users/me/AppData/Roaming/git-colabor/agent.sock' : undefined),
  agentUnlocksForGit: (inAgent: boolean | undefined) => relay.up && inAgent === true,
}));

import { colaborDir } from '../../src/askpass/AskpassServer.js';
import { SessionIdentityController } from '../../src/session/SessionIdentity.js';
import { signWrapperScript, sshCommandFor } from '../../src/session/shell.js';
import { credentialHelperBypass } from '../../src/session/credentials.js';
import type { HttpsAuthRecord } from '../../src/https/HttpsAuthStore.js';

const fakeLog = { info() {}, warn() {} };
/** every variable the controller may touch — snapshotted, so no test leaks a session into the next */
const MANAGED = [
  'GIT_CONFIG_COUNT',
  'GIT_SSH_COMMAND',
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
  ...Array.from({ length: 32 }, (_, i) => [`GIT_CONFIG_KEY_${i}`, `GIT_CONFIG_VALUE_${i}`]).flat(),
];

let ctl: SessionIdentityController;
let tmp: string;
let prevXdg: string | undefined;
/** what each test starts from (nothing managed set) and must end at */
let snapshot: Record<string, string | undefined>;
/** the live environment this suite was started in — put back after every test */
let ambient: Record<string, string | undefined>;

function injected(): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < Number(process.env.GIT_CONFIG_COUNT ?? 0); i++) {
    const key = process.env[`GIT_CONFIG_KEY_${i}`];
    if (key !== undefined) out[key] = process.env[`GIT_CONFIG_VALUE_${i}`] ?? '';
  }
  return out;
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'ca-session-'));
  prevXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = tmp;
  await mkdir(colaborDir(), { recursive: true });
  ambient = Object.fromEntries(MANAGED.map((k) => [k, process.env[k]]));
  // every test starts with NO managed variable set: this suite may itself
  // run inside a terminal where Git Colabor injected a live layer
  // (GIT_CONFIG_COUNT=… from the window's session), and "clear() leaves no
  // trace" must not be judged against that
  for (const k of MANAGED) delete process.env[k];
  snapshot = Object.fromEntries(MANAGED.map((k) => [k, undefined]));
  ctl = new SessionIdentityController(undefined, fakeLog);
});

afterEach(async () => {
  ctl.clear();
  for (const k of MANAGED) {
    if (ambient[k] === undefined) delete process.env[k];
    else process.env[k] = ambient[k];
  }
  if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = prevXdg;
  await rm(tmp, { recursive: true, force: true });
});

describe('SessionIdentityController — what it injects for a keyed identity', () => {
  it('a shell-safe ssh command, the signing key, and the sign wrapper', async () => {
    // a space and a quote in the key's path: unquoted, a shell cuts it apart
    const key = join(tmp, "Robert's keys", 'id_work');
    await ctl.apply({ id: 'x', name: 'Robert', email: 'robert@x.com', hasKey: true, sshKeyPath: key, signCommits: true });

    const env = injected();
    const askpass = join(colaborDir(), 'askpass-wrapper.sh');
    expect(env['core.sshCommand']).toBe(`SSH_ASKPASS="${askpass}" SSH_ASKPASS_REQUIRE=force DISPLAY=:0 ssh -i '${key.replaceAll("'", `'\\''`)}' -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new`);
    expect(env['core.sshCommand']).toBe(sshCommandFor(key, { askpassWrapper: askpass }));
    expect(env['gpg.format']).toBe('ssh');
    expect(env['user.signingKey']).toBe(key);
    expect(env['gpg.ssh.program']).toBe(join(colaborDir(), 'sign-wrapper.sh'));
    // the plain variable outranks every config file — same command
    expect(process.env.GIT_SSH_COMMAND).toBe(env['core.sshCommand']);

    // the wrapper git will run is the shared script, with this session's helper path
    expect(await readFile(join(colaborDir(), 'sign-wrapper.sh'), 'utf8')).toBe(signWrapperScript(askpass));
  });

  it('clear() leaves no trace in the environment', async () => {
    await ctl.apply({ id: 'x', name: 'Robert', email: 'robert@x.com', hasKey: true, sshKeyPath: '/tmp/ca dir/id', signCommits: true });
    expect(injected()['user.email']).toBe('robert@x.com');
    ctl.clear();
    expect(process.env.GIT_CONFIG_COUNT).toBeUndefined();
    for (const k of MANAGED) expect(process.env[k]).toBe(snapshot[k]);
  });
});

describe('SessionIdentityController — the credential-helper bypass for HTTPS identities', () => {
  it("while the active identity has HTTPS credentials for a host, git's own credential helpers are off for that host", async () => {
    let record: HttpsAuthRecord = { username: 'robert', host: 'csprojects2.nottingham.edu.cn', mode: 'remember' };
    ctl.credentialBypass = () => credentialHelperBypass(record);
    await ctl.apply({ id: 'x', name: 'Robert', email: 'robert@x.com' });

    const env = injected();
    // an empty helper value resets the helper list for matching URLs
    expect(env['credential.https://csprojects2.nottingham.edu.cn.helper']).toBe('');
    expect(env['credential.http://csprojects2.nottingham.edu.cn.helper']).toBe('');
    expect(env['user.email']).toBe('robert@x.com'); // rides next to the identity
    expect(Object.keys(env).some((k) => k.includes('github'))).toBe(false); // other hosts keep their helpers

    // a changed record — or a different active identity — needs only refresh()
    record = { username: 'robert', host: 'gitlab.com', mode: 'session' };
    await ctl.refresh();
    const next = injected();
    expect(next['credential.https://gitlab.com.helper']).toBe('');
    expect(next['credential.https://itgitlab.nottingham.edu.cn.helper']).toBeUndefined();
    expect(next['user.email']).toBe('robert@x.com');
  });

  it('works with no session identity at all (a config-derived active identity) and outlives clear()', async () => {
    ctl.credentialBypass = () => credentialHelperBypass({ username: 'u', host: 'gitlab.example.com', mode: 'ask' });
    await ctl.refresh();
    expect(process.env.GIT_CONFIG_COUNT).toBe('2');
    expect(injected()['credential.https://gitlab.example.com.helper']).toBe('');

    await ctl.apply({ id: 'x', name: 'Robert', email: 'robert@x.com' });
    ctl.clear(); // the session identity is gone; a config-derived one may still own the credentials
    expect(process.env.GIT_SSH_COMMAND).toBeUndefined();
    expect(injected()).toEqual({
      'credential.https://gitlab.example.com.helper': '',
      'credential.http://gitlab.example.com.helper': '',
    });
  });

  it('no HTTPS credentials → nothing injected', async () => {
    ctl.credentialBypass = () => credentialHelperBypass(undefined);
    await ctl.refresh();
    expect(process.env.GIT_CONFIG_COUNT).toBeUndefined();
  });
});

describe('credentialHelperBypass', () => {
  it('a recorded host resets the helper list for that host only; "any host" for every URL', () => {
    expect(credentialHelperBypass(undefined)).toEqual([]);
    expect(credentialHelperBypass({ username: 'u', host: 'itgitlab.example.edu', mode: 'remember' })).toEqual([
      ['credential.https://itgitlab.example.edu.helper', ''],
      ['credential.http://itgitlab.example.edu.helper', ''],
    ]);
    expect(credentialHelperBypass({ username: 'u', host: '', mode: 'session' })).toEqual([['credential.helper', '']]);
  });
});

describe('SessionIdentityController — what git sees follows the agent relay', () => {
  it('the ssh command and the sign wrapper name the relay socket once it serves — a refresh is all it takes', async () => {
    // a key the agent holds
    const key = join(tmp, "Robert's keys", 'id_work');
    await mkdir(join(tmp, "Robert's keys"), { recursive: true });
    await writeFile(`${key}.pub`, 'ssh-ed25519 AAAA me');
    relay.up = false;
    await ctl.apply({ id: 'x', name: 'Robert', email: 'robert@x.com', hasKey: true, sshKeyPath: key, inAgent: true, signCommits: true });

    const before = injected();
    const askpass = join(colaborDir(), 'askpass-wrapper.sh');
    expect(before['core.sshCommand']).toBe(sshCommandFor(key, { askpassWrapper: askpass }));
    expect(before['user.signingKey']).toBe(key); // the private file: git cannot reach the agent yet
    expect(await readFile(join(colaborDir(), 'sign-wrapper.sh'), 'utf8')).not.toContain('SSH_AUTH_SOCK');

    relay.up = true; // the relay came up after the apply
    await ctl.refresh();
    const socket = "'/c/Users/me/AppData/Roaming/git-colabor/agent.sock'";
    const after = injected();
    expect(after['core.sshCommand']).toBe(`SSH_AUTH_SOCK=${socket} ${before['core.sshCommand']}`);
    expect(process.env.GIT_SSH_COMMAND).toBe(after['core.sshCommand']);
    expect(after['user.signingKey']).toBe(`${key}.pub`); // the agent's copy signs now
    expect(await readFile(join(colaborDir(), 'sign-wrapper.sh'), 'utf8')).toContain(`SSH_AUTH_SOCK=${socket} SSH_ASKPASS=`);
    relay.up = false;
  });
});
