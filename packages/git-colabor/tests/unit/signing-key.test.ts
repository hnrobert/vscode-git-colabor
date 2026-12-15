import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const agent = vi.hoisted(() => ({ holds: true }));
vi.mock('../../src/core/identity/agent.js', () => ({ keyInAgent: vi.fn(async () => agent.holds) }));
const git = vi.hoisted(() => ({ reachesAgent: true }));
vi.mock('../../src/core/git/shell.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/core/git/shell.js')>()),
  agentUnlocksForGit: (inAgent: boolean | undefined): boolean => inAgent === true && git.reachesAgent,
}));

import { signingKeyPath } from '../../src/core/identity/sign.js';

describe('signingKeyPath — which half of an SSH key signs with', () => {
  let dir: string;
  const key = (): string => join(dir, 'id_work');

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ca-signkey-'));
    writeFileSync(key(), 'private');
    writeFileSync(`${key()}.pub`, 'public');
    agent.holds = true;
    git.reachesAgent = true;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('an agent-held key signs through its public half — no passphrase involved', async () => {
    expect(await signingKeyPath(key(), 'SHA256:abc')).toBe(`${key()}.pub`);
  });

  it('without a .pub sibling, or outside the agent, the private file signs', async () => {
    rmSync(`${key()}.pub`);
    expect(await signingKeyPath(key(), 'SHA256:abc')).toBe(key());
    writeFileSync(`${key()}.pub`, 'public');
    agent.holds = false;
    expect(await signingKeyPath(key(), 'SHA256:abc')).toBe(key());
    expect(existsSync(`${key()}.pub`)).toBe(true);
  });

  it("on Windows git's ssh-keygen cannot reach the agent: the private file is all that can sign", async () => {
    git.reachesAgent = false;
    expect(await signingKeyPath(key(), 'SHA256:abc')).toBe(key());
  });
});
