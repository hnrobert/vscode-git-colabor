import { describe, it, expect } from 'vitest';
import { classifyRemote } from '../../src/core/git/remote.js';

describe('classifyRemote — what authenticates a push to this remote', () => {
  it('https and http: credentials, on the host', () => {
    expect(classifyRemote('https://github.com/foo/bar.git')).toEqual({ transport: 'https', host: 'github.com' });
    expect(classifyRemote('https://user@GitHub.com/foo/bar.git')).toEqual({ transport: 'https', host: 'github.com' });
    expect(classifyRemote('http://gitlab.example.com:8080/group/repo.git')).toEqual({ transport: 'http', host: 'gitlab.example.com' });
    expect(classifyRemote('https://user:token@github.com/foo')).toEqual({ transport: 'https', host: 'github.com' });
  });

  it('ssh in both spellings: the key does', () => {
    expect(classifyRemote('git@github.com:foo/bar.git')).toEqual({ transport: 'ssh', host: 'github.com' });
    expect(classifyRemote('ssh://git@github.com/foo/bar.git')).toEqual({ transport: 'ssh', host: 'github.com' });
    expect(classifyRemote('ssh://git@gitlab.com:2222/group/repo.git')).toEqual({ transport: 'ssh', host: 'gitlab.com' });
    // no user part
    expect(classifyRemote('github.com:foo/bar.git')).toEqual({ transport: 'ssh', host: 'github.com' });
  });

  it('anything else is neither — local paths, the git protocol, Windows drives', () => {
    expect(classifyRemote('/srv/git/repo.git')).toEqual({ transport: 'other', host: null });
    expect(classifyRemote('C:\\repos\\repo')).toEqual({ transport: 'other', host: null });
    expect(classifyRemote('C:/repos/repo')).toEqual({ transport: 'other', host: null });
    expect(classifyRemote('git://git.example.com/foo.git')).toEqual({ transport: 'git', host: 'git.example.com' });
    expect(classifyRemote('file:///srv/git/repo.git')).toEqual({ transport: 'other', host: null });
  });
});
