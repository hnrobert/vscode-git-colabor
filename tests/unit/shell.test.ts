import { describe, it, expect } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  agentRelayFiles,
  agentRelayServing,
  agentUnlocksForGit,
  askpassCmdScript,
  askpassWrapperScript,
  gitAgentSocket,
  gitSshReachesAgent,
  keyPathFromSshCommand,
  mentionsPath,
  samePath,
  shellQuote,
  signWrapperScript,
  sshCommandFor,
  toMsysPath,
  toShellPath,
} from '../../src/session/shell.js';
// the CLI's copy of the same module — the two must never drift apart
import * as cli from '../../packages/git-colabor/src/core/git/shell.js';

// The same cases as the CLI's tests/unit/shell.test.ts — the two copies of
// this module share no code, so they are pinned to one behavior by test.
const exec = promisify(execFile);

describe('sshCommandFor', () => {
  it('quotes the key path, so the shell cannot cut it at a space or eat a quote', () => {
    expect(sshCommandFor('/home/me/.ssh/id_ed25519')).toBe(`ssh -i '/home/me/.ssh/id_ed25519' -o IdentitiesOnly=yes`);
    const wrapper = '/home/me/.config/gc/askpass-wrapper.sh';
    expect(sshCommandFor("/home/me/My Keys/bob's id", { askpassWrapper: wrapper })).toBe(
      `SSH_ASKPASS="${wrapper}" SSH_ASKPASS_REQUIRE=force DISPLAY=:0 ssh -i '/home/me/My Keys/bob'\\''s id' -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new`,
    );
  });

  it('writes a Windows path with forward slashes — git runs this command in a POSIX-style shell there', () => {
    expect(
      sshCommandFor('C:\\Users\\Administrator\\.ssh\\id_ed25519', {
        platform: 'win32',
        askpassWrapper: 'C:\\Users\\Administrator\\AppData\\Roaming\\git-colabor\\askpass-wrapper.sh',
      }),
    ).toBe(
      `SSH_ASKPASS="C:/Users/Administrator/AppData/Roaming/git-colabor/askpass-wrapper.sh" SSH_ASKPASS_REQUIRE=force DISPLAY=:0 ssh -i 'C:/Users/Administrator/.ssh/id_ed25519' -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new`,
    );
  });

  it('leaves backslashes alone off Windows, where they are ordinary filename characters', () => {
    expect(toShellPath('/tmp/a\\b', 'darwin')).toBe('/tmp/a\\b');
    expect(shellQuote(`/tmp/a'b`)).toBe(`'/tmp/a'\\''b'`);
  });
});

describe('keyPathFromSshCommand', () => {
  it('reads back exactly what sshCommandFor wrote, for every platform form', () => {
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      const key = platform === 'win32' ? 'C:/Users/Administrator/.ssh/id_ed25519' : "/home/me/My Keys/bob's id";
      const command = sshCommandFor(key, { platform, askpassWrapper: '/home/me/.config/gc/askpass-wrapper.sh' });
      expect(keyPathFromSshCommand(command)).toBe(key);
    }
  });

  it('still reads the unquoted form earlier versions wrote', () => {
    expect(keyPathFromSshCommand('ssh -i /home/me/.ssh/id_ed25519 -o IdentitiesOnly=yes')).toBe('/home/me/.ssh/id_ed25519');
    expect(keyPathFromSshCommand('ssh -i "C:/Users/My Keys/id" -o IdentitiesOnly=yes')).toBe('C:/Users/My Keys/id');
    expect(keyPathFromSshCommand('ssh -o IdentitiesOnly=yes')).toBeUndefined();
  });
});

describe('path matching, separator style aside', () => {
  it('samePath', () => {
    expect(samePath('C:\\Users\\me\\.ssh\\id', 'C:/Users/me/.ssh/id')).toBe(true);
    expect(samePath('C:\\Users\\me\\.ssh\\id', 'C:/Users/me/.ssh/other')).toBe(false);
  });

  it('mentionsPath — what logout uses to recognize a key inside a config value', () => {
    // the config carries the command this extension wrote, the store the path as picked
    const command = sshCommandFor('C:\\Users\\me\\.ssh\\id', { platform: 'win32' });
    expect(mentionsPath(command, 'C:\\Users\\me\\.ssh\\id')).toBe(true);
    expect(mentionsPath(command, 'C:\\Users\\me\\.ssh\\id.pub')).toBe(false); // callers strip .pub themselves
    expect(mentionsPath(command, 'C:\\Users\\me\\.ssh\\other')).toBe(false);
  });
});

describe('the command as a real shell runs it', () => {
  /**
   * `ssh -G` resolves its configuration without any network access. An
   * identity file that does not exist is named in a warning — which is
   * exactly the path ssh received, after the shell had its way with it.
   */
  async function identityFileSshSaw(command: string): Promise<string> {
    try {
      return (await exec('sh', ['-c', `${command} -G example.com`])).stderr;
    } catch (e) {
      return (e as { stderr?: string }).stderr ?? '';
    }
  }

  it.skipIf(process.platform === 'win32')('hands ssh the key path intact — spaces, a quote, and a Windows-style path alike', async () => {
    for (const key of ["/tmp/ca dir/bob's key", 'C:/Users/Robert He/.ssh/id_ed25519']) {
      const command = sshCommandFor(key, { askpassWrapper: '/tmp/ca dir/askpass-wrapper.sh' });
      expect(await identityFileSshSaw(command)).toContain(`Identity file ${key} not accessible`);
    }
  });

  it.skipIf(process.platform === 'win32')('is what a bare Windows path used to become — the bug, in ssh\'s own words', async () => {
    // the command earlier versions wrote: the shell strips every backslash, ssh looks for a path that is not there
    const old = 'ssh -i C:\\Users\\Administrator\\.ssh\\id_ed25519 -o IdentitiesOnly=yes';
    expect(await identityFileSshSaw(old)).toContain('Identity file C:UsersAdministrator.sshid_ed25519 not accessible');
  });
});

describe('the agent, as far as git is concerned', () => {
  const nowhere = '/nonexistent-data-dir'; // no relay socket, no pid file

  it("off Windows it is the agent git's ssh talks to — a key held there needs no passphrase", () => {
    expect(gitSshReachesAgent('darwin', nowhere)).toBe(true);
    expect(gitSshReachesAgent('linux', nowhere)).toBe(true);
    expect(agentUnlocksForGit(true)).toBe(gitSshReachesAgent()); // whatever this machine is
    expect(agentUnlocksForGit(false)).toBe(false);
    expect(agentUnlocksForGit(undefined)).toBe(false);
  });

  it("on Windows only while the agent relay serves — the keys sit in the ssh-agent service, which Git for Windows' ssh cannot open", () => {
    expect(gitSshReachesAgent('win32', nowhere)).toBe(false);
    expect(gitAgentSocket('win32', {}, nowhere)).toBeUndefined();
  });

  it('the relay serves while its socket file exists and the relay that wrote the pid beside it is alive', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ca-relay-'));
    const { socket, pidFile } = agentRelayFiles(dir);
    try {
      writeFileSync(socket, '');
      expect(agentRelayServing(dir, () => true)).toBe(false); // a socket nobody vouches for
      writeFileSync(pidFile, '4242\n');
      expect(agentRelayServing(dir, (pid) => pid === 4242)).toBe(true);
      expect(agentRelayServing(dir, () => false)).toBe(false); // killed relay: stale socket, dead pid
      expect(gitSshReachesAgent('win32', dir, () => true)).toBe(true);
      expect(gitAgentSocket('win32', {}, dir, () => true)).toBe(toMsysPath(socket));
      // the user's own agent is never overridden
      expect(gitAgentSocket('win32', { SSH_AUTH_SOCK: '/tmp/their-agent' }, dir, () => true)).toBeUndefined();
      // not Windows: no relay needed, none spelled out
      expect(gitAgentSocket('darwin', {}, dir, () => true)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a Windows path as Git for Windows (an MSYS program) spells it', () => {
    expect(toMsysPath('C:\\Users\\me\\AppData\\Roaming\\git-colabor\\agent.sock')).toBe(
      '/c/Users/me/AppData/Roaming/git-colabor/agent.sock',
    );
    expect(toMsysPath('D:/keys')).toBe('/d/keys');
    expect(toMsysPath('/home/me/x')).toBe('/home/me/x');
  });

  it('the ssh command and the sign wrapper name the relay socket when there is one — and only then', () => {
    const key = 'C:\\Users\\me\\.ssh\\id_work';
    const wrapper = 'C:\\Users\\me\\AppData\\Roaming\\git-colabor\\askpass-wrapper.sh';
    const agentSocket = '/c/Users/me/AppData/Roaming/git-colabor/agent.sock';
    expect(sshCommandFor(key, { platform: 'win32', askpassWrapper: wrapper, agentSocket })).toBe(
      `SSH_AUTH_SOCK='${agentSocket}' SSH_ASKPASS="C:/Users/me/AppData/Roaming/git-colabor/askpass-wrapper.sh" SSH_ASKPASS_REQUIRE=force DISPLAY=:0 ssh -i 'C:/Users/me/.ssh/id_work' -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new`,
    );
    // without the askpass prefix too: the agent alone makes an encrypted key usable
    expect(sshCommandFor(key, { platform: 'win32', agentSocket })).toBe(
      `SSH_AUTH_SOCK='${agentSocket}' ssh -i 'C:/Users/me/.ssh/id_work' -o IdentitiesOnly=yes`,
    );
    expect(keyPathFromSshCommand(sshCommandFor(key, { platform: 'win32', agentSocket }))).toBe('C:/Users/me/.ssh/id_work');
    expect(signWrapperScript(wrapper, 'win32', agentSocket)).toContain(
      `SSH_AUTH_SOCK='${agentSocket}' SSH_ASKPASS="C:/Users/me/AppData/Roaming/git-colabor/askpass-wrapper.sh" SSH_ASKPASS_REQUIRE=force DISPLAY=:0 GIT_COLABOR_SIGNING_KEY="$signkey" exec ssh-keygen "$@"`,
    );
    expect(signWrapperScript(wrapper, 'win32')).not.toContain('SSH_AUTH_SOCK');
  });
});

describe('one behavior in both packages', () => {
  // the extension and the CLI each carry a copy of these helpers (no shared
  // runtime code); git must see exactly the same thing from either side
  it('builds the same wrapper scripts', () => {
    const askpass = 'C:\\Users\\me\\AppData\\Roaming\\git-colabor\\askpass-wrapper.sh';
    const node = 'C:\\Program Files\\Microsoft VS Code\\Code.exe';
    expect(askpassWrapperScript(node, 'C:\\Users\\me\\ext\\askpass.cjs', 'win32')).toBe(
      cli.askpassWrapperScript(node, 'C:\\Users\\me\\ext\\askpass.cjs', 'win32'),
    );
    expect(signWrapperScript(askpass, 'win32')).toBe(cli.signWrapperScript(askpass, 'win32'));
    expect(signWrapperScript(askpass, 'win32')).toContain('SSH_ASKPASS="C:/Users/me/AppData/Roaming/git-colabor/askpass-wrapper.sh"');
    expect(askpassCmdScript(node, 'C:\\Users\\me\\ext\\askpass.cjs', 'C:\\Users\\me')).toBe(
      cli.askpassCmdScript(node, 'C:\\Users\\me\\ext\\askpass.cjs', 'C:\\Users\\me'),
    );
  });

  it('counts the agent the same way', () => {
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      expect(gitSshReachesAgent(platform, '/nonexistent-data-dir', () => true)).toBe(
        cli.gitSshReachesAgent(platform, '/nonexistent-data-dir', () => true),
      );
      expect(gitAgentSocket(platform, {}, '/nonexistent-data-dir', () => true)).toBe(
        cli.gitAgentSocket(platform, {}, '/nonexistent-data-dir', () => true),
      );
    }
    expect(agentUnlocksForGit(true)).toBe(cli.agentUnlocksForGit(true));
  });

  it('builds and reads the same ssh command, and matches paths the same way', () => {
    for (const platform of ['win32', 'darwin'] as const) {
      const key = platform === 'win32' ? 'C:\\Users\\Robert He\\.ssh\\id_work' : '/home/robert he/.ssh/id_work';
      const opts = { platform, askpassWrapper: '/home/robert he/.config/gc/askpass-wrapper.sh' };
      expect(sshCommandFor(key, opts)).toBe(cli.sshCommandFor(key, opts));
      expect(keyPathFromSshCommand(sshCommandFor(key, opts))).toBe(cli.keyPathFromSshCommand(cli.sshCommandFor(key, opts)));
    }
    expect(samePath('C:\\a\\id', 'C:/a/id')).toBe(cli.samePath('C:\\a\\id', 'C:/a/id'));
  });
});
