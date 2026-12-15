import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureAskpassCmd } from '../../src/core/identity/apply.js';
import { dataDir } from '../../src/core/paths.js';

describe('ensureAskpassCmd — the Windows askpass shim for the native tools', () => {
  const prev = { appdata: process.env.APPDATA, xdg: process.env.XDG_CONFIG_HOME };
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ca-appdata-'));
    // the data dir reads APPDATA on Windows and XDG_CONFIG_HOME elsewhere — point both here
    process.env.APPDATA = root;
    process.env.XDG_CONFIG_HOME = root;
  });
  afterEach(() => {
    if (prev.appdata === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = prev.appdata;
    if (prev.xdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prev.xdg;
    rmSync(root, { recursive: true, force: true });
  });

  it('lands in the data dir as a batch file that hands the prompt to Node + the helper', async () => {
    const helper = join(root, 'ext', 'resources', 'askpass.cjs');
    const p = await ensureAskpassCmd(helper);
    expect(p).toBe(join(dataDir(), 'askpass-wrapper.cmd'));
    const content = readFileSync(p, 'utf8');
    expect(content.startsWith('@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"')).toBe(true);
    expect(content.endsWith('" %*\r\n')).toBe(true);
    expect(content).toContain('askpass.cjs');
    expect([...content].every((c) => c.charCodeAt(0) < 128)).toBe(true);
    // this Node, whatever it is called (a Node under the profile goes through
    // %USERPROFILE%; the shim is Windows-only, so paths come out cmd-style)
    const win = (p: string): string => p.replace(/\//g, '\\');
    const underHome = win(process.execPath).toLowerCase().startsWith(`${win(homedir())}\\`.toLowerCase());
    expect(content).toContain(underHome ? '%USERPROFILE%' : `"${win(process.execPath)}"`);
  });

  it('is content-compared: an unchanged shim is not rewritten, a moved helper is', async () => {
    const first = await ensureAskpassCmd(join(root, 'ext', 'askpass.cjs'));
    const old = new Date('2020-01-01T00:00:00Z');
    utimesSync(first, old, old);
    expect(await ensureAskpassCmd(join(root, 'ext', 'askpass.cjs'))).toBe(first);
    expect(statSync(first).mtimeMs).toBe(old.getTime());

    const second = await ensureAskpassCmd(join(root, 'other', 'askpass.cjs'));
    expect(second).toBe(first);
    expect(statSync(first).mtimeMs).not.toBe(old.getTime());
    expect(readFileSync(first, 'utf8')).toMatch(/other[\\/]askpass\.cjs/);
  });
});
