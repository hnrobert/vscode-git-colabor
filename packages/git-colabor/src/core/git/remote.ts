import { gitRaw } from './exec.js';

export type Transport = 'ssh' | 'https' | 'http' | 'git' | 'other';

export type RemoteInfo = {
  /** the remote the repo pushes to by convention: `origin`, else the first one listed */
  name: string;
  /** its push URL (the fetch URL when no push URL is set) */
  url: string;
  transport: Transport;
  /** lower-cased host name without a port; null when the URL has none (a local path) */
  host: string | null;
};

/**
 * How a remote URL reaches the server, and on which host. The two shapes
 * that matter to an identity are ssh (`ssh://git@h/p`, `git@h:p`) — the
 * push key authenticates — and http(s) (`https://h/p`) — a username and
 * password/token do.
 */
export function classifyRemote(url: string): { transport: Transport; host: string | null } {
  const u = url.trim();
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(u)?.[1]?.toLowerCase();
  if (scheme) {
    let host: string | null = null;
    try {
      host = new URL(u).host.replace(/:\d+$/, '') || null;
    } catch {
      // syntactically a URL, semantically not — no host to report
    }
    const transport: Transport =
      scheme === 'ssh' ? 'ssh' : scheme === 'https' ? 'https' : scheme === 'http' ? 'http' : scheme === 'git' ? 'git' : 'other';
    return { transport, host: host?.toLowerCase() ?? null };
  }
  // scp-like `[user@]host:path` runs over ssh — but `C:\path` is a local drive
  const scp = /^([^/:@]+@)?([^/:@]+):(.+)$/.exec(u);
  if (scp && !/^[a-z]:[\\/]/i.test(u)) return { transport: 'ssh', host: scp[2].toLowerCase() || null };
  return { transport: 'other', host: null };
}

const REMOTE_URL_RE = /^remote\.(.+)\.(url|pushurl) (.*)$/;

/**
 * The remote a plain `git push` would talk to, by convention: `origin` when
 * it exists, else the first remote git lists. A push URL wins over the
 * fetch URL of that remote. null without any remote.
 */
export async function remoteOf(cwd?: string): Promise<RemoteInfo | null> {
  const r = await gitRaw(['config', '--get-regexp', '^remote\\..*\\.(url|pushurl)$'], { cwd });
  if (r.exitCode !== 0) return null;
  const entries = r.stdout
    .split('\n')
    .map((line) => REMOTE_URL_RE.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ name: m[1], kind: m[2], url: m[3] }));
  const names = [...new Set(entries.map((e) => e.name))];
  const name = names.includes('origin') ? 'origin' : names[0];
  const mine = entries.filter((e) => e.name === name);
  const chosen = mine.find((e) => e.kind === 'pushurl') ?? mine.find((e) => e.kind === 'url');
  if (!chosen) return null;
  return { name, url: chosen.url, ...classifyRemote(chosen.url) };
}
