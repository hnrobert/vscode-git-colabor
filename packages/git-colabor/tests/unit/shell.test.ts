import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import {
  askpassCmdScript,
  askpassWrapperScript,
  keyPathFromSshCommand,
  samePath,
  shellQuote,
  signWrapperScript,
  sshCommandFor,
  toShellPath,
} from '../../src/core/git/shell.js';

const exec = promisify(execFile);

describe('sshCommandFor', () => {
  it('quotes the key path, so the shell cannot cut it at a space or eat a quote', () => {
    expect(sshCommandFor('/home/me/.ssh/id_ed25519')).toBe(`ssh -i '/home/me/.ssh/id_ed25519' -o IdentitiesOnly=yes`);
    const wrapper = '/home/me/.config/gc/askpass-wrapper.sh';
    expect(sshCommandFor("/home/me/My Keys/bob's id", { askpassWrapper: wrapper })).toBe(
      `SSH_ASKPASS="${wrapper}" SSH_ASKPASS_REQUIRE=force DISPLAY=:0 ssh -i '/home/me/My Keys/bob'\\''s id' -o IdentitiesOnly=yes`,
    );
  });

  it('writes a Windows path with forward slashes — git runs this command in a POSIX-style shell there', () => {
    expect(
      sshCommandFor('C:\\Users\\Administrator\\.ssh\\id_ed25519', {
        platform: 'win32',
        askpassWrapper: 'C:\\Users\\Administrator\\AppData\\Roaming\\git-colabor\\askpass-wrapper.sh',
      }),
    ).toBe(
      `SSH_ASKPASS="C:/Users/Administrator/AppData/Roaming/git-colabor/askpass-wrapper.sh" SSH_ASKPASS_REQUIRE=force DISPLAY=:0 ssh -i 'C:/Users/Administrator/.ssh/id_ed25519' -o IdentitiesOnly=yes`,
    );
  });

  it('leaves backslashes alone off Windows, where they are ordinary filename characters', () => {
    expect(toShellPath('/tmp/a\\b', 'darwin')).toBe('/tmp/a\\b');
    expect(toShellPath('/tmp/a\\b', 'linux')).toBe('/tmp/a\\b');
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
    expect(keyPathFromSshCommand('SSH_ASKPASS="/x/w.sh" SSH_ASKPASS_REQUIRE=force ssh -i /k -o IdentitiesOnly=yes')).toBe('/k');
    expect(keyPathFromSshCommand('ssh -i "C:/Users/My Keys/id" -o IdentitiesOnly=yes')).toBe('C:/Users/My Keys/id');
  });

  it('finds no key when there is none', () => {
    expect(keyPathFromSshCommand('ssh -o IdentitiesOnly=yes')).toBeUndefined();
    expect(keyPathFromSshCommand('')).toBeUndefined();
    expect(keyPathFromSshCommand(undefined)).toBeUndefined();
  });
});

describe('samePath', () => {
  it('ignores the separator style, nothing else', () => {
    expect(samePath('C:\\Users\\me\\.ssh\\id', 'C:/Users/me/.ssh/id')).toBe(true);
    expect(samePath('/home/me/.ssh/id', '/home/me/.ssh/id')).toBe(true);
    expect(samePath('C:\\Users\\me\\.ssh\\id', 'C:/Users/me/.ssh/other')).toBe(false);
    expect(samePath('/home/me/.ssh/id.pub', '/home/me/.ssh/id')).toBe(false);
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

describe('wrapper scripts', () => {
  it('the askpass helper runs the VS Code binary AS NODE, over forward-slash paths on Windows', () => {
    expect(askpassWrapperScript('C:\\Program Files\\Microsoft VS Code\\Code.exe', 'C:\\Users\\me\\ext\\resources\\askpass.cjs', 'win32')).toBe(
      '#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec "C:/Program Files/Microsoft VS Code/Code.exe" "C:/Users/me/ext/resources/askpass.cjs" "$@"\n',
    );
    // off Windows nothing is rewritten
    expect(askpassWrapperScript('/opt/Code', '/opt/ext/askpass.cjs', 'linux')).toBe(
      '#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec "/opt/Code" "/opt/ext/askpass.cjs" "$@"\n',
    );
  });

  it('the Windows shim for NATIVE tools is a batch file, ASCII whatever the user name', () => {
    const home = 'C:\\Users\\张三';
    const script = askpassCmdScript(
      'C:\\Users\\张三\\.vscode-server\\cli\\servers\\Stable-abc\\server\\node.exe',
      'C:\\Users\\张三\\.vscode-server\\extensions\\hnrobert.vscode-git-colabor-0.3.0\\resources\\askpass.cjs',
      home,
    );
    // cmd.exe decodes the file in the OEM code page: nothing but ASCII may be in it
    expect([...script].every((c) => c.charCodeAt(0) < 128)).toBe(true);
    expect(script).toBe(
      '@echo off\r\n"%USERPROFILE%\\.vscode-server\\cli\\servers\\Stable-abc\\server\\node.exe" "%USERPROFILE%\\.vscode-server\\extensions\\hnrobert.vscode-git-colabor-0.3.0\\resources\\askpass.cjs" %*\r\n',
    );
    // outside the profile the path is written as is (forward slashes are not cmd's)
    expect(askpassCmdScript('D:/tools/node.exe', 'D:/tools/askpass.cjs', home)).toBe('@echo off\r\n"D:\\tools\\node.exe" "D:\\tools\\askpass.cjs" %*\r\n');
  });

  it('the sign wrapper names the askpass helper the same way', () => {
    const script = signWrapperScript('C:\\Users\\me\\AppData\\Roaming\\git-colabor\\askpass-wrapper.sh', 'win32');
    expect(script).toContain(
      'SSH_ASKPASS="C:/Users/me/AppData/Roaming/git-colabor/askpass-wrapper.sh" SSH_ASKPASS_REQUIRE=force DISPLAY=:0 GIT_COLABOR_SIGNING_KEY="$signkey" exec ssh-keygen "$@"',
    );
    expect(script.startsWith('#!/bin/sh\n')).toBe(true);
  });
});

describe('the sign wrapper as git runs it', () => {
  let dir: string;
  let prevPath: string | undefined;
  const log = (name: string): string => join(dir, name);

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ca-signwrap-'));
    // a stand-in ssh-keygen that only records what it was given
    const fake = '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$CA_ARGS"\nprintf \'%s\' "$GIT_COLABOR_SIGNING_KEY" > "$CA_SIGNKEY"\nprintf \'%s\' "$SSH_ASKPASS" > "$CA_ASKPASS"\n';
    await writeFile(log('ssh-keygen'), fake);
    await chmod(log('ssh-keygen'), 0o700);
    prevPath = process.env.PATH;
    process.env.PATH = `${dir}${delimiter}${prevPath}`;
  });
  afterAll(async () => {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    await rm(dir, { recursive: true, force: true });
  });

  it.skipIf(process.platform === 'win32')('hands ssh-keygen every argument intact, Windows paths as forward slashes', async () => {
    const wrapper = log('sign-wrapper.sh');
    await writeFile(wrapper, signWrapperScript('C:\\Users\\me\\AppData\\Roaming\\git-colabor\\askpass-wrapper.sh', 'win32'));
    await exec('sh', [
      wrapper,
      '-Y', 'sign', '-n', 'git',
      '-f', 'C:\\Users\\me\\.ssh\\id_work', // the key
      'C:\\Users\\me\\Temp\\buffer file', // what git asks to sign — a Windows temp path, with a space
      '/tmp/plain arg', // a POSIX path: untouched
    ], { env: { ...process.env, CA_ARGS: log('args'), CA_SIGNKEY: log('signkey'), CA_ASKPASS: log('askpass') } });

    // order and argument boundaries survive; only the Windows paths were rewritten
    expect((await readFile(log('args'), 'utf8')).split('\n')).toEqual([
      '-Y', 'sign', '-n', 'git', '-f',
      'C:/Users/me/.ssh/id_work',
      'C:/Users/me/Temp/buffer file',
      '/tmp/plain arg',
      '',
    ]);
    // the helper gets the key to fingerprint, and the askpass path reads in its shell
    expect(await readFile(log('signkey'), 'utf8')).toBe('C:\\Users\\me\\.ssh\\id_work');
    expect(await readFile(log('askpass'), 'utf8')).toBe('C:/Users/me/AppData/Roaming/git-colabor/askpass-wrapper.sh');
  });
});
