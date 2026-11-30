import { describe, it, expect } from 'vitest';
import { parseCommandArgs, parseGlobals } from '../../src/cli/parse-args.js';

describe('parseGlobals', () => {
  it('extracts globals and leaves the rest in order', () => {
    const { flags, rest } = parseGlobals(['--json', 'coauthor', 'use', 'jd']);
    expect(flags.json).toBe(true);
    expect(rest).toEqual(['coauthor', 'use', 'jd']);
  });

  it('-C takes the next token', () => {
    const { flags, rest } = parseGlobals(['-C', '/tmp', 'coauthor', 'ls']);
    expect(flags.cwd).toBe('/tmp');
    expect(rest).toEqual(['coauthor', 'ls']);
  });

  it('-C attached form', () => {
    expect(parseGlobals(['-C/tmp', 'coauthor', 'ls']).flags.cwd).toBe('/tmp');
  });

  it('--log-level=value', () => {
    const { flags, rest } = parseGlobals(['--log-level=debug', 'coauthor', 'ls']);
    expect(flags.logLevel).toBe('debug');
    expect(rest).toEqual(['coauthor', 'ls']);
  });

  it('-- terminator keeps the rest as positional', () => {
    const { rest } = parseGlobals(['coauthor', 'add', '--', '-n', 'Name', 'e@x.com']);
    expect(rest).toEqual(['coauthor', 'add', '-n', 'Name', 'e@x.com']);
  });
});

describe('parseCommandArgs', () => {
  it('positionals only', () => {
    expect(parseCommandArgs(['jd', 'ea']).positionals).toEqual(['jd', 'ea']);
  });

  it('value flags (space and = forms)', () => {
    const p = parseCommandArgs(['--name', 'Alice', '--email=b@x.com'], {
      valueFlags: ['--name', '--email'],
    });
    expect(p.values['--name']).toBe('Alice');
    expect(p.values['--email']).toBe('b@x.com');
    expect(p.positionals).toEqual([]);
  });

  it('bool flags', () => {
    const p = parseCommandArgs(['-i'], { boolFlags: ['-i'] });
    expect(p.bools.has('-i')).toBe(true);
  });

  it('unknown dash tokens are treated as bool', () => {
    const p = parseCommandArgs(['--unknown']);
    expect(p.bools.has('--unknown')).toBe(true);
  });

  it('multi value flags keep every occurrence, in order, in both forms', () => {
    const p = parseCommandArgs(['--reserved-repo-add', '/a', '--reserved-repo-remove=/b', 'ref', '--reserved-repo-add', '/c'], {
      multiFlags: ['--reserved-repo-add', '--reserved-repo-remove'],
    });
    expect(p.multi['--reserved-repo-add']).toEqual(['/a', '/c']);
    expect(p.multi['--reserved-repo-remove']).toEqual(['/b']);
    expect(p.positionals).toEqual(['ref']);
    expect(p.values).toEqual({}); // never mixed into the single-value map
  });

  it('a multi flag given as a plain value flag keeps the LAST value (unchanged behavior)', () => {
    const p = parseCommandArgs(['--name', 'A', '--name', 'B'], { valueFlags: ['--name'] });
    expect(p.values['--name']).toBe('B');
    expect(p.multi).toEqual({});
  });
});
