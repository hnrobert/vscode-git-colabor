import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentRelay, perlNextToGit } from '../../src/agent/AgentRelay.js';
import { agentRelayFiles, agentRelayServing } from '../../src/session/shell.js';

const PERL = '/usr/bin/perl';
const RELAY = join(process.cwd(), 'src', 'agent', 'agent-relay.pl');

/** An ssh-agent wire message: 4-byte length, type byte, body. */
const message = (type: number, body: Buffer = Buffer.alloc(0)): Buffer => {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(1 + body.length);
  return Buffer.concat([head, Buffer.from([type]), body]);
};
/** Cuts a byte stream back into those messages. */
class Framer {
  private buf = Buffer.alloc(0);
  push(chunk: Buffer): Buffer | undefined {
    this.buf = Buffer.concat([this.buf, chunk]);
    if (this.buf.length < 4) return undefined;
    const n = this.buf.readUInt32BE(0);
    if (this.buf.length < 4 + n) return undefined;
    const whole = this.buf.subarray(0, 4 + n);
    this.buf = this.buf.subarray(4 + n);
    return whole;
  }
}

// The real relay script under the system perl, with a stand-in for the
// ssh-agent service's pipe. What must hold: a client of the relay socket
// (git's ssh) gets whole messages answered, however it cut up its writes and
// whoever else is connected; and the relay's files tell a live relay apart.
describe.runIf(process.platform !== 'win32' && existsSync(PERL) && existsSync(RELAY))('AgentRelay', () => {
  let dir: string;
  let relay: AgentRelay;
  let agentPipe: string;
  const agentSaw: Buffer[][] = []; // per agent connection: the messages it received, whole
  let agentConnections = 0;
  let agentCloses = 0;
  let agent: Server;

  const newRelay = (): AgentRelay => new AgentRelay({ scriptPath: RELAY, dataDir: dir, agentPipe, perl: PERL });

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'ca-relay-'));
    agentPipe = join(dir, 'agent.pipe');
    // the agent: every message answered with its type + 100 and its body echoed
    agent = createServer((s: Socket) => {
      agentConnections++;
      const seen: Buffer[] = [];
      agentSaw.push(seen);
      const framer = new Framer();
      s.on('data', (b) => {
        for (let m = framer.push(b); m; m = framer.push(Buffer.alloc(0))) {
          seen.push(m);
          s.write(message(m[4] + 100, m.subarray(5)));
        }
      });
      s.on('close', () => agentCloses++);
    });
    await new Promise<void>((r) => agent.listen(agentPipe, r));
    relay = newRelay();
  });
  afterAll(async () => {
    relay.stop();
    await new Promise<void>((r) => agent.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  /** A client of the relay socket (what git's ssh is): sends the writes, collects the first n answers. */
  const ask = (writes: Buffer[], answers: number): Promise<Buffer[]> =>
    new Promise((resolve, reject) => {
      const c = createConnection(agentRelayFiles(dir).socket);
      const framer = new Framer();
      const got: Buffer[] = [];
      const timer = setTimeout(() => {
        c.destroy();
        reject(new Error('no answer through the relay'));
      }, 5000);
      c.on('connect', () => writes.forEach((w) => c.write(w)));
      c.on('data', (b) => {
        for (let m = framer.push(b); m; m = framer.push(Buffer.alloc(0))) {
          got.push(m);
          if (got.length === answers) {
            clearTimeout(timer);
            c.end();
            resolve(got);
          }
        }
      });
      c.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
    });
  const waitFor = async (cond: () => boolean): Promise<void> => {
    for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 20));
    expect(cond()).toBe(true);
  };

  it('starts, and its files say it serves', async () => {
    expect(await relay.start()).toBe(true);
    expect(relay.serving()).toBe(true);
    // the pid file names a live process — the relay's own
    expect(agentRelayServing(dir)).toBe(true);
    expect(existsSync(agentRelayFiles(dir).socket)).toBe(true);
  });

  it('answers a client that cut its messages any way it liked — the agent sees them whole', async () => {
    const m1 = message(11, Buffer.from('list-your-keys'));
    const m2 = message(82, Buffer.from('sign-this'));
    const got = await ask([m1.subarray(0, 2), Buffer.concat([m1.subarray(2), m2.subarray(0, 3)]), m2.subarray(3)], 2);
    expect(got.map((g) => [g[4], g.subarray(5).toString()])).toEqual([
      [111, 'list-your-keys'],
      [182, 'sign-this'],
    ]);
    expect(agentSaw.at(-1)).toEqual([m1, m2]);
  });

  it('serves two clients at once, each with its own agent connection', async () => {
    const before = agentConnections;
    const [a, b] = await Promise.all([ask([message(1, Buffer.from('a'))], 1), ask([message(2, Buffer.from('b'))], 1)]);
    expect([a[0].subarray(5).toString(), b[0].subarray(5).toString()]).toEqual(['a', 'b']);
    expect(agentConnections - before).toBe(2);
  });

  it("a client going away closes that client's agent connection", async () => {
    await new Promise((r) => setTimeout(r, 50)); // let the earlier clients' closes land first
    const before = agentCloses;
    await ask([message(1)], 1); // ask() ends the socket once answered
    await waitFor(() => agentCloses >= before + 1);
  });

  it('the relay script itself stands down when another relay already serves the socket', async () => {
    const second = spawn(PERL, [RELAY, agentRelayFiles(dir).socket], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    second.stderr.on('data', (b) => (stderr += b.toString()));
    const code = await new Promise<number | null>((r) => second.on('exit', r));
    expect([code, stderr.trim()]).toEqual([0, 'RELAY-SHARED']);
    // the first relay still serves — the second never took the socket over
    expect((await ask([message(7)], 1))[0][4]).toBe(107);
  });

  it('start() is a no-op while a relay serves', async () => {
    const pid = readFileSync(agentRelayFiles(dir).pidFile, 'utf8');
    expect(await newRelay().start()).toBe(true);
    expect(readFileSync(agentRelayFiles(dir).pidFile, 'utf8')).toBe(pid);
  });

  it('takes over the socket a killed relay left behind', async () => {
    const files = agentRelayFiles(dir);
    relay.stop();
    await waitFor(() => !existsSync(files.socket));
    writeFileSync(files.socket, ''); // what a killed relay leaves: its socket, a dead pid
    writeFileSync(files.pidFile, '99999\n');
    expect(agentRelayServing(dir)).toBe(false);
    expect(await relay.start()).toBe(true);
    expect(agentRelayServing(dir)).toBe(true);
    expect(Number(readFileSync(files.pidFile, 'utf8').trim())).toBeGreaterThan(0);
    expect((await ask([message(3)], 1))[0][4]).toBe(103);
  });

  it('stop() ends it and removes its files', async () => {
    const files = agentRelayFiles(dir);
    relay.stop();
    await waitFor(() => !relay.serving());
    expect(existsSync(files.socket)).toBe(false);
    expect(existsSync(files.pidFile)).toBe(false);
  });

  it('without perl there is no relay, and start() says so instead of throwing', async () => {
    const bare = new AgentRelay({ scriptPath: RELAY, dataDir: dir, agentPipe, perl: '/nonexistent/perl' });
    expect(await bare.start()).toBe(false);
    expect(bare.serving()).toBe(false);
  });
});

describe('perlNextToGit', () => {
  const tree = ['C:\\Program Files\\Git\\cmd\\git.exe', 'C:\\Program Files\\Git\\usr\\bin\\perl.exe', 'D:\\MinGit\\cmd\\git.exe'];
  const exists = (p: string): boolean => tree.includes(p);

  it("finds Git's perl from git's own path, wherever in the install git sits", () => {
    expect(perlNextToGit('C:\\Program Files\\Git\\cmd\\git.exe', exists)).toBe('C:\\Program Files\\Git\\usr\\bin\\perl.exe');
    expect(perlNextToGit('C:\\Program Files\\Git\\mingw64\\bin\\git.exe', exists)).toBe('C:\\Program Files\\Git\\usr\\bin\\perl.exe');
    expect(perlNextToGit('C:\\Program Files\\Git\\bin\\git.exe', exists)).toBe('C:\\Program Files\\Git\\usr\\bin\\perl.exe');
  });

  it('finds nothing next to a git without perl (MinGit) — and never invents a path', () => {
    expect(perlNextToGit('D:\\MinGit\\cmd\\git.exe', exists)).toBeUndefined();
    expect(perlNextToGit('C:\\nope\\git.exe', () => false)).toBeUndefined();
  });
});
