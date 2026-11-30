import { readFile, readdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

/**
 * Pure filesystem side of the key picker (no vscode imports — unit-testable):
 * tilde/path normalization, per-directory classification (which files are
 * private keys, which are encrypted), and prefix-filtered completions.
 * Completion rows list DIRECTORIES and PRIVATE KEYS only — other files are
 * not pickable and therefore not shown.
 */

export type CompletionRow = {
  label: string;
  description: string;
  detail: string;
  /** directory to drill into */
  dirPath?: string;
  /** a private-key file to pick */
  keyPath?: string;
};

/** Normalize IME input: slashes become their ASCII forms. */
export function normalizeTypedPath(v: string): string {
  return v.replace(/／/g, '/');
}

/**
 * How a typed path is spelled. `/` separates everywhere; on Windows users
 * also type — and every native dialog hands back — BACKSLASH paths, which
 * must read as the same separators. Treated as ordinary characters they
 * turn a typed path into a "plain word": the listing shows no match, and
 * the path the user typed is never accepted.
 */
export type PathStyle = { win32: boolean };
export const nativeStyle: PathStyle = { win32: process.platform === 'win32' };

export const isSeparator = (ch: string | undefined, style: PathStyle): boolean =>
  ch === '/' || (style.win32 && ch === '\\');

/** index of the last path separator in `value`, or -1 when there is none */
export function lastSeparator(value: string, style: PathStyle): number {
  return Math.max(value.lastIndexOf('/'), style.win32 ? value.lastIndexOf('\\') : -1);
}

/** the entry name: everything after the last separator */
export function entryName(path: string, style: PathStyle): string {
  return path.slice(lastSeparator(path, style) + 1);
}

export function pathLike(v: string, style: PathStyle = nativeStyle): boolean {
  const t = normalizeTypedPath(v);
  if (t.startsWith('~')) return true;
  if (isSeparator(t.charAt(0), style)) return true;
  if (style.win32 && /^[a-zA-Z]:/.test(t)) return true; // C:\keys, C:/keys
  return /^\.\.?(\/|\\)/.test(t);
}

export function expandTilde(v: string, home: string, style: PathStyle = nativeStyle): string {
  return normalizeTypedPath(v).replace(style.win32 ? /^~(?=[/\\]|$)/ : /^~(?=\/|$)/, home);
}

/** every private-key format carries a BEGIN … PRIVATE KEY armor header */
export async function isPrivateKeyFile(path: string): Promise<boolean> {
  try {
    const head = (await readFile(path, 'utf8')).slice(0, 256);
    return /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(head);
  } catch {
    return false;
  }
}

const KINDS: Record<string, string> = {
  OPENSSH: 'OpenSSH',
  RSA: 'RSA',
  EC: 'EC',
  DSA: 'DSA',
  ENCRYPTED: 'PKCS#8',
  '': 'PrivateKey',
};

type FileClass = { kind: string; encrypted: boolean | null };

/** OpenSSH-format keys carry no PEM encryption marker — probe with ssh-keygen. */
async function probeEncrypted(path: string): Promise<boolean | null> {
  try {
    await exec('ssh-keygen', ['-y', '-P', '', '-f', path], { timeout: 2000 });
    return false; // empty passphrase accepted → unencrypted
  } catch (e) {
    const err = e as { message?: string; stderr?: string };
    const msg = `${err.message ?? ''} ${err.stderr ?? ''}`;
    return /passphrase|incorrect|failed to load|error in libcrypto/i.test(msg) ? true : null;
  }
}

async function classifyFile(path: string): Promise<FileClass | undefined> {
  let head: string;
  try {
    head = (await readFile(path, 'utf8')).slice(0, 512);
  } catch {
    return undefined;
  }
  const m = head.match(/-----BEGIN ([A-Z ]*?) ?PRIVATE KEY-----/);
  if (!m) return undefined; // not a key
  const kind = KINDS[m[1] ?? ''] ?? m[1] ?? 'PrivateKey';
  if (head.includes('ENCRYPTED')) return { kind, encrypted: true }; // PEM Proc-Type
  if (kind === 'OpenSSH') return { kind, encrypted: await probeEncrypted(path) };
  return { kind, encrypted: false };
}

/** One classified listing per directory per picker invocation (cached). */
export type DirCache = Map<string, CompletionRow[]>;

/**
 * Directories first, then private keys (encrypted marked); non-key files are
 * omitted. Hidden entries (`.ssh`, `.hidden_key`…) are ALWAYS included — the
 * user's keys usually live in them.
 */
export async function listDirRows(dir: string, cache: DirCache): Promise<CompletionRow[]> {
  const cached = cache.get(dir);
  if (cached) return cached;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const dirs: CompletionRow[] = [];
  const keys: CompletionRow[] = [];
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const full = dir.endsWith('/') ? dir + e.name : `${dir}/${e.name}`;
    if (e.isDirectory()) {
      dirs.push({ label: `$(folder) ${e.name}/`, description: full, detail: 'directory', dirPath: full });
    } else if (e.isFile()) {
      const cls = await classifyFile(full);
      if (!cls) continue; // not a private key — not pickable, not shown
      const enc = cls.encrypted === true;
      keys.push({
        label: `${enc ? '$(lock)' : '$(key)'} ${e.name}`,
        description: dir,
        detail: `${cls.kind} private key${enc ? ' · encrypted' : ''}`,
        keyPath: full,
      });
    }
  }
  const rows = [...dirs, ...keys];
  cache.set(dir, rows);
  return rows;
}

/**
 * Completions for a typed path. A trailing `/` lists that directory;
 * otherwise the last segment prefix-filters the parent's listing. A value
 * with NO slash at all is a plain word — the fallback directory (the
 * picker's default ~/.ssh) is listed instead, labels absolute, letting the
 * platform's own fuzzy filter narrow it.
 *
 * IMPORTANT: the QuickPick input is FILTER TEXT — VS Code fuzzily filters
 * whatever items we set against it. Completion rows therefore carry the
 * TYPED path in their label (e.g. "/Users/x/.ssh/id_p" completes to
 * "$(key) /Users/x/.ssh/id_plain"), so the platform filter always passes;
 * description holds the absolute path.
 */
export async function pathCompletions(
  value: string,
  home: string,
  cache: DirCache,
  fallbackDir: string,
  style: PathStyle = nativeStyle,
): Promise<CompletionRow[]> {
  const lastSep = lastSeparator(value, style);
  const slashless = lastSep < 0 && !value.startsWith('~');
  const expanded = expandTilde(value, home, style);
  const endsInDir = isSeparator(value.charAt(value.length - 1), style) || value === '~';
  const idx = lastSeparator(expanded, style);
  const dirPart = slashless ? fallbackDir : endsInDir ? expanded : idx >= 0 ? expanded.slice(0, idx) || '/' : '.';
  const prefix = slashless ? value.toLowerCase() : endsInDir ? '' : expanded.slice(idx + 1).toLowerCase();
  // the listing is rooted with `/` — valid on every platform, whatever the
  // user typed (`C:\keys\` → `C:/keys/`; the bare drive root stays a root)
  const rooted = `${dirPart.replace(style.win32 ? /[\\/]+$/ : /\/+$/, '')}/`;
  const rows = await listDirRows(rooted, cache);
  // how the completed path looks in the user's own spelling: the typed value
  // plus the rest of the entry's name ("/Users/x/.ssh/id_p" + "lain"), and a
  // directory completed with the separator the user is typing
  const dirSep = lastSep >= 0 ? value.charAt(lastSep) : '/';
  const labelOf = (name: string, isDir: boolean): string => {
    const head = slashless
      ? `${fallbackDir}/`
      : value === '~'
        ? '~/'
        : endsInDir
          ? value
          : value.slice(0, value.length - (prefix || '').length);
    return `${head}${name}${isDir ? dirSep : ''}`;
  };
  return rows
    .filter((r) => {
      if (!prefix) return true;
      return entryName(r.dirPath ?? r.keyPath ?? '', style).toLowerCase().startsWith(prefix);
    })
    .map((r) => {
      const isDir = !!r.dirPath;
      const name = entryName(r.dirPath ?? r.keyPath ?? '', style);
      return { ...r, label: `${isDir ? '$(folder)' : r.label.startsWith('$(lock)') ? '$(lock)' : '$(key)'} ${labelOf(name, isDir)}` };
    });
}
