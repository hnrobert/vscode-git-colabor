import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { runBin } from '../../src/core/git/exec.js';
import { isEncrypted } from '../../src/core/identity/keys.js';

const node = process.execPath;
/** what Windows' inbox ssh-keygen does on a wrong passphrase: reports, then never exits */
const reportAndHang = `process.stderr.write('Load key "x": incorrect passphrase supplied to decrypt private key\\n'); setInterval(() => {}, 1000);`;
const hang = `setInterval(() => {}, 1000);`;
/** "fast" = well under any timeout in play, whatever the CI machine is doing */
const FAST_MS = 3000;

const timed = async (p: Promise<unknown>): Promise<{ ms: number; value: unknown }> => {
  const t0 = Date.now();
  const value = await p;
  return { ms: Date.now() - t0, value };
};

describe('runBin — a probe that never exits must not hang the command', () => {
  it('a plain run passes the exit code and the output through', async () => {
    const r = await runBin(node, ['-e', "process.stdout.write('ok'); process.exit(3)"]);
    expect(r).toMatchObject({ stdout: 'ok', exitCode: 3 });
  });

  it('failOnStderr: exit 1 with the stderr kept, the moment the line lands — no wait for the exit', async () => {
    const { ms, value } = await timed(runBin(node, ['-e', reportAndHang], { failOnStderr: /incorrect passphrase/ }));
    expect(ms).toBeLessThan(FAST_MS);
    expect(value).toMatchObject({ exitCode: 1 });
    expect((value as { stderr: string }).stderr).toContain('incorrect passphrase');
  });

  it('without failOnStderr the same child is still bounded by timeoutMs (exit 1)', async () => {
    const { ms, value } = await timed(runBin(node, ['-e', reportAndHang], { timeoutMs: 400 }));
    expect(ms).toBeGreaterThanOrEqual(350);
    expect(ms).toBeLessThan(FAST_MS);
    expect(value).toMatchObject({ exitCode: 1 });
  });

  it('a child that says nothing and never exits is cut at timeoutMs too', async () => {
    const { ms, value } = await timed(runBin(node, ['-e', hang], { timeoutMs: 300 }));
    expect(ms).toBeLessThan(FAST_MS);
    expect(value).toMatchObject({ stdout: '', stderr: '', exitCode: 1 });
  });

  it.runIf(process.platform !== 'win32')('a settled child is really killed, not left behind', async () => {
    const { value } = await timed(runBin(node, ['-e', `process.stdout.write(String(process.pid)); ${hang}`], { timeoutMs: 300 }));
    const pid = Number((value as { stdout: string }).stdout);
    expect(pid).toBeGreaterThan(0);
    // process.kill(pid, 0) throws once nothing with that pid exists (the reaping may trail the kill a moment)
    for (let i = 0; i < 20; i++) {
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
      if (!alive) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect.fail(`pid ${pid} survived`);
  });
});

describe('isEncrypted against an ssh-keygen that reports and then does not exit', () => {
  const prevPath = process.env.PATH;
  let dir: string;

  beforeAll(() => {
    // a PATH shim standing in for Windows' inbox ssh-keygen — and stricter
    // than the real thing: after the wrong-passphrase line it pretends to
    // SUCCEED (exit 0) a moment later, so a probe that waits for the exit
    // and reads only the code gets the wrong answer
    dir = mkdtempSync(join(tmpdir(), 'ca-keygen-'));
    const shim = [
      "#!/usr/bin/env node",
      "process.stderr.write('Load key \"x\": incorrect passphrase supplied to decrypt private key\\n');",
      "setTimeout(() => process.exit(0), 1500);",
    ].join('\n');
    writeFileSync(join(dir, 'ssh-keygen'), `${shim}\n`);
    chmodSync(join(dir, 'ssh-keygen'), 0o755);
    process.env.PATH = `${dir}${delimiter}${prevPath}`;
  });
  afterAll(() => {
    process.env.PATH = prevPath;
    rmSync(dir, { recursive: true, force: true });
  });

  it('is answered "encrypted" from the stderr line, whatever the exit says later', async () => {
    const { value } = await timed(isEncrypted(join(dir, 'id_ed25519')));
    expect(value).toBe(true);
  });
});
