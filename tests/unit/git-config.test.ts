import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { clearIdentityConfig, globalConfigKeyPaths, identityConfigScopes } from '../../src/ssh/gitConfig.js';

let home: string;
let prevHome: string | undefined;
let prevXdg: string | undefined;
let gitBin: string | undefined;

beforeAll(async () => {
  // a throwaway HOME: git's --global scope must never touch the real one
  home = await mkdtemp(join(tmpdir(), 'ca-gitcfg-'));
  prevHome = process.env.HOME;
  prevXdg = process.env.XDG_CONFIG_HOME;
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = join(home, '.config');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  gitBin = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim() || undefined;
});

afterAll(async () => {
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = prevXdg;
  delete process.env.GIT_CONFIG_NOSYSTEM;
  await rm(home, { recursive: true, force: true });
});

/** set keys in the throwaway global config the way the product does — through `git config`, which quotes values itself */
function setGlobal(...pairs: Array<[key: string, value: string]>): void {
  const file = join(home, '.gitconfig');
  rmSync(file, { force: true });
  for (const [key, value] of pairs) {
    const r = spawnSync(gitBin || 'git', ['config', '--global', key, value], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git config --global ${key} failed: ${r.stderr}`);
  }
}

describe('globalConfigKeyPaths', () => {
  it('reads a quoted -i path, and a Windows-style signing key counts as a path', async () => {
    // what this extension writes for a key with a space in its path, and what a
    // Windows user's signing key looks like (no '/' anywhere in it)
    setGlobal(
      ['core.sshCommand', "ssh -i '/Users/me/My Keys/id_work' -o IdentitiesOnly=yes"],
      ['user.signingKey', 'C:\\Users\\Administrator\\.ssh\\id_sign.pub'],
    );
    expect(await globalConfigKeyPaths(gitBin)).toEqual(['/Users/me/My Keys/id_work', 'C:\\Users\\Administrator\\.ssh\\id_sign']);
  });

  it('still reads the unquoted form earlier versions wrote, and ignores a GPG fingerprint', async () => {
    setGlobal(['core.sshCommand', 'ssh -i /home/me/.ssh/id_plain -o IdentitiesOnly=yes'], ['user.signingKey', '440D7FEC95663AF8']);
    expect(await globalConfigKeyPaths(gitBin)).toEqual(['/home/me/.ssh/id_plain']);
  });

  it('reads nothing when the given git cannot run — instead of falling back to whatever PATH has', async () => {
    expect(await globalConfigKeyPaths(join(home, 'no-such-git'))).toEqual([]);
  });
});

describe('identityConfigScopes / clearIdentityConfig', () => {
  it('finds where an identity lives in the global config and clears it, key references included', async () => {
    setGlobal(
      ['user.name', 'Alice'],
      ['user.email', 'alice@example.com'],
      ['user.signingKey', 'C:\\Users\\alice\\.ssh\\id_sign.pub'],
      [
        'core.sshCommand',
        `SSH_ASKPASS="/home/alice/.config/gc/askpass-wrapper.sh" SSH_ASKPASS_REQUIRE=force DISPLAY=:0 ssh -i 'C:/Users/alice/.ssh/id_work' -o IdentitiesOnly=yes`,
      ],
    );
    const identity = {
      name: 'Alice',
      email: 'alice@example.com',
      // the store carries the path as picked; the command carries it as written for the shell
      sshKeyPath: 'C:\\Users\\alice\\.ssh\\id_work',
      signKeyPath: 'C:\\Users\\alice\\.ssh\\id_sign.pub',
    };
    expect(await identityConfigScopes(identity, undefined, gitBin)).toEqual([{ scope: 'global', name: 'Alice', email: 'alice@example.com' }]);

    await clearIdentityConfig('global', identity, undefined, gitBin);

    const left = (await globalConfigKeyPaths(gitBin)).length;
    expect(left).toBe(0); // both key references went with the identity
    expect(await identityConfigScopes(identity, undefined, gitBin)).toEqual([]);
  });

  it('leaves another person’s config and keys alone', async () => {
    setGlobal(
      ['user.name', 'Bob'],
      ['user.email', 'bob@example.com'],
      ['core.sshCommand', 'ssh -i /home/bob/.ssh/id_bob -o IdentitiesOnly=yes'],
    );
    const alice = { name: 'Alice', email: 'alice@example.com', sshKeyPath: '/home/alice/.ssh/id_alice' };
    await clearIdentityConfig('global', alice, undefined, gitBin);
    expect(await globalConfigKeyPaths(gitBin)).toEqual(['/home/bob/.ssh/id_bob']);
  });
});
