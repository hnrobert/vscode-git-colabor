import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  pathLike,
  expandTilde,
  isPrivateKeyFile,
  pathCompletions,
  listDirRows,
  type DirCache,
} from '../../src/ssh/keyFileCompletions.js';

let home: string;
let sshDir: string;

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'kp-home-'));
  sshDir = join(home, '.ssh');
  await mkdir(sshDir);
  // one unencrypted + one encrypted ed25519, a public half, and a non-key file
  spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(sshDir, 'id_plain'), '-C', 'plain'], { encoding: 'utf8' });
  spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', 's3cret', '-f', join(sshDir, 'id_enc'), '-C', 'enc'], { encoding: 'utf8' });
  await writeFile(join(sshDir, 'README.txt'), 'not a key\n', 'utf8');
  await writeFile(join(sshDir, '.hidden_key'), '-----BEGIN OPENSSH PRIVATE KEY-----\nplaceholder\n', 'utf8');
  await mkdir(join(home, 'Documents'));
});

afterAll(async () => {
  await rm(home, { recursive: true, force: true });
});

describe('tilde handling', () => {
  it('bare ~ lists the home directory itself, labels complete the typed path', async () => {
    const rows = await pathCompletions('~', home, new Map(), sshDir);
    const labels = rows.map((r) => r.label);
    // hidden dirs are visible — keys usually live in them
    expect(labels.some((n) => n.includes('~/.ssh/'))).toBe(true);
    expect(labels.some((n) => n.includes('~/Documents/'))).toBe(true);
  });

  it('~/ lists the same; ~/Doc completes to ~/Documents/', async () => {
    const cache: DirCache = new Map();
    const slash = await pathCompletions('~/', home, cache, sshDir);
    expect(slash.length).toBeGreaterThan(0);
    const doc = await pathCompletions('~/Doc', home, cache, sshDir);
    expect(doc.some((r) => r.label === '$(folder) ~/Documents/')).toBe(true);
  });

  it('a bare word searches the fallback directory with absolute labels', async () => {
    const rows = await pathCompletions('id_p', home, new Map(), sshDir);
    expect(rows.map((r) => r.label)).toEqual(['$(key) /var-ish/.ssh/id_plain'.replace('/var-ish', home)]);
    // platform fuzzy filter matches the word against the absolute label
    expect(rows[0].label.includes('id_plain')).toBe(true);
  });

  it('~/Documents/ drills into the directory', async () => {
    const rows = await pathCompletions('~/.ssh/', home, new Map(), sshDir);
    const keys = rows.filter((r) => r.keyPath).filter((r) => !r.label.includes('.hidden'));
    // labels complete the typed path — the QuickPick input is FILTER TEXT,
    // so every row must contain it to survive the platform's fuzzy filter;
    // the encryption icon rides along
    expect(keys.map((r) => r.label)).toEqual(['$(lock) ~/.ssh/id_enc', '$(key) ~/.ssh/id_plain']);
    expect(keys.map((r) => (r.description ?? '').replace(/\/$/, ''))).toEqual([sshDir, sshDir]);
    // non-key files and .pub halves never appear
    expect(rows.some((r) => r.label.includes('README'))).toBe(false);
    expect(rows.some((r) => r.label.includes('.pub'))).toBe(false);
    expect(rows.find((r) => r.label.includes('id_enc'))?.detail).toContain('encrypted');
  });
});

describe('listDirRows', () => {
  it('classifies plain vs encrypted keys and omits non-keys', async () => {
    const rows = await listDirRows(sshDir, new Map());
    expect(rows.find((r) => r.label === '$(key) id_plain')?.detail).toContain('OpenSSH');
    expect(rows.find((r) => r.label === '$(lock) id_enc')?.detail).toContain('encrypted');
    expect(rows.find((r) => r.label.includes('id_plain.pub'))).toBeUndefined();
    expect(rows.find((r) => r.label.includes('README'))).toBeUndefined();
  });

  it('hidden key files are listed too (keys live in dotfiles)', async () => {
    const rows = await listDirRows(sshDir, new Map());
    expect(rows.some((r) => r.label.includes('.hidden_key'))).toBe(true);
  });
});

describe('an ssh-keygen that reports the verdict and then does not exit (Windows’ inbox build)', () => {
  // a PATH shim standing in for that build — stricter than the real thing:
  // a plain key answers normally; a wrong passphrase prints the line and then
  // pretends to SUCCEED (exit 0) a moment later, so a probe that waits for
  // the exit and reads only the code gets the wrong answer
  const prevPath = process.env.PATH;
  let shimDir: string;
  beforeAll(() => {
    shimDir = mkdtempSync(join(tmpdir(), 'kp-keygen-'));
    const shim = [
      "#!/usr/bin/env node",
      "const file = process.argv[process.argv.indexOf('-f') + 1];",
      "if (/id_enc/.test(file)) {",
      "  process.stderr.write('Load key \"x\": incorrect passphrase supplied to decrypt private key\\n');",
      "  setTimeout(() => process.exit(0), 1500);",
      "} else {",
      "  process.stdout.write('ssh-ed25519 AAAA shim\\n');",
      "}",
    ].join('\n');
    writeFileSync(join(shimDir, 'ssh-keygen'), `${shim}\n`);
    chmodSync(join(shimDir, 'ssh-keygen'), 0o755);
    process.env.PATH = `${shimDir}${delimiter}${prevPath}`;
  });
  afterAll(() => {
    process.env.PATH = prevPath;
    rmSync(shimDir, { recursive: true, force: true });
  });

  it.runIf(process.platform !== 'win32')('the listing takes the line as the answer — encrypted, whatever the exit says later', async () => {
    const rows = await listDirRows(sshDir, new Map());
    expect(rows.find((r) => r.keyPath?.endsWith('id_enc'))?.label).toBe('$(lock) id_enc');
    expect(rows.find((r) => r.keyPath?.endsWith('id_plain'))?.label).toBe('$(key) id_plain');
  });
});

describe('isPrivateKeyFile', () => {
  it('accepts real keys, rejects anything else', async () => {
    expect(await isPrivateKeyFile(join(sshDir, 'id_plain'))).toBe(true);
    expect(await isPrivateKeyFile(join(sshDir, 'README.txt'))).toBe(false);
    expect(await isPrivateKeyFile(join(sshDir, 'missing'))).toBe(false);
  });
});

describe('expandTilde / pathLike', () => {
  it('expands ~ and ~/ only as a prefix', () => {
    expect(expandTilde('~', home)).toBe(home);
    expect(expandTilde('~/.ssh', home)).toBe(join(home, '.ssh'));
    expect(expandTilde('/x/~/y', home)).toBe('/x/~/y');
  });
  it('recognizes path starts', () => {
    expect(pathLike('~')).toBe(true);
    expect(pathLike('~/.ssh/')).toBe(true);
    expect(pathLike('./rel')).toBe(true);
    expect(pathLike('../up')).toBe(true);
    expect(pathLike('id_ed25519')).toBe(false);
  });
});

describe('Windows paths — backslashes are separators, not part of a "bare word"', () => {
  const win = { win32: true };
  const posix = { win32: false };
  const dir = 'C:\\Users\\Administrator\\ssh';
  /** what listDirRows returns for that directory on a real Windows machine */
  const seeded = (): DirCache => {
    const cache: DirCache = new Map();
    cache.set(`${dir}/`, [
      { label: '$(folder) old/', description: `${dir}/old`, detail: 'directory', dirPath: `${dir}/old` },
      { label: '$(key) id_ed25519', description: `${dir}/`, detail: 'OpenSSH private key', keyPath: `${dir}/id_ed25519` },
      { label: '$(key) id_work', description: `${dir}/`, detail: 'OpenSSH private key', keyPath: `${dir}/id_work` },
    ]);
    return cache;
  };

  it('a backslash directory is listed, in the spelling the user typed', async () => {
    const rows = await pathCompletions(`${dir}\\`, home, seeded(), sshDir, win);
    expect(rows.map((r) => r.label)).toEqual([
      `$(folder) ${dir}\\old\\`,
      `$(key) ${dir}\\id_ed25519`,
      `$(key) ${dir}\\id_work`,
    ]);
  });

  it('narrows by the file name after the last backslash', async () => {
    const rows = await pathCompletions(`${dir}\\id_w`, home, seeded(), sshDir, win);
    expect(rows.map((r) => r.label)).toEqual([`$(key) ${dir}\\id_work`]);
    expect(rows[0].keyPath).toBe(`${dir}/id_work`); // the path itself: either separator opens it
  });

  it('a fully typed path is the one row left — so Enter accepts it instead of an unrelated action', async () => {
    const rows = await pathCompletions(`${dir}\\id_ed25519`, home, seeded(), sshDir, win);
    expect(rows).toHaveLength(1);
    expect(rows[0].keyPath).toBe(`${dir}/id_ed25519`);
  });

  it('drills into a directory with a backslash typed after a forward slash', async () => {
    // mixed separators are what VS Code itself hands back (fsPath keeps the drive letter lowercase)
    const rows = await pathCompletions(`${home}/.ssh\\id_p`, home, new Map(), sshDir, win);
    expect(rows.map((r) => r.label)).toEqual([`$(key) ${home}/.ssh\\id_plain`]);
    expect(rows[0].keyPath).toBe(join(sshDir, 'id_plain'));
  });

  it('~\\ expands the tilde the same way ~/', async () => {
    // only `~` is replaced — the rest keeps the user's spelling
    expect(expandTilde('~\\.ssh', home, win)).toBe(`${home}\\.ssh`);
    // (that pure-backslash form resolves only on a real Windows file system, so the
    // listing below uses the mixed spelling, which both platforms resolve)
    const rows = await pathCompletions('~/.ssh\\', home, new Map(), sshDir, win);
    expect(rows.some((r) => r.keyPath && r.label === '$(key) ~/.ssh\\id_plain')).toBe(true);
    // directories keep the typed separator; files get none
    expect(rows.filter((r) => r.dirPath).every((r) => r.label.endsWith('\\'))).toBe(true);
    expect(rows.filter((r) => r.keyPath).every((r) => !/[\\/]$/.test(r.label))).toBe(true);
    // off Windows the backslash is an ordinary character — unchanged
    expect(expandTilde('~\\.ssh', home, posix)).toBe('~\\.ssh');
  });

  it('off Windows a backslash path is still just a bare word (no behavior change there)', async () => {
    const rows = await pathCompletions(`${dir}\\`, home, seeded(), sshDir, posix);
    expect(rows).toEqual([]);
    expect(pathLike(`${dir}\\id_ed25519`, posix)).toBe(false);
    expect(pathLike(`${dir}\\id_ed25519`, win)).toBe(true);
    expect(pathLike('C:/keys/id_ed25519', win)).toBe(true);
  });
});
