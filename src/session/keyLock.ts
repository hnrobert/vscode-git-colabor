import { agentUnlocksForGit } from './shell.js';

/**
 * What spares the passphrase of an encrypted key: one banked in this
 * session, or an agent holding the key — but only an agent git's own ssh can
 * reach (agentUnlocksForGit; never the one on Windows). The tree's "locked"
 * mark and the passphrase prompt both ask this, so they can never disagree.
 */
export function passphraseCovered(
  fingerprint: string,
  inAgent: boolean | undefined,
  banked: (fingerprint: string) => boolean,
  agentUnlocks: (inAgent: boolean | undefined) => boolean = agentUnlocksForGit,
): boolean {
  return banked(fingerprint) || agentUnlocks(inAgent);
}
