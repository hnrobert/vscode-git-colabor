import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { declaredCommands, manifestHash, reloadDecision } from '../../src/devReload.js';

/** what build-scripts/local-dev.sh and remote-dev.sh write into the marker */
const scriptHash = (text: string): string => createHash('sha256').update(JSON.stringify(JSON.parse(text))).digest('hex');

const pkg = readFileSync(new URL('../../package.json', import.meta.url), 'utf8');
const installed = JSON.parse(pkg) as { contributes: { commands: { command: string }[] } };

/** the manifest a window was started from BEFORE the Add/Change split */
const before = {
  ...installed,
  contributes: { ...installed.contributes, commands: installed.contributes.commands.filter((c) => c.command !== 'gitColabor._addIdentityHttpsAuth') },
};
const beforeCommands = new Set(before.contributes.commands.map((c) => c.command));

describe('dev-reload marker — compared with the manifest VS Code registered, not the file on disk', () => {
  it('the extension hashes a manifest exactly like the dev scripts hash the file', () => {
    expect(manifestHash(JSON.parse(pkg))).toBe(scriptHash(pkg));
    // …and that is not the raw-file hash either side used to compare
    expect(manifestHash(JSON.parse(pkg))).not.toBe(createHash('sha256').update(pkg).digest('hex'));
    expect(declaredCommands(pkg)).toEqual(installed.contributes.commands.map((c) => c.command));
  });

  it('same manifest, every declared command registered → extension-host restart', () => {
    const h = scriptHash(pkg);
    const all = new Set(installed.contributes.commands.map((c) => c.command));
    expect(reloadDecision(h, h, declaredCommands(pkg), all)).toBe('restart');
  });

  it('the window that was only restarted after the reinstall: it still runs the old manifest → full reload', () => {
    // the marker is the NEW package.json (the file was replaced before the
    // hash was taken), the window registered the OLD one
    const marker = scriptHash(pkg);
    const running = manifestHash(before);
    expect(marker).not.toBe(running);
    expect(reloadDecision(marker, running, declaredCommands(pkg), beforeCommands)).toBe('reload');
    // the old heuristic (hash of the file on disk, compared with itself) said "code-only"
    expect(createHash('sha256').update(pkg).digest('hex')).toBe(createHash('sha256').update(pkg).digest('hex'));
    // after that reload the window runs the new manifest: the next, code-only deploy is cheap again
    expect(reloadDecision(marker, manifestHash(JSON.parse(pkg)), declaredCommands(pkg), new Set(beforeCommands).add('gitColabor._addIdentityHttpsAuth'))).toBe('restart');
  });

  it('a declared command this window never registered is a reload, whatever the hashes say', () => {
    const h = scriptHash(pkg);
    expect(reloadDecision(h, h, declaredCommands(pkg), beforeCommands)).toBe('reload'); // Add is missing
    expect(reloadDecision(h, h, undefined, beforeCommands)).toBe('reload'); // manifest unreadable
  });

  it('unknown marker or manifest → reload', () => {
    const h = manifestHash({ a: 1 });
    const all = new Set<string>();
    expect(reloadDecision('other', h, [], all)).toBe('reload');
    expect(reloadDecision(undefined, h, [], all)).toBe('reload');
    expect(reloadDecision('', h, [], all)).toBe('reload');
    expect(reloadDecision(h, undefined, [], all)).toBe('reload');
  });

  it('a manifest that cannot be serialized, or read, counts as unknown', () => {
    expect(manifestHash(undefined)).toBeUndefined();
    expect(manifestHash(BigInt(1))).toBeUndefined();
    expect(declaredCommands(undefined)).toBeUndefined();
    expect(declaredCommands('{not json')).toBeUndefined();
    expect(declaredCommands('{}')).toEqual([]);
  });
});
