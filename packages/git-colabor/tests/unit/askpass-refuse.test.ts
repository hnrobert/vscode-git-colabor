import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';

type Answer = { code: number; stdout: string; stderr: string };

// The real thing, run the way ssh runs it (the built bundle): ssh asks more
// than passphrases, and anything else gets no answer — never "yes" — plus a
// message that names what ssh asked.
describe.runIf(existsSync(join(process.cwd(), 'dist/askpass.cjs')))('the built askpass helper — what ssh may ask for', () => {
  const bundle = join(process.cwd(), 'dist/askpass.cjs');
  const BRIDGE_ENV = ['GIT_COLABOR_ASKPASS_SOCK', 'GIT_COLABOR_ASKPASS_TOKEN', 'GIT_COLABOR_FINGERPRINT', 'GIT_COLABOR_SIGNING_KEY'];
  const prev = { xdg: process.env.XDG_CONFIG_HOME, appdata: process.env.APPDATA, bridge: BRIDGE_ENV.map((k) => process.env[k]) };
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'ca-askpass-'));
    // a data dir of our own: no session descriptor in it, and the helper's
    // own debug log lands here too, not in the real one
    process.env.XDG_CONFIG_HOME = join(dir, 'cfg');
    process.env.APPDATA = join(dir, 'appdata');
    for (const k of BRIDGE_ENV) delete process.env[k];
  });
  afterAll(() => {
    if (prev.xdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prev.xdg;
    if (prev.appdata === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = prev.appdata;
    BRIDGE_ENV.forEach((k, i) => {
      if (prev.bridge[i] === undefined) delete process.env[k];
      else process.env[k] = prev.bridge[i];
    });
    rmSync(dir, { recursive: true, force: true });
  });

  const ask = (prompt: string): Promise<Answer> =>
    new Promise((resolve) => {
      execFile(process.execPath, [bundle, prompt], { env: process.env, timeout: 10_000 }, (err, stdout, stderr) => {
        const code = err ? ((err as { code?: number | string }).code ?? -1) as number : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      });
    });

  it('a first-contact host-key question is refused, not answered', async () => {
    const r = await ask(
      "The authenticity of host 'github.com (140.82.121.4)' can't be established.\n" +
        'ED25519 key fingerprint is SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU.\n' +
        'Are you sure you want to continue connecting (yes/no/[fingerprint])? ',
    );
    expect(r.code).toBe(1);
    expect(r.stdout).toBe(''); // never "yes"
    // the whole question, on one line: which host, which key, what is asked
    expect(r.stderr).toContain(
      "git-colabor askpass: cannot answer this ssh prompt — The authenticity of host 'github.com (140.82.121.4)' can't be established. " +
        'ED25519 key fingerprint is SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU. Are you sure you want to continue connecting (yes/no/[fingerprint])?',
    );
    expect(r.stderr.trim().split('\n')).toHaveLength(1); // one line, nothing else
  });

  it('a passphrase prompt is not refused — it goes on to look for the passphrase', async () => {
    const r = await ask("Enter passphrase for key '/nonexistent/id_work': ");
    expect(r.code).toBe(1); // nothing can answer here: no session is running
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('git-colabor askpass: no Git Colabor session running');
    expect(r.stderr).not.toContain('cannot answer this ssh prompt');
  }, 15_000);
});
