import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import type { SignKeyJson, SigningJson } from '../types.js';
import { agentUnlocksForGit } from './shell.js';

/** A concrete key to sign commits with. */
export type SigningKey = { format: 'openpgp' | 'ssh'; key: string };

/**
 * This window's signing layer: `undefined` = untouched (repo / global config
 * decides), `'off'` = Stop (inject commit.gpgsign=false), a key = sign with it.
 */
export type WindowSigning = SigningKey | 'off' | undefined;

export type SigningMatch = 'match' | 'mismatch' | 'unknown';

type KeyOwner = { id: string; email: string; sshKeyPath?: string; gpgKey?: string; signKey?: SignKeyJson | null };

const FORMAT_LABEL: Record<string, string> = { openpgp: 'GPG', ssh: 'SSH', x509: 'X.509' };

/** On Windows one key file is spelled with `\` in the store and with `/` in what git reports back. */
const winSlashes = /\\/g;

/**
 * What an identity signs with: its dedicated sign key wins (GPG or SSH from
 * the bindings table), else its GPG key, else its SSH auth key — mirrors the
 * CLI's signingConfigFor. Agent-held SSH keys sign via the `.pub` half
 * (`ssh-keygen -Y sign` consults the agent only for a public key path) —
 * but only where git's ssh-keygen reaches that agent; elsewhere the private
 * file (askpass) is all that can sign.
 */
export function identitySigningKey(
  i: { hasKey?: boolean; sshKeyPath?: string; sshKeyFingerprint?: string; inAgent?: boolean; gpgKey?: string; signKey?: SignKeyJson | null },
  exists: (path: string) => boolean = existsSync,
  agentUnlocks: (inAgent: boolean | undefined) => boolean = agentUnlocksForGit,
): SigningKey | undefined {
  const sk = i.signKey;
  if (sk?.format === 'openpgp' && sk.key) return { format: 'openpgp', key: sk.key };
  if (sk?.format === 'ssh' && sk.path) {
    const pub = `${sk.path}.pub`;
    const agentHoldsIt = agentUnlocks(i.inAgent) && (!sk.fingerprint || !i.sshKeyFingerprint || sk.fingerprint === i.sshKeyFingerprint);
    return { format: 'ssh', key: agentHoldsIt && exists(pub) ? pub : sk.path };
  }
  if (i.gpgKey) return { format: 'openpgp', key: i.gpgKey };
  if (!i.hasKey || !i.sshKeyPath) return undefined;
  const pub = `${i.sshKeyPath}.pub`;
  return { format: 'ssh', key: agentUnlocks(i.inAgent) && exists(pub) ? pub : i.sshKeyPath };
}

/**
 * Overlay this window's layer on the file-scope state from the CLI. Env
 * config outranks every config file, so a window setting always wins; the
 * file state stays reachable as `below` for the tooltip.
 */
export function overlayWindowSigning(file: SigningJson, win: WindowSigning): SigningJson {
  if (!win) return file;
  const layer = { scope: 'window', origin: null, below: file };
  return win === 'off'
    ? { ...layer, enabled: false, key: null, format: file.format }
    : { ...layer, enabled: true, key: win.key, format: win.format };
}

/** Same key? Ignores a `.pub` suffix; a GPG key id matches the tail of its fingerprint. */
export function sameKey(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const x = a.trim().replace(/\.pub$/, '').replace(winSlashes, '/');
  const y = b.trim().replace(/\.pub$/, '').replace(winSlashes, '/');
  if (x === y) return true;
  const hex = (k: string) => (/^(0x)?[0-9a-f]{8,}!?$/i.test(k) ? k.replace(/^0x/i, '').replace(/!$/, '').toUpperCase() : undefined);
  const hx = hex(x);
  const hy = hex(y);
  return !!hx && !!hy && (hx.endsWith(hy) || hy.endsWith(hx));
}

/**
 * Does the signing key belong to the committer? A key another identity owns,
 * or a GPG key whose user ids lack the committer's email, is a `mismatch`
 * (hosts like GitHub show such commits as Unverified); anything we cannot
 * tell is `unknown` and never warns.
 */
export function signingMatch(s: SigningJson, active: KeyOwner | undefined, identities: KeyOwner[]): SigningMatch {
  if (!s.enabled || !s.key || !active) return 'unknown';
  const owns = (i: KeyOwner) =>
    s.format === 'ssh'
      ? sameKey(s.key, i.sshKeyPath) || (!!i.signKey && i.signKey.format === 'ssh' && sameKey(s.key, i.signKey.path))
      : sameKey(s.key, i.gpgKey) || (!!i.signKey && i.signKey.format === 'openpgp' && sameKey(s.key, i.signKey.key));
  if (owns(active)) return 'match';
  if (s.format === 'openpgp' && s.keyEmails?.length) {
    return s.keyEmails.includes(active.email.toLowerCase()) ? 'match' : 'mismatch';
  }
  // the active identity HAS a key it would sign with (dedicated sign key or
  // its auth key) — any other effective signing key is a mismatch, whoever
  // or wherever it came from: their commits would show as Unverified
  if (identitySigningKey(active)) return 'mismatch';
  return identities.some((i) => i.id !== active.id && owns(i)) ? 'mismatch' : 'unknown';
}

/** Where the signing state comes from, e.g. "global" / "this window" / "repo config (colabor)". */
export function signingSource(s: SigningJson): string {
  switch (s.scope) {
    case 'window':
      return 'this window';
    case 'local':
    case 'worktree':
      return 'repo config';
    case null:
      return 'git default';
    default:
      return s.scope; // global / system / command
  }
}

/** One-line summary: "GPG 440D7FEC95663AF8 · global", "SSH id_alice · this window", "off · repo config". */
export function describeSigning(s: SigningJson): string {
  if (!s.enabled) return s.scope ? `off · ${signingSource(s)}` : 'off';
  const key = !s.key ? '' : s.format === 'ssh' ? ` ${basename(s.key)}` : ` ${s.key.slice(-16)}`;
  return `${FORMAT_LABEL[s.format] ?? s.format}${key} · ${signingSource(s)}`;
}

export function signingTooltip(s: SigningJson, match: SigningMatch, committer?: string): string {
  const lines = [`Commit signing: ${s.enabled ? 'on' : 'off'}`];
  if (s.enabled) {
    lines.push(`Format: ${FORMAT_LABEL[s.format] ?? s.format} (gpg.format=${s.format})`);
    lines.push(`Key: ${s.key ?? '(picked by committer email)'}`);
  }
  if (s.scope === 'window') {
    lines.push(
      'Set for this window only; terminals outside VS Code follow the repo / global config.',
    );
  } else if (s.scope) {
    lines.push(`From ${s.scope} config: ${s.origin ?? '(unknown file)'}`);
  } else {
    lines.push('commit.gpgsign is not set in any config (git default: off).');
  }
  if (s.below) lines.push(`Without this window's setting: ${describeSigning(s.below)}${s.below.origin ? ` (${s.below.origin})` : ''}`);
  if (match === 'mismatch') {
    lines.push(
      `⚠ This key does not belong to ${committer ?? 'the active identity'} — hosts like GitHub show such commits as Unverified. Right-click to sign with their key or stop signing.`,
    );
  }
  return lines.join('\n');
}
