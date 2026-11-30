import { spawn } from 'node:child_process';
import { AppError, EXIT_CODES } from '../errors.js';

export type GitResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
};

export type GitOptions = {
  cwd?: string;
  env?: Record<string, string>;
};

export class GitError extends Error {
  readonly cmd: string;
  readonly exitCode: number;
  readonly stderr: string;
  constructor(cmd: string, exitCode: number, stderr: string) {
    super(`git ${cmd} failed (exit ${exitCode})${stderr ? ': ' + stderr.trim() : ''}`);
    this.name = 'GitError';
    this.cmd = cmd;
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

/**
 * The git executable to run: `GIT_COLABOR_GIT` when set (the VS Code
 * extension points it at the git vscode.git runs), else `git` from PATH.
 */
function gitCommand(): string {
  return process.env.GIT_COLABOR_GIT?.trim() || 'git';
}

/** spawn failures meaning "this is not an executable we can run" (missing, a directory, not executable) */
const CANNOT_START = new Set(['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR']);

/**
 * A git that cannot even be started is a setup problem, not a crash: say
 * which binary was tried and how to point us at the right one. The
 * `GIT_NOT_FOUND` code is what the extension keys its "Git not found"
 * guidance on.
 */
function gitNotFound(cmd: string, e: NodeJS.ErrnoException): AppError {
  return new AppError({
    code: 'GIT_NOT_FOUND',
    message: `cannot start git ("${cmd}"): ${e.message}`,
    exitCode: EXIT_CODES.RUNTIME,
    hints: [
      'install Git, or put its directory on PATH',
      'VS Code extension: set the `git.path` setting to the git executable',
      'standalone CLI: set GIT_COLABOR_GIT to the git executable',
    ],
  });
}

function run(args: string[], opts: GitOptions): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const cmd = gitCommand();
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ? { ...process.env, ...opts.env } : process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
    });
    child.on('error', (e: NodeJS.ErrnoException) =>
      reject(e.code !== undefined && CANNOT_START.has(e.code) ? gitNotFound(cmd, e) : e),
    );
    child.on('close', (code) => {
      resolve({ stdout, stderr, exitCode: code ?? 0 });
    });
  });
}

/**
 * Run git, returning the full result regardless of exit code.
 * Use for reads where a non-zero exit means "not found" (e.g. `git config --get`).
 */
export async function gitRaw(args: string[], opts: GitOptions = {}): Promise<GitResult> {
  return run(args, opts);
}

/**
 * Run git, throwing {@link GitError} on non-zero exit. Use for mutations where
 * failure is a real error. Arg-array invocation — never a shell, never interpolation.
 */
export async function git(args: string[], opts: GitOptions = {}): Promise<GitResult> {
  const result = await run(args, opts);
  if (result.exitCode !== 0) throw new GitError(args.join(' '), result.exitCode, result.stderr);
  return result;
}

export type RunBinOptions = GitOptions & {
  input?: string;
  /**
   * Give up after this long: the child is killed and the call FAILS (exit 1)
   * with whatever it printed so far. A stuck probe must never hang a command.
   */
  timeoutMs?: number;
  /**
   * Fail (exit 1) the moment stderr matches — the child is killed. For tools
   * that report the outcome and then do not exit (Windows' inbox ssh-keygen
   * after a wrong-passphrase error). No `g` flag: it is tested against the
   * accumulated stderr on every chunk.
   */
  failOnStderr?: RegExp;
};

/**
 * Run an arbitrary binary (e.g. `ssh-keygen`, `ssh-add`) with an arg array. Never throws —
 * returns the full result so callers can branch on exit code.
 */
export async function runBin(cmd: string, args: string[], opts: RunBinOptions = {}): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ? { ...process.env, ...opts.env } : process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const fail = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode: 1 });
    };
    if (opts.timeoutMs !== undefined) {
      timer = setTimeout(() => {
        child.kill('SIGKILL');
        fail();
      }, opts.timeoutMs);
    }
    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
      if (opts.failOnStderr?.test(stderr)) {
        child.kill('SIGKILL');
        fail();
      }
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode: code ?? 0 });
    });
    if (opts.input !== undefined) child.stdin.end(opts.input, 'utf8');
    else child.stdin.end();
  });
}
