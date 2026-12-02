import { describe, it, expect, vi, afterEach, beforeAll, afterAll } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { emit, failFromError, ok } from '../../src/cli/json.js';

afterEach(() => vi.restoreAllMocks());

describe('emit — the process exits only once its output is flushed', () => {
  it('JSON: write() returning is not "flushed" — the exit waits for the write callback', () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    let flushed: (() => void) | undefined;
    const write = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(((_chunk: unknown, cb: () => void) => {
        flushed = cb;
        return true;
      }) as never);
    emit(ok({ big: 'x'.repeat(100_000) }), { json: true });
    expect(write).toHaveBeenCalledTimes(1);
    expect(exit).not.toHaveBeenCalled(); // a process.exit() here would cut the JSON off
    flushed!();
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('a failure exits with its code once flushed; human mode with nothing to print exits at once', () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const failing = failFromError(new Error('boom'));
    vi.spyOn(process.stdout, 'write').mockImplementation(((_c: unknown, cb: () => void) => {
      cb();
      return true;
    }) as never);
    emit(failing, { json: true });
    expect(exit).toHaveBeenCalledWith(failing.ok ? 0 : failing.error.exitCode);

    exit.mockClear();
    emit(ok({}), { json: false, human: () => '' });
    expect(exit).toHaveBeenCalledWith(0);
  });
});

// The real thing, through a pipe, with the built bundle: `identity status`
// for a store of 400 identities is ~130 KB — more than the 64 KiB a pipe
// holds — and the reader (an extension host busy with other work) is slow.
describe.runIf(existsSync(join(process.cwd(), 'dist/cli.cjs')))('the built CLI through a slow pipe', () => {
  const bundle = join(process.cwd(), 'dist/cli.cjs');
  const prev = { map: process.env.GIT_COLABOR_MAP, xdg: process.env.XDG_CONFIG_HOME, appdata: process.env.APPDATA };
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'ca-flush-'));
    const identities = Array.from({ length: 400 }, (_, i) => ({
      name: `Person ${i}`,
      email: `person${i}@example.com`,
      createdAt: '2026-01-01T00:00:00.000Z',
    }));
    writeFileSync(join(dir, 'identities.json'), JSON.stringify({ schemaVersion: 2, identities }));
    process.env.GIT_COLABOR_MAP = join(dir, 'identities.json');
    process.env.XDG_CONFIG_HOME = join(dir, 'cfg');
    process.env.APPDATA = join(dir, 'appdata');
  });
  afterAll(() => {
    if (prev.map === undefined) delete process.env.GIT_COLABOR_MAP;
    else process.env.GIT_COLABOR_MAP = prev.map;
    if (prev.xdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prev.xdg;
    if (prev.appdata === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = prev.appdata;
    rmSync(dir, { recursive: true, force: true });
  });

  it('delivers the whole JSON even when the reader drains the pipe 300 ms late', async () => {
    // HOME pointed at the temp dir: the user's real global git config would
    // enroll its own identity into the store under test
    const child = spawn(process.execPath, [bundle, 'identity', 'status', '--json'], {
      cwd: dir,
      env: { ...process.env, HOME: dir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.pause(); // the pipe fills up while nobody reads …
    setTimeout(() => child.stdout.resume(), 300);
    child.stdout.on('data', (d) => (out += d));
    const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
    expect(code).toBe(0);
    expect(out.length).toBeGreaterThan(65_536); // it really did not fit the pipe
    const parsed = JSON.parse(out) as { ok: boolean; data: { identities: unknown[] } };
    expect(parsed.ok).toBe(true);
    expect(parsed.data.identities).toHaveLength(400);
  }, 10_000);
});
