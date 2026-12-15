/**
 * Building and reading the command lines git hands to a shell — `git` runs
 * `core.sshCommand` through `sh`, and on Windows that is a POSIX-style
 * shell (Git for Windows'), whatever the rest of the machine looks like.
 *
 * A key path interpolated bare into such a line is mangled twice over: a
 * Windows path loses every backslash to the shell (`C:\Users\x\.ssh\id`
 * arrives as `C:Usersx.sshid`), and on any platform a path with a space is
 * cut in two. ssh then finds no key at that path, falls back to its own
 * defaults, and the configured key is silently ignored.
 *
 * Mirrors the CLI's `core/git/shell.ts` (the two packages share no runtime
 * code); keep both in step.
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** A path as both a POSIX-style shell and native Windows tools read it: backslashes become slashes on Windows. */
export function toShellPath(p: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? p.replace(/\\/g, '/') : p;
}

/** A Windows path as an MSYS program reads it — Git for Windows' ssh among them: `C:\Users\me\x` → `/c/Users/me/x`. */
export function toMsysPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_m, drive: string) => `/${drive.toLowerCase()}`);
}

/** Is a process still running? (Signal 0 probes for existence; EPERM means it is there but not ours to signal.) */
export function pidIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM = exists but owned by another user; ESRCH = dead
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The agent relay's files inside the data dir: the unix socket Git for Windows' ssh connects to, and the relay's Windows pid. */
export function agentRelayFiles(dir: string): { socket: string; pidFile: string } {
  return { socket: join(dir, 'agent.sock'), pidFile: join(dir, 'agent.sock.pid') };
}

/**
 * Windows only: is the agent relay serving? See gitSshReachesAgent for what
 * it is for. The relay is `resources/agent-relay.pl`, an MSYS process the
 * extension host runs with Git's perl: it owns the unix socket and carries
 * every connection to the host over its own stdin/stdout, and the host talks
 * to the ssh-agent service's named pipe.
 *
 * Serving means: the socket file exists and the relay that wrote its pid next
 * to it is still alive. A relay that exits normally removes both; a killed
 * one leaves the socket behind, and the dead pid is what gives that away —
 * the next start then takes the socket over.
 */
export function agentRelayServing(dir: string, isAlive: (pid: number) => boolean = pidIsAlive): boolean {
  const { socket, pidFile } = agentRelayFiles(dir);
  if (!existsSync(socket)) return false;
  try {
    return isAlive(Number(readFileSync(pidFile, 'utf8').trim()));
  } catch {
    return false; // no pid file: nobody vouches for the socket
  }
}

/** Windows only: the data dir as both packages compute it — `%APPDATA%\git-colabor`. */
function relayDataDir(): string {
  return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'git-colabor');
}

/** One literal word for `sh`: single quotes keep every character except a single quote itself (`'\''` closes, escapes, reopens). */
export function shellQuote(word: string): string {
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

/**
 * The ssh command a push key needs — `ssh -i <key> -o IdentitiesOnly=yes`,
 * with the askpass helper in front (it is what makes an encrypted key
 * usable at push time: ssh asks it for the passphrase instead of a tty).
 *
 * `agentSocket` is SSH_AUTH_SOCK spelled out for the command: only needed
 * where ssh cannot simply inherit the agent (Windows, see gitSshReachesAgent).
 *
 * SSH_ASKPASS_REQUIRE=force sends EVERY prompt to the helper, not only
 * passphrases — on first contact with a host that includes "Are you sure
 * you want to continue connecting?", which the helper cannot answer: a
 * brand-new machine could not even clone over ssh ("Host key verification
 * failed"). `StrictHostKeyChecking=accept-new` takes that prompt away: an
 * unknown host is trusted on first contact, a CHANGED host key is still
 * refused — by ssh, without asking.
 */
export function sshCommandFor(
  keyPath: string,
  opts: { askpassWrapper?: string; platform?: NodeJS.Platform; agentSocket?: string } = {},
): string {
  const base = `ssh -i ${shellQuote(toShellPath(keyPath, opts.platform))} -o IdentitiesOnly=yes`;
  const env = [
    opts.agentSocket ? `SSH_AUTH_SOCK=${shellQuote(opts.agentSocket)}` : undefined,
    opts.askpassWrapper
      ? `SSH_ASKPASS="${toShellPath(opts.askpassWrapper, opts.platform)}" SSH_ASKPASS_REQUIRE=force DISPLAY=:0`
      : undefined,
  ].filter(Boolean);
  return env.length > 0 ? `${env.join(' ')} ${base}${opts.askpassWrapper ? ' -o StrictHostKeyChecking=accept-new' : ''}` : base;
}

/**
 * Can the OpenSSH git runs — the `ssh` of the command above, the
 * `ssh-keygen` of the sign wrapper — reach the agent the tools here load
 * keys into?
 *
 * Off Windows yes: `ssh-add` and that ssh are one OpenSSH family on one
 * agent socket, so an agent-held key pushes and signs with no passphrase.
 * On Windows only through the agent relay (agentRelayServing): keys are
 * loaded with Windows' own OpenSSH into the ssh-agent service, and git runs
 * Git for Windows' ssh, which cannot open that service's named pipe
 * (measured: "Could not open a connection to your authentication agent").
 * Running Windows' ssh for git instead is no way out: with a pipe where a
 * terminal should be — how VS Code's own git drives it — it never completes
 * the exchange (measured). So without the relay an encrypted key stays
 * locked for git until the passphrase is in the session, whatever the agent
 * holds.
 */
export function gitSshReachesAgent(
  platform: NodeJS.Platform = process.platform,
  dir: string = relayDataDir(),
  isAlive: (pid: number) => boolean = pidIsAlive,
): boolean {
  return platform !== 'win32' || agentRelayServing(dir, isAlive);
}

/**
 * SSH_AUTH_SOCK for the ssh command — only where it must be spelled out:
 * on Windows, the relay's socket, when a relay serves and the user runs no
 * agent of their own (their SSH_AUTH_SOCK is left alone). Off Windows ssh
 * inherits the agent like any other program.
 */
export function gitAgentSocket(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  dir: string = relayDataDir(),
  isAlive: (pid: number) => boolean = pidIsAlive,
): string | undefined {
  if (platform !== 'win32' || env.SSH_AUTH_SOCK || !agentRelayServing(dir, isAlive)) return undefined;
  return toMsysPath(agentRelayFiles(dir).socket);
}

/** Does an agent-held key spare the passphrase for git? Only where git's own ssh reaches that agent (gitSshReachesAgent). */
export function agentUnlocksForGit(inAgent: boolean | undefined): boolean {
  return inAgent === true && gitSshReachesAgent();
}

/**
 * The `-i <path>` argument of an ssh command line, read the way `sh` reads
 * it: a bare word, or a quoted word (which may contain spaces). Accepts the
 * unquoted form earlier versions wrote as well.
 */
export function keyPathFromSshCommand(cmd: string | undefined): string | undefined {
  if (!cmd) return undefined;
  const m = cmd.match(/(?:^|\s)-i\s+(?:'((?:[^']|'\\'')*)'|"((?:[^"\\]|\\.)*)"|(\S+))/);
  if (!m) return undefined;
  if (m[1] !== undefined) return m[1].replace(/'\\''/g, "'");
  if (m[2] !== undefined) return m[2].replace(/\\(["\\$`])/g, '$1');
  return m[3];
}

/** Same file, separator style aside — shell commands carry `/` on Windows, the store carries `\`. */
export function samePath(a: string, b: string): boolean {
  return a === b || a.replace(/\\/g, '/') === b.replace(/\\/g, '/');
}

/** Does `text` mention this path anywhere, separator style aside? (logout decides what to unset by matching key paths inside config values.) */
export function mentionsPath(text: string, path: string): boolean {
  return text.replace(/\\/g, '/').includes(path.replace(/\\/g, '/'));
}

/**
 * The SSH_ASKPASS helper git's ssh runs for a passphrase: a shell shim
 * around the bundled askpass.cjs (ssh execve()s SSH_ASKPASS, so the script
 * needs this Node to run it).
 *
 * ELECTRON_RUN_AS_NODE=1 is set here rather than inherited: `node` is the
 * VS Code binary, and without that flag it starts a whole new window
 * instead of running the script. Both paths use forward slashes — this
 * file is read by the POSIX-style shell git runs on Windows, which does not
 * resolve backslash paths.
 */
export function askpassWrapperScript(node: string, askpassScript: string, platform: NodeJS.Platform = process.platform): string {
  return `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec "${toShellPath(node, platform)}" "${toShellPath(askpassScript, platform)}" "$@"\n`;
}

/**
 * The SSH_ASKPASS shim for the NATIVE Windows tools that run with the
 * askpass prefix: the ones spawned directly (`ssh-keygen -y`, `ssh-add`).
 * They execve SSH_ASKPASS through CreateProcessW, which runs only
 * .exe/.cmd/.bat — the inbox ssh-keygen answers "CreateProcessW failed
 * error:193" for a script path, and no passphrase ever arrives. A batch file
 * is execve'd fine; it hands the prompt (`%*`) to Node. Git's own ssh is not
 * among them: it runs through git's shell, which takes the `.sh` wrapper.
 *
 * ELECTRON_RUN_AS_NODE is set for the same reason as in the shell wrapper:
 * the Node handed in may be the VS Code binary (a local extension host).
 *
 * The file stays ASCII: cmd.exe decodes it in the OEM code page, so a
 * non-ASCII user name would turn into mojibake — paths under the profile
 * go through `%USERPROFILE%`, which cmd expands itself. Anything outside
 * the profile is written as is.
 */
export function askpassCmdScript(node: string, askpassScript: string, home: string): string {
  const portable = (p: string): string => {
    const native = p.replace(/\//g, '\\');
    const prefix = `${home.replace(/\//g, '\\').replace(/\\+$/, '')}\\`;
    return native.toLowerCase().startsWith(prefix.toLowerCase()) ? `%USERPROFILE%\\${native.slice(prefix.length)}` : native;
  };
  return `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${portable(node)}" "${portable(askpassScript)}" %*\r\n`;
}

/**
 * The `gpg.ssh.program` script: ssh-keygen with the askpass helper in front
 * (the passphrase comes from the extension's session store), the `-f` key
 * exported for the helper, and Windows path ARGUMENTS converted to forward
 * slashes — git hands them over as `C:\\Users\\…` (the buffer file it is
 * asked to sign), and the ssh-keygen of Git for Windows is an MSYS program,
 * which reads them with `/`.
 *
 * `agentSocket` (SSH_AUTH_SOCK) goes in front when the key signs through
 * the agent — the only way an encrypted key signs with no passphrase.
 */
export function signWrapperScript(
  askpassWrapper: string,
  platform: NodeJS.Platform = process.platform,
  agentSocket?: string,
): string {
  return [
    '#!/bin/sh',
    '# the key being signed with, for the askpass helper: some ssh-keygen builds ask with a bare',
    '# "Enter passphrase:" and no key path, so it could not fingerprint the key from the prompt',
    'signkey=',
    'prev=',
    'for a in "$@"; do',
    '  if [ "$prev" = "-f" ]; then signkey="$a"; break; fi',
    '  prev="$a"',
    'done',
    '# git hands over Windows paths (C:\\Users\\...). Git for Windows\' ssh-keygen is an MSYS program',
    '# and reads them with forward slashes: rotate every argument through once, converting only those.',
    'left=$#',
    'while [ "$left" -gt 0 ]; do',
    '  a=$1',
    '  case "$a" in',
    "    [A-Za-z]:\\\\*) a=$(printf '%s\\n' \"$a\" | tr '\\\\' '/') ;;",
    '  esac',
    '  set -- "$@" "$a"',
    '  shift',
    '  left=$((left - 1))',
    'done',
    `${agentSocket ? `SSH_AUTH_SOCK=${shellQuote(agentSocket)} ` : ''}SSH_ASKPASS="${toShellPath(askpassWrapper, platform)}" SSH_ASKPASS_REQUIRE=force DISPLAY=:0 GIT_COLABOR_SIGNING_KEY="$signkey" exec ssh-keygen "$@"`,
    '',
  ].join('\n');
}
