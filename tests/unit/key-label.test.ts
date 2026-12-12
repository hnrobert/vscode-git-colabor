import { describe, it, expect } from 'vitest';
import { keyLabel, keyPathFor } from '../../src/session/keyLabel.js';
import type { StatusJson } from '../../src/types.js';

const FP = 'SHA256:abcdef';
const status = {
  identities: [
    { id: 'A <a@x.com>', name: 'A', email: 'a@x.com', hasKey: true, isDefault: false, sshKeyPath: '/home/me/.ssh/id_work', sshKeyFingerprint: 'SHA256:work' },
    {
      id: 'B <b@x.com>',
      name: 'B',
      email: 'b@x.com',
      hasKey: false,
      isDefault: false,
      signKey: { format: 'ssh', path: '/home/me/.ssh/id_sign', fingerprint: 'SHA256:sign' },
    },
    { id: 'C <c@x.com>', name: 'C', email: 'c@x.com', hasKey: true, isDefault: false, sshKeyFingerprint: FP }, // no path known
  ],
} as unknown as StatusJson;

describe('passphrase prompts name a key by where it lives', () => {
  it('keyLabel: the path, the fingerprint only as the stand-in', () => {
    expect(keyLabel('/home/me/.ssh/id_ed25519', FP)).toBe('/home/me/.ssh/id_ed25519');
    expect(keyLabel(undefined, FP)).toBe(FP);
  });

  it('keyPathFor: an identity’s push key, or its bound SSH sign key', () => {
    expect(keyPathFor(status, 'SHA256:work')).toBe('/home/me/.ssh/id_work');
    expect(keyPathFor(status, 'SHA256:sign')).toBe('/home/me/.ssh/id_sign');
    // known fingerprint but no path, an unknown one, no status at all
    expect(keyPathFor(status, FP)).toBeUndefined();
    expect(keyPathFor(status, 'SHA256:nope')).toBeUndefined();
    expect(keyPathFor(undefined, 'SHA256:work')).toBeUndefined();
  });
});
