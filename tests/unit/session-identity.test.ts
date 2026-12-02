import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// SessionIdentityController touches vscode only in its types
vi.mock('vscode', () => ({}));

import { colaborDir } from '../../src/askpass/AskpassServer.js';
import { SessionIdentityController } from '../../src/session/SessionIdentity.js';
import { signWrapperScript, sshCommandFor } from '../../src/session/shell.js';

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
let snapshot: Record<string, string | undefined>;

function injected(): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < Number(process.env.GIT_CONFIG_COUNT ?? 0); i++) {
    out[process.env[`GIT_CONFIG_KEY_${i}`]] = process.env[`GIT_CONFIG_VALUE_${i}`];
  }
  return out;
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'ca-session-'));
  prevXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = tmp;
  await mkdir(colaborDir(), { recursive: true });
  snapshot = Object.fromEntries(MANAGED.map((k) => [k, process.env[k]]));
  ctl = new SessionIdentityController(undefined, fakeLog);
});

afterEach(async () => {
  ctl.clear();
  for (const k of MANAGED) {
    if (snapshot[k] === undefined) delete process.env[k];
    else process.env[k] = snapshot[k];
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
    expect(env['core.sshCommand']).toBe(`SSH_ASKPASS="${askpass}" SSH_ASKPASS_REQUIRE=force DISPLAY=:0 ssh -i '${key.replaceAll("'", `'\\''`)}' -o IdentitiesOnly=yes`);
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
