import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer, type Server, type Socket } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';

type Answer = { code: number; stdout: string; stderr: string };

// The real helper (built bundle) against a stand-in for the extension's
// askpass server. A request that IS answered must produce the passphrase and
// nothing else: a version that waited for its stdout to flush kept running
// into the failure branch, printed "no passphrase for this key" on stderr,
// and the passphrase verify — watching ssh-keygen's stderr for that word —
// killed ssh-keygen before it could read the answer. Every passphrase then
// verified as wrong, on every platform.
describe.runIf(existsSync(join(process.cwd(), 'dist/askpass.cjs')))('the built askpass helper — an answered request', () => {
  const bundle = join(process.cwd(), 'dist/askpass.cjs');
  const token = randomBytes(16).toString('hex');
  const FP = 'SHA256:H2rk0S7CM8WxZLL5k4HnPcOVoyzVTqX0bN2PigVvgZA';
  const endpoint =
    process.platform === 'win32'
      ? String.raw`\\.\pipe\git-colabor-askpass-test-${token.slice(0, 8)}`
      : join(tmpdir(), `git-colabor-askpass-test-${token.slice(0, 8)}.sock`);
  const seen: Array<{ token?: string; fingerprint?: string }> = [];
  const prev = { xdg: process.env.XDG_CONFIG_HOME, appdata: process.env.APPDATA };
  let server: Server;
  let dir: string;
  let debugLog: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'ca-askpass-answer-'));
    process.env.XDG_CONFIG_HOME = join(dir, 'cfg');
    process.env.APPDATA = join(dir, 'appdata');
    // the data dir exists, as it does beside a running session — the helper's failure trace is appended there
    mkdirSync(join(dir, process.platform === 'win32' ? 'appdata' : 'cfg', 'git-colabor'), { recursive: true });
    debugLog = join(dir, process.platform === 'win32' ? 'appdata' : 'cfg', 'git-colabor', 'askpass-debug.log');
    // the server's protocol: the passphrase bytes for a known fingerprint, or a silent close
    server = createServer((socket: Socket) => {
      socket.on('data', (d) => {
        const req = JSON.parse(String(d)) as { token?: string; fingerprint?: string };
        seen.push(req);
        socket.end(req.token === token && req.fingerprint === FP ? 's3cret' : '');
      });
    });
    await new Promise<void>((resolve) => server.listen(endpoint, resolve));
  });
  afterAll(async () => {
    if (prev.xdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prev.xdg;
    if (prev.appdata === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = prev.appdata;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  const ask = (fingerprint: string): Promise<Answer> =>
    new Promise((resolve) => {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        GIT_COLABOR_ASKPASS_SOCK: endpoint,
        GIT_COLABOR_ASKPASS_TOKEN: token,
        GIT_COLABOR_FINGERPRINT: fingerprint,
      };
      delete env.GIT_COLABOR_SIGNING_KEY;
      execFile(process.execPath, [bundle, 'Enter passphrase: '], { env, timeout: 10_000 }, (err, stdout, stderr) => {
        resolve({ code: err ? Number((err as { code?: number | string }).code ?? -1) : 0, stdout: String(stdout), stderr: String(stderr) });
      });
    });

  it('prints the passphrase, exits 0, and says nothing else', async () => {
    const r = await ask(FP);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('s3cret');
    expect(r.stderr).toBe(''); // never the failure line beside a real answer
    expect(seen).toEqual([{ token, fingerprint: FP }]); // asked exactly the bridge it was given, once
    expect(existsSync(debugLog)).toBe(false); // a success leaves no failure trace
  });

  it('a request the bridge cannot answer ends in the failure line and the trace', async () => {
    const r = await ask('SHA256:other');
    expect(r.code).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('git-colabor askpass: no Git Colabor session running'); // no other bridge in this data dir
    expect(readFileSync(debugLog, 'utf8')).toContain('fp=SHA256:other');
  }, 15_000);
});
