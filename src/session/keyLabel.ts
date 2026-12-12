import type { StatusJson } from '../types.js';

/**
 * What a passphrase prompt calls a key: WHERE IT LIVES, never its
 * fingerprint — a path is what the user recognizes at a glance, a
 * `SHA256:…` string is not. The fingerprint is only the stand-in when no
 * path is known.
 */
export function keyLabel(path: string | undefined, fingerprint: string): string {
  return path ?? fingerprint;
}

/**
 * The key file behind a fingerprint among the known identities — an
 * identity's push key, or its bound SSH sign key. For prompts that are
 * handed only the fingerprint, like the push-time one. undefined when no
 * known identity has that key.
 */
export function keyPathFor(status: StatusJson | undefined, fingerprint: string): string | undefined {
  for (const i of status?.identities ?? []) {
    if (i.sshKeyFingerprint === fingerprint && i.sshKeyPath) return i.sshKeyPath;
    const sign = i.signKey;
    if (sign?.format === 'ssh' && sign.fingerprint === fingerprint) return sign.path;
  }
  return undefined;
}
