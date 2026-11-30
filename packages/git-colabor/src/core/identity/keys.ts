import { resolve } from 'node:path';
import { runBin } from '../git/exec.js';
import { AppError } from '../errors.js';

const FP_RE = /SHA256:[A-Za-z0-9+/=]+/;

/**
 * What ssh-keygen says for a key it could not decrypt with the empty
 * passphrase. Seen as the FIRST line of stderr, before any exit.
 */
export const WRONG_PASSPHRASE_RE = /passphrase|incorrect|failed to load|error in libcrypto/i;

/** No ssh-keygen call may hold a command longer than this. */
const PROBE_TIMEOUT_MS = 5000;

/** Fingerprint of a key file via `ssh-keygen -lf` → "SHA256:…". */
export async function fingerprintOfFile(path: string): Promise<string> {
  const r = await runBin('ssh-keygen', ['-lf', path], { timeoutMs: PROBE_TIMEOUT_MS });
  if (r.exitCode !== 0) {
    throw new AppError({
      code: 'KEY_READ_FAILED',
      message: `cannot read key fingerprint: ${r.stderr.trim() || 'ssh-keygen failed'}`,
    });
  }
  const m = r.stdout.match(FP_RE);
  if (!m) throw new AppError({ code: 'KEY_READ_FAILED', message: `unparseable ssh-keygen output: ${r.stdout}` });
  return m[0];
}

/**
 * Whether a key is passphrase-protected. Probe: `ssh-keygen -y -P "" -f key`
 * prints the public key and exits 0 for a plain key; an encrypted one answers
 * "incorrect passphrase supplied to decrypt private key" on stderr. THAT LINE
 * is the verdict, taken the moment it lands — never the exit: Windows' inbox
 * ssh-keygen reports it and then never exits, and waiting for the exit hung
 * `identity set --key` forever. Everything else follows the exit code; a
 * child still silent at the timeout counts as encrypted (a plain key answers
 * at once) and is killed.
 */
export async function isEncrypted(path: string): Promise<boolean> {
  const r = await runBin('ssh-keygen', ['-y', '-P', '', '-f', path], {
    timeoutMs: PROBE_TIMEOUT_MS,
    failOnStderr: WRONG_PASSPHRASE_RE,
  });
  return r.exitCode !== 0;
}

/** Whether a referenced key is still usable (present + parseable fingerprint). */
export async function keyUsable(path: string): Promise<boolean> {
  try {
    await fingerprintOfFile(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Reference a key at its SOURCE path — no copy is made, the file is never
 * modified, and the identity stores the absolute path. Broken references
 * (moved/deleted/rotated source) are detected at `use` time and degrade to
 * a key-less apply (see apply.ts).
 */
export async function importKey(sourcePath: string): Promise<{ path: string; fingerprint: string; encrypted: boolean }> {
  const fingerprint = await fingerprintOfFile(sourcePath); // throws KEY_READ_FAILED when unreadable
  const encrypted = await isEncrypted(sourcePath);
  return { path: resolve(sourcePath), fingerprint, encrypted };
}
