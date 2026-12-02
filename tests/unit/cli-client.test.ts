import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliClient } from '../../src/cli/CliClient.js';

// Path to the built CLI bundle (the git-colabor submodule, built separately).
const here = fileURLToPath(new URL('.', import.meta.url));
const cliBundle = resolve(here, '../../packages/git-colabor/dist/cli.cjs');
const bundleReady = existsSync(cliBundle);

const fakeLog = { info(_m: string) {}, warn(_m: string) {}, error(_m: string) {} };

let mapDir: string;
let prevMap: string | undefined;

beforeAll(async () => {
  mapDir = await mkdtemp(join(tmpdir(), 'ca-ext-cli-'));
  prevMap = process.env.GIT_COLABOR_MAP;
  process.env.GIT_COLABOR_MAP = join(mapDir, 'identities.json');
  await writeFile(
    join(mapDir, 'identities.json'),
    JSON.stringify({ schemaVersion: 1, identities: { id_0123456789ab: { id: 'id_0123456789ab', name: 'A', email: 'a@x.com', createdAt: '2026-01-01T00:00:00Z' } } }),
  );
});

afterAll(async () => {
  if (prevMap === undefined) delete process.env.GIT_COLABOR_MAP;
  else process.env.GIT_COLABOR_MAP = prevMap;
  await rm(mapDir, { recursive: true, force: true });
});

describe.runIf(bundleReady)('CliClient (spawns the real bundled CLI)', () => {
  const client = new CliClient({ cliPath: cliBundle, log: fakeLog });

  it('runs identity ls and parses the --json envelope', async () => {
    const r = await client.run(['identity', 'ls']);
    expect(r.ok).toBe(true);
    if (r.ok) {
      const data = r.data as { identities: { id: string }[] };
      // the legacy id_-keyed map migrates on read: id aliases `Name <email>`
      expect(data.identities.some((i) => i.id === 'A <a@x.com>')).toBe(true);
    }
  });

  it('forwards env (isolated GIT_COLABOR_MAP)', async () => {
    const r = await client.run(['identity', 'ls']);
    expect(r.ok).toBe(true);
  });

  it('propagates CLI errors as a non-ok envelope', async () => {
    const r = await client.run(['identity', 'use', 'does-not-exist']);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.exitCode).toBe(2);
  });
});

// a CLI stuck on a child process (Windows: ssh-keygen that never exits) used to
// leave NO trace — the "→ exit" line is only written when the process closes
describe('CliClient — a call that does not come back', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ca-ext-slow-'));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('is named in the log once it has run for slowCallMs, then exits normally', async () => {
    // answers after 2 s whatever the arguments are
    const slowCli = join(dir, 'slow-cli.cjs');
    await writeFile(slowCli, `setTimeout(() => process.stdout.write(JSON.stringify({ ok: true, data: {}, warnings: [] })), 2000);`);
    const warns: string[] = [];
    const infos: string[] = [];
    const client = new CliClient({
      cliPath: slowCli,
      slowCallMs: 400,
      log: { info: (m) => infos.push(m), warn: (m) => warns.push(m), error: (m) => infos.push(m) },
    });
    const r = await client.run(['identity', 'set', 'x', '--key', 'k']);
    expect(r.ok).toBe(true);
    expect(warns).toEqual(['cli identity set x --key k still running after 0.4 s']);
    expect(infos).toEqual(['cli identity set x --key k → exit 0']);
  });

  it('a call that finishes in time is never called slow', async () => {
    const quickCli = join(dir, 'quick-cli.cjs');
    await writeFile(quickCli, `process.stdout.write(JSON.stringify({ ok: true, data: {}, warnings: [] }));`);
    const warns: string[] = [];
    const client = new CliClient({ cliPath: quickCli, slowCallMs: 5000, log: { info: () => {}, warn: (m) => warns.push(m), error: () => {} } });
    await client.run(['identity', 'ls']);
    expect(warns).toEqual([]);
  });
});
