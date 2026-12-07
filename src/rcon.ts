import dgram from 'node:dgram';
import dns from 'node:dns/promises';
import net from 'node:net';
import { RconError } from './errors.js';
import type { RconErrorCode, RconOptions } from './types.js';
import { sleep, stripColorCodes } from './util.js';

const HEADER = Buffer.from([0xff, 0xff, 0xff, 0xff]);

/** Builds the wire request: 4x 0xFF + "rcon <password> <command>". */
export function buildRconPacket(password: string, command: string): Buffer {
  return Buffer.concat([HEADER, Buffer.from(`rcon ${password} ${command}`, 'utf8')]);
}

/** Parses a reply datagram into plain output (color codes stripped, trailing whitespace trimmed). */
export function parseRconReply(buf: Buffer): string {
  if (buf.length < 4 || !buf.subarray(0, 4).equals(HEADER)) {
    throw new RconError('NETWORK', 'malformed RCON reply (bad header)');
  }
  let text = buf.subarray(4).toString('utf8');
  if (text.endsWith('\0')) text = text.replace(/\0+$/, '');
  if (text.startsWith('print ')) text = text.slice(6);
  else if (text === 'print') text = '';
  return stripColorCodes(text).replace(/\s+$/, '');
}

interface Pending {
  command: string;
  timeoutMs: number;
  resolve: (v: string) => void;
  reject: (e: unknown) => void;
}

export class RconClient {
  private readonly host: string;
  private readonly port: number;
  private readonly password: string | undefined;
  private readonly timeoutMs: number;
  private readonly burst: number;
  private readonly refillMs: number;
  private readonly maxQueue: number;

  /** IPs a reply may come from; filled lazily (loopback hosts need no lookup). */
  private allowedSources: Set<string> | null = null;
  private socket: dgram.Socket | null = null;
  private readonly queue: Pending[] = [];
  private inflight: { onReply: (b: Buffer) => void; onError: (e: unknown) => void } | null = null;
  private running = false;
  private closed = false;

  private tokens: number;
  private lastRefill: number;

  constructor(opts: RconOptions) {
    this.host = opts.host;
    this.port = opts.port;
    this.password = opts.password;
    this.timeoutMs = opts.timeoutMs ?? 3000;
    this.burst = opts.rateLimit?.burst ?? 5;
    this.refillMs = opts.rateLimit?.refillMs ?? 5000;
    this.maxQueue = opts.maxQueue ?? 20;
    this.tokens = this.burst;
    this.lastRefill = Date.now();
    if (this.password !== undefined && /\s/.test(this.password)) {
      throw new RconError('INVALID_PASSWORD', 'rcon password must not contain whitespace');
    }
  }

  get queueLength(): number {
    return this.queue.length;
  }

  /** A command sent now would go out at once: nothing queued and a rate-limit token is free. */
  readyNow(): boolean {
    if (this.closed || this.running || this.queue.length > 0) return false;
    this.refill();
    return this.tokens > 0;
  }

  /** `opts.timeoutMs` overrides the client timeout for slow commands (e.g. refresh on a big server). */
  send(command: string, opts: { timeoutMs?: number } = {}): Promise<string> {
    if (this.closed) return Promise.reject(new RconError('CLOSED', 'RCON client closed'));
    if (!this.password) {
      return Promise.reject(new RconError('NO_PASSWORD', 'rconPassword not set (FIVEM_RCON_PASSWORD)'));
    }
    if (/\s/.test(this.password)) {
      return Promise.reject(new RconError('INVALID_PASSWORD', 'rcon password must not contain whitespace'));
    }
    if (command.length === 0 || /[\r\n\0]/.test(command)) {
      return Promise.reject(new RconError('INVALID_COMMAND', 'RCON command is empty or contains CR, LF or NUL'));
    }
    if (this.queue.length >= this.maxQueue) {
      return Promise.reject(new RconError('QUEUE_FULL', `RCON queue full (${this.maxQueue})`));
    }
    return new Promise<string>((resolve, reject) => {
      this.queue.push({ command, timeoutMs: opts.timeoutMs ?? this.timeoutMs, resolve, reject });
      void this.pump();
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    const err = () => new RconError('CLOSED', 'RCON client closed');
    for (const p of this.queue.splice(0)) p.reject(err());
    this.inflight?.onError(err());
    const s = this.socket;
    this.socket = null;
    if (s) await new Promise<void>((res) => { try { s.close(() => res()); } catch { res(); } });
  }

  private refill(): void {
    const now = Date.now();
    const add = Math.floor((now - this.lastRefill) / this.refillMs);
    if (add > 0) {
      this.tokens = Math.min(this.burst, this.tokens + add);
      this.lastRefill += add * this.refillMs;
    }
    if (this.tokens >= this.burst) this.lastRefill = now;
  }

  private async takeToken(): Promise<void> {
    for (;;) {
      if (this.closed) return;
      this.refill();
      if (this.tokens > 0) {
        this.tokens--;
        return;
      }
      await sleep(Math.max(1, this.lastRefill + this.refillMs - Date.now()));
    }
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length > 0 && !this.closed) {
        await this.takeToken();
        const item = this.queue.shift();
        if (!item || this.closed) {
          item?.reject(new RconError('CLOSED', 'RCON client closed'));
          continue;
        }
        try {
          item.resolve(await this.roundTrip(item.command, item.timeoutMs));
        } catch (e) {
          item.reject(e);
        }
      }
    } finally {
      this.running = false;
    }
  }

  /** Replies are accepted only from the configured host's address(es): any other source is a spoof attempt. */
  private async resolveSources(): Promise<Set<string>> {
    if (this.allowedSources) return this.allowedSources;
    const h = this.host.replace(/^\[|\]$/g, '').toLowerCase();
    let set: Set<string>;
    if (h === 'localhost' || h === '127.0.0.1') set = new Set(['127.0.0.1']);
    else if (net.isIPv4(h)) set = new Set([h]);
    else {
      try {
        const addrs = await dns.lookup(h, { all: true, family: 4 });
        set = new Set(addrs.map((a) => a.address));
      } catch (e) {
        throw new RconError('NETWORK', `cannot resolve RCON host ${this.host}: ${(e as Error).message}`);
      }
    }
    this.allowedSources = set;
    return set;
  }

  private getSocket(): dgram.Socket {
    if (this.socket) return this.socket;
    const s = dgram.createSocket('udp4');
    s.on('message', (msg, rinfo) => {
      if (this.socket !== s) return; // retired after a timeout
      if (rinfo.port !== this.port) return;
      if (!this.allowedSources?.has(rinfo.address)) return;
      this.inflight?.onReply(msg);
    });
    s.on('error', (e) => {
      if (this.socket !== s) return;
      this.inflight?.onError(new RconError('NETWORK', `RCON socket error: ${e.message}`));
    });
    this.socket = s;
    return s;
  }

  /**
   * The protocol has no request id, so a late reply would be taken as the answer to the next command.
   * After a timeout the socket is replaced: the late reply goes to the old local port and is dropped.
   */
  private retireSocket(): void {
    const s = this.socket;
    this.socket = null;
    if (s) {
      try {
        s.close();
      } catch {
        // already closed
      }
    }
  }

  private async roundTrip(command: string, timeoutMs: number): Promise<string> {
    await this.resolveSources();
    return this.roundTripInner(command, timeoutMs);
  }

  private roundTripInner(command: string, timeoutMs: number): Promise<string> {
    const code = (c: RconErrorCode, m: string) => new RconError(c, m);
    return new Promise<string>((resolve, reject) => {
      const socket = this.getSocket();
      let done = false;
      const finish = (fn: () => void) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.inflight = null;
        fn();
      };
      const timer = setTimeout(() => {
        this.retireSocket();
        finish(() => reject(code('TIMEOUT', `no RCON reply from ${this.host}:${this.port} within ${timeoutMs} ms (server down, wrong port, or a slow command)`)));
      }, timeoutMs);
      this.inflight = {
        onReply: (buf) =>
          finish(() => {
            try {
              const out = parseRconReply(buf);
              if (out.startsWith('Invalid password.')) {
                reject(code('BAD_PASSWORD', 'RCON password rejected by server (check rcon_password in server.cfg)'));
              } else if (out.startsWith('The server must set rcon_password')) {
                reject(code('SERVER_RCON_DISABLED', 'RCON disabled: add rcon_password to server.cfg and restart the server'));
              } else resolve(out);
            } catch (e) {
              reject(e);
            }
          }),
        onError: (e) => finish(() => reject(e)),
      };
      const packet = buildRconPacket(this.password as string, command);
      socket.send(packet, this.port, this.host, (err) => {
        if (err) finish(() => reject(code('NETWORK', `RCON send failed: ${err.message}`)));
      });
    });
  }
}
