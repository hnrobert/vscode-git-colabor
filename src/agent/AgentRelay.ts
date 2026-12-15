import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { createConnection, type Socket } from 'node:net';
import { win32 as winPath } from 'node:path';
import { agentRelayFiles, agentRelayServing, toMsysPath } from '../session/shell.js';
import type { CliLogger } from '../cli/CliClient.js';

/**
 * The Windows end of "the key is in ssh-agent": let git use it.
 *
 * Keys are loaded with Windows' own OpenSSH into the ssh-agent service, but
 * git there runs Git for Windows' ssh — an MSYS program that cannot open that
 * service's named pipe (and Windows' own ssh, which can, never finishes its
 * exchange when VS Code's git drives it through pipes). So the host does what
 * neither can do alone:
 *
 *   git's ssh ──unix socket──► agent-relay.pl ──stdin/stdout, framed──► this class ──named pipe──► ssh-agent
 *
 * `resources/agent-relay.pl` runs with Git's own perl: an MSYS process can
 * own the unix socket ssh reaches. Every connection is carried here, one
 * agent connection is opened per relayed client, and messages are re-framed
 * on the way in — the agent's pipe is message-mode, one write per message.
 *
 * One relay serves every window of the machine: a start finds the socket
 * served and does nothing (the relay prints RELAY-SHARED and exits). It exits
 * when this host closes its stdin — a window going away — and removes the
 * socket and pid files; agentRelayServing reads those to tell a live relay
 * from a stale socket.
 */

/** Frame header on the relay channel: `id:u32be, length:u32be`; this length says "that connection is closed". */
const CLOSED = 0xffffffff;
/** No agent message is anywhere near this large; a longer frame means a desynchronized channel. */
const MAX_FRAME = 1 << 22;
/** The ssh-agent service as a native program reaches it. */
const WINDOWS_AGENT_PIPE = String.raw`\\.\pipe\openssh-ssh-agent`;

/** Git for Windows keeps perl at `<Git>\usr\bin\perl.exe`, whatever the layout of git's own folder (cmd\, bin\, mingw64\bin\). */
export function perlNextToGit(gitPath: string, exists: (path: string) => boolean = existsSync): string | undefined {
  // Windows path rules whatever this host is
  for (let dir = winPath.dirname(gitPath), up = 0; up < 4; up++, dir = winPath.dirname(dir)) {
    const perl = winPath.join(dir, 'usr', 'bin', 'perl.exe');
    if (exists(perl)) return perl;
  }
  return undefined;
}

export type AgentRelayDeps = {
  /** `resources/agent-relay.pl` */
  scriptPath: string;
  /** the data dir: the relay's socket and pid file live next to the askpass socket */
  dataDir: string;
  /** the agent as THIS host reaches it; Windows' ssh-agent pipe unless a test stands one up */
  agentPipe?: string;
  /** perl to run the relay with when it is not looked up next to git (tests) */
  perl?: string;
  log?: CliLogger;
};

type AgentConnection = { socket: Socket; outgoing: Buffer };

export class AgentRelay {
  private child?: ChildProcessWithoutNullStreams;
  /** this window's relay is the one that created the socket files */
  private owns = false;
  /** the start waiting for its relay's first word */
  private pending?: {
    child: ChildProcessWithoutNullStreams;
    attempt: { done: boolean; settle: (ok: boolean) => void };
    stderr: () => string;
  };
  private fromRelay = Buffer.alloc(0);
  /** relayed connection id → this host's own connection to the agent */
  private readonly agents = new Map<number, AgentConnection>();
  private readonly agentPipe: string;

  constructor(private readonly deps: AgentRelayDeps) {
    this.agentPipe = deps.agentPipe ?? WINDOWS_AGENT_PIPE;
  }

  serving(): boolean {
    return agentRelayServing(this.deps.dataDir);
  }

  /**
   * Make sure a relay serves the socket; resolves once it does, or once it
   * is clear none will (no perl next to git — a MinGit, say). Idempotent and
   * cheap to repeat: a served socket returns at once.
   */
  async start(gitPath?: string): Promise<boolean> {
    if (this.serving()) return true;
    if (process.platform !== 'win32' && !this.deps.perl) return false; // only Windows needs a relay; tests name one
    const perl = this.deps.perl ?? (gitPath ? perlNextToGit(gitPath) : undefined);
    if (!perl || !existsSync(perl)) {
      this.deps.log?.info('agent relay: no perl next to git, so git cannot use the ssh-agent here');
      return false;
    }
    this.stop();
    const { socket } = agentRelayFiles(this.deps.dataDir);
    const child = spawn(perl, [this.deps.scriptPath, toMsysPath(socket)], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.child = child;
    let stderr = '';
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    child.stdout.on('data', (d: Buffer) => this.onRelay(d));
    child.on('error', (e) => this.deps.log?.warn(`agent relay: ${e.message}`));
    child.on('exit', () => this.onRelayExit(child));
    // one outcome per attempt, settled by whichever comes first: the relay's
    // own word on stderr, its exit (it exits at once when another relay
    // serves), a stop, or no answer for 5 s
    const attempt: { done: boolean; settle: (ok: boolean) => void } = { done: false, settle: () => {} };
    this.pending = { child, attempt, stderr: () => stderr };
    const started = Date.now();
    return await new Promise<boolean>((resolve) => {
      attempt.settle = (ok: boolean): void => {
        if (attempt.done) return;
        attempt.done = true;
        this.owns = ok && stderr.includes('RELAY-READY'); // SHARED means another window's relay
        if (this.owns) this.deps.log?.info(`agent relay serving ${socket}`);
        resolve(ok);
      };
      const poll = (): void => {
        if (attempt.done) return;
        if (stderr.includes('RELAY-READY') || stderr.includes('RELAY-SHARED')) return attempt.settle(true);
        if (child.exitCode !== null || child.signalCode !== null) return attempt.settle(false);
        if (Date.now() - started > 5000) {
          this.deps.log?.warn('agent relay: perl gave no answer for 5 s');
          child.kill();
          return attempt.settle(false);
        }
        setTimeout(poll, 25);
      };
      poll();
    });
  }

  /** End this window's relay (a window going away); a relay another window started is left alone. */
  stop(): void {
    this.pending?.attempt.settle(false);
    this.pending = undefined;
    const child = this.child;
    this.child = undefined;
    child?.kill();
    if (this.owns) void this.removeFiles();
    this.owns = false;
    for (const a of this.agents.values()) a.socket.destroy();
    this.agents.clear();
    this.fromRelay = Buffer.alloc(0);
  }

  private async removeFiles(): Promise<void> {
    const { socket, pidFile } = agentRelayFiles(this.deps.dataDir);
    await Promise.all([unlink(socket).catch(() => {}), unlink(pidFile).catch(() => {})]);
  }

  private onRelayExit(child: ChildProcessWithoutNullStreams): void {
    const stderr = this.pending?.stderr() ?? '';
    if (this.pending?.child === child) {
      // it exits at once, saying so, when another relay already serves the socket
      this.pending.attempt.settle(stderr.includes('RELAY-SHARED'));
      this.pending = undefined;
    }
    if (this.child !== child) return; // already replaced or stopped
    this.child = undefined;
    this.fromRelay = Buffer.alloc(0);
    for (const a of this.agents.values()) a.socket.destroy();
    this.agents.clear();
    if (this.owns) {
      // it removed its files itself unless it was killed — make sure, a stale socket would read as "served"
      void this.removeFiles();
      this.deps.log?.info(`agent relay exited (${stderr.trim().split('\n').pop() ?? 'no output'})`);
    }
    this.owns = false;
  }

  /** Bytes from the relay: whole frames of `id, length, payload` (length 0xffffffff = that client is gone). */
  private onRelay(chunk: Buffer): void {
    this.fromRelay = Buffer.concat([this.fromRelay, chunk]);
    while (this.fromRelay.length >= 8) {
      const id = this.fromRelay.readUInt32BE(0);
      const length = this.fromRelay.readUInt32BE(4);
      const closed = length === CLOSED;
      if (!closed && length > MAX_FRAME) {
        this.deps.log?.warn(`agent relay: oversized frame (${length} bytes) — stopping it`);
        this.stop(); // the next start takes the socket over
        return;
      }
      if (!closed && this.fromRelay.length < 8 + length) break;
      const payload = closed ? undefined : this.fromRelay.subarray(8, 8 + length);
      this.fromRelay = this.fromRelay.subarray(closed ? 8 : 8 + length);
      if (closed || payload === undefined) {
        this.agents.get(id)?.socket.destroy();
        this.agents.delete(id);
        continue;
      }
      let agent = this.agents.get(id);
      if (!agent) {
        const socket = createConnection(this.agentPipe);
        agent = { socket, outgoing: Buffer.alloc(0) };
        this.agents.set(id, agent);
        socket.on('data', (b: Buffer) => {
          if (this.agents.get(id) === agent) this.send(id, b);
        });
        const gone = (): void => {
          if (this.agents.get(id) !== agent) return;
          this.agents.delete(id);
          this.send(id, undefined); // tell the relay, so its client sees the agent go away
        };
        socket.on('end', gone);
        socket.on('error', gone);
      }
      // the agent's pipe is message-mode: exactly one write per message, however the client split it
      agent.outgoing = Buffer.concat([agent.outgoing, payload]);
      while (agent.outgoing.length >= 4) {
        const n = agent.outgoing.readUInt32BE(0);
        if (n > MAX_FRAME) {
          agent.socket.destroy();
          break;
        }
        if (agent.outgoing.length < 4 + n) break;
        agent.socket.write(agent.outgoing.subarray(0, 4 + n));
        agent.outgoing = agent.outgoing.subarray(4 + n);
      }
    }
  }

  private send(id: number, data: Buffer | undefined): void {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(id, 0);
    head.writeUInt32BE(data === undefined ? CLOSED : data.length, 4);
    this.child?.stdin.write(data === undefined ? head : Buffer.concat([head, data]));
  }
}
