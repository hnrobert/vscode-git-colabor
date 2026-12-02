import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppError } from '../../src/core/errors.js';
import { insideWorkTree, sameRepo } from '../../src/core/git/rev.js';

const started = async (): Promise<unknown> => insideWorkTree(process.cwd()).catch((e: unknown) => e);

describe('sameRepo — the repo key behind a project-scope folder binding', () => {
  it('separator style and a trailing slash never matter; case only does not on Windows', () => {
    expect(sameRepo('C:\\Users\\me\\repo', 'C:/Users/me/repo/', 'win32')).toBe(true);
    expect(sameRepo('C:\\Users\\Me\\Repo', 'c:/users/me/repo', 'win32')).toBe(true);
    expect(sameRepo('/Users/me/Repo', '/Users/me/repo', 'darwin')).toBe(false); // POSIX paths keep their case
    expect(sameRepo('/a/b/', '/a/b', 'linux')).toBe(true);
    expect(sameRepo('/a/b', '/a/b/c', 'linux')).toBe(false);
    // outside a repo there is nothing to match
    expect(sameRepo(undefined, '/a')).toBe(false);
    expect(sameRepo('/a', null)).toBe(false);
  });
});

describe('git executable lookup', () => {
  const prev = process.env.GIT_COLABOR_GIT;
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ca-no-git-'));
  });
  afterEach(() => {
    if (prev === undefined) delete process.env.GIT_COLABOR_GIT;
    else process.env.GIT_COLABOR_GIT = prev;
    rmSync(dir, { recursive: true, force: true });
  });

  it('a git that does not exist is GIT_NOT_FOUND, with the way out', async () => {
    process.env.GIT_COLABOR_GIT = join(dir, 'nope', 'git');
    const err = (await started()) as AppError;
    expect(err).toBeInstanceOf(AppError);
    expect(err.code).toBe('GIT_NOT_FOUND');
    expect(err.exitCode).toBe(1); // RUNTIME — the documented exit codes do not change
    expect(err.message).toContain(`cannot start git ("${process.env.GIT_COLABOR_GIT}")`);
    expect(err.hints?.some((h) => h.includes('git.path'))).toBe(true);
    expect(err.hints?.some((h) => h.includes('GIT_COLABOR_GIT'))).toBe(true);
  });

  // how a broken `git.path` actually looks: a folder, or a file git cannot execute
  it.runIf(process.platform !== 'win32')('a directory or a non-executable file counts as not found too', async () => {
    process.env.GIT_COLABOR_GIT = dir;
    expect(((await started()) as AppError).code).toBe('GIT_NOT_FOUND');

    const plain = join(dir, 'plain');
    writeFileSync(plain, 'not a program');
    chmodSync(plain, 0o644);
    process.env.GIT_COLABOR_GIT = plain;
    expect(((await started()) as AppError).code).toBe('GIT_NOT_FOUND');
  });

  it('without an override it runs the git on PATH', async () => {
    delete process.env.GIT_COLABOR_GIT;
    expect(await insideWorkTree(process.cwd())).toBe(true); // the CLI's own repository
  });
});
