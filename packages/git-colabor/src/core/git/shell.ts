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
 */

/** A path as both a POSIX-style shell and native Windows tools read it: backslashes become slashes on Windows. */
export function toShellPath(p: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? p.replace(/\\/g, '/') : p;
}

/** One literal word for `sh`: single quotes keep every character except a single quote itself (`'\''` closes, escapes, reopens). */
export function shellQuote(word: string): string {
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

/**
 * The ssh command a push key needs — `ssh -i <key> -o IdentitiesOnly=yes`,
 * with the askpass helper in front when the extension's passphrase bridge
 * is reachable (it is what makes an encrypted key usable at push time).
 */
export function sshCommandFor(
  keyPath: string,
  opts: { askpassWrapper?: string; platform?: NodeJS.Platform } = {},
): string {
  const base = `ssh -i ${shellQuote(toShellPath(keyPath, opts.platform))} -o IdentitiesOnly=yes`;
  const wrapper = opts.askpassWrapper;
  return wrapper
    ? `SSH_ASKPASS="${toShellPath(wrapper, opts.platform)}" SSH_ASKPASS_REQUIRE=force DISPLAY=:0 ${base}`
    : base;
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
 * The SSH_ASKPASS shim for the tools this CLI spawns DIRECTLY on Windows
 * (`ssh-keygen -y`, `ssh-add`): they execve SSH_ASKPASS through
 * CreateProcessW, which runs only .exe/.cmd/.bat — the inbox ssh-keygen
 * answers "CreateProcessW failed error:193" for a script path, and no
 * passphrase ever arrives. A batch file is execve'd fine; it hands the
 * prompt (`%*`) to Node.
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
  return `@echo off\r\n"${portable(node)}" "${portable(askpassScript)}" %*\r\n`;
}

/**
 * The `gpg.ssh.program` script: ssh-keygen with the askpass helper in front
 * (the passphrase comes from the extension's session store), the `-f` key
 * exported for the helper, and Windows path ARGUMENTS converted to forward
 * slashes — git hands them over as `C:\\Users\\…` (the buffer file it is
 * asked to sign), and the ssh-keygen of Git for Windows is an MSYS program,
 * which reads them with `/`.
 */
export function signWrapperScript(askpassWrapper: string, platform: NodeJS.Platform = process.platform): string {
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
    `SSH_ASKPASS="${toShellPath(askpassWrapper, platform)}" SSH_ASKPASS_REQUIRE=force DISPLAY=:0 GIT_COLABOR_SIGNING_KEY="$signkey" exec ssh-keygen "$@"`,
    '',
  ].join('\n');
}
