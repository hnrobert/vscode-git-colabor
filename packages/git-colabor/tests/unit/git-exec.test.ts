import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppError } from '../../src/core/errors.js';
import { insideWorkTree } from '../../src/core/git/rev.js';

const started = async (): Promise<unknown> => insideWorkTree(process.cwd()).catch((e: unknown) => e);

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
