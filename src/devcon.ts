// Client for the FiveM game's devcon socket (F8 console). Wire format verified against
// citizenfx DevConServer.cpp: 4 ASCII magic, u16 BE protocol (211), u32 BE total length.
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { DevconError, FivemMcpError } from './errors.js';
import { linesToEvents } from './logParse.js';
import type { RawLine } from './logParse.js';
import type { DevconFrame, DevconOptions, DevconState, DevconStatus, LogEvent, ReadOptions, ReadResult } from './types.js';
import { clampLimit, logErr, matchesFilter, stripColorCodes } from './util.js';

const PROTOCOL = 211;
const HEADER = 10;
const MAX_FRAME = 1 << 20;
const KNOWN_MAGIC = new Set(['AINF', 'CHAN', 'CVAR', 'PRNT']);
const CMND_GAP_MS = 50;
const MAX_COMMAND_BYTES = 1000;
const FRAGMENT_FLUSH_MS = 250;
/** A traceback line must follow the previous line of its SCRIPT ERROR within this time. */
const TRACE_WINDOW_MS = 1000;
const CHAN_ENTRY = 58;
const RECONNECT_FLOOR_MS = 60_000;
const STOP_QUIET_MS = 2000;
const STOP_CAP_MS = 3000;
const CLOSE_GRACE_MS = 200;
const HANDSHAKE_TIMEOUT_MS = 3000;

// ---------------------------------------------------------------------------
// Frame encoding / decoding
// ---------------------------------------------------------------------------

/** magic(4) + u16 BE protocol + u32 BE total length (header included) + body. */
export function encodeFrame(type: string, body: Buffer): Buffer {
  if (type.length !== 4) throw new FivemMcpError('PROTOCOL', `frame type must be 4 chars: ${type}`);
  const out = Buffer.alloc(HEADER + body.length);
  out.write(type, 0, 'ascii');
  out.writeUInt16BE(PROTOCOL, 4);
  out.writeUInt32BE(out.length, 6);
  body.copy(out, HEADER);
  return out;
}

/** Handshake: the bare 4 magic bytes, no header. */
export function encodePpcr(): Buffer {
  return Buffer.from('PPCR', 'ascii');
}

/** CMND: header + u16 0 + utf8 command + "\n". No trailing NUL (the server would keep it in the command). */
export function encodeCmnd(command: string): Buffer {
  validateCommand(command);
  return encodeFrame('CMND', Buffer.concat([Buffer.alloc(2), Buffer.from(command, 'utf8'), Buffer.from('\n')]));
}

function validateCommand(command: string): void {
  if (command.length === 0 || /[\r\n\0]/.test(command)) {
    throw new DevconError('INVALID_COMMAND', 'command must be non-empty and contain no CR, LF or NUL');
  }
  if (Buffer.byteLength(command, 'utf8') > MAX_COMMAND_BYTES) {
    throw new DevconError('INVALID_COMMAND', `command longer than ${MAX_COMMAND_BYTES} bytes`);
  }
}

/** Reassembles frames from arbitrarily split / coalesced TCP chunks. Game to client frames only. */
export class FrameDecoder {
  private buf: Buffer = Buffer.alloc(0);
  /** Set when the stream is corrupt (unknown magic, bad length). The internal buffer is dropped. */
  error?: string;

  push(chunk: Buffer): DevconFrame[] {
    delete this.error;
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    const frames: DevconFrame[] = [];
    for (;;) {
      if (this.buf.length < 4) break;
      const type = this.buf.toString('ascii', 0, 4);
      if (!KNOWN_MAGIC.has(type)) {
        this.fail(`unknown frame magic ${JSON.stringify(type)}`);
        break;
      }
      if (this.buf.length < HEADER) break;
      const len = this.buf.readUInt32BE(6);
      if (len < HEADER || len > MAX_FRAME) {
        this.fail(`bad frame length ${len} for ${type}`);
        break;
      }
      if (this.buf.length < len) break;
      frames.push({ type, raw: Buffer.from(this.buf.subarray(0, len)) });
      this.buf = this.buf.subarray(len);
    }
    return frames;
  }

  private fail(msg: string): void {
    this.error = msg;
    this.buf = Buffer.alloc(0);
  }
}

function cstr(buf: Buffer, start: number, end: number): string {
  const e = Math.min(end, buf.length);
  if (start >= e) return '';
  let z = buf.indexOf(0, start);
  if (z < 0 || z > e) z = e;
  return buf.toString('utf8', start, z);
}

/** PRNT: u32 LE channel hash at 12, NUL-terminated message at 40. */
export function decodePrnt(raw: Buffer): { channelHash: number; message: string } {
  const channelHash = raw.length >= 16 ? raw.readUInt32LE(12) : 0;
  return { channelHash, message: cstr(raw, 40, raw.length) };
}

/** CHAN: u32 BE count at 10, then 58-byte entries from offset 14 (u32 LE hash, ..., char[30] name at +24). */
export function decodeChan(raw: Buffer): { hash: number; name: string }[] {
  if (raw.length < 14) return [];
  const count = raw.readUInt32BE(10);
  const out: { hash: number; name: string }[] = [];
  for (let i = 0; i < count; i++) {
    const o = 14 + i * CHAN_ENTRY;
    if (o + CHAN_ENTRY > raw.length) break;
    out.push({ hash: raw.readUInt32LE(o), name: cstr(raw, o + 24, o + 54) });
  }
  return out;
}

/** AINF: char[32] game at 24, char[32] app at 56, u32 BE cmdLen at 93, command line at 97. */
export function decodeAinf(raw: Buffer): { gameName: string; appName: string; commandLine: string } {
  return { gameName: cstr(raw, 24, 56), appName: cstr(raw, 56, 88), commandLine: cstr(raw, 97, raw.length) };
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

interface Fragment {
  text: string;
  timer?: NodeJS.Timeout;
}

function looksLikeContinuation(text: string): boolean {
  const t = stripColorCodes(text);
  return t.startsWith('> ') || t.startsWith(' ') || t.startsWith('\t') || t === '---' || t.startsWith('stack traceback');
}

// Game-side hazard, why this client is so quiet: devcon.dll keeps unlocked global state (the known-command and
// known-channel sets) that its print thread and network thread both change, and closes a client while prints are
// written to it. Every PPCR and every disconnect during output can corrupt the game heap (citizenfx/fivem PR 4206,
// never merged). So: one PPCR per connection, no repeated handshake, no auto reconnect, a graceful close.
export class DevconClient extends EventEmitter {
  private readonly host: string;
  private readonly ports: number[];
  private readonly bufferSize: number;
  private readonly reconnectMs: number;
  private readonly reconnect: boolean;
  private readonly noopMs: number;
  private readonly quietMs: number;
  private readonly connectTimeoutMs: number;

  private running = false;
  private loopPromise: Promise<void> | null = null;
  private state: DevconState = 'idle';
  private sock: net.Socket | null = null;
  private port: number | undefined;
  private connectedAt: number | undefined;
  private lastFrameAt: number | undefined;
  private lastError: string | undefined;
  private processInfo: DevconStatus['processInfo'];
  private readonly channelNames = new Map<number, string>();
  private commands = 0;

  private ring: LogEvent[] = [];
  private counter = 0;
  private readonly fragments = new Map<string, Fragment>();
  /** Last SCRIPT ERROR per channel and when its last line arrived; continuation lines join it only shortly after. */
  private readonly openErrors = new Map<string, { ev: LogEvent; at: number }>();

  private sendChain: Promise<void> = Promise.resolve();
  private lastWriteAt = 0;
  private sleepTimer: NodeJS.Timeout | null = null;
  private sleepResolve: (() => void) | null = null;
  private noopTimer: NodeJS.Timeout | null = null;

  constructor(opts: DevconOptions) {
    super();
    this.host = opts.host;
    this.ports = opts.ports.length > 0 ? opts.ports : [29200];
    this.bufferSize = Math.max(1, opts.bufferSize ?? 5000);
    this.reconnect = opts.reconnect === true;
    this.reconnectMs = opts.reconnectMs ?? RECONNECT_FLOOR_MS;
    this.noopMs = Math.max(10, opts.noopMs ?? 2000);
    this.quietMs = opts.quietMs ?? STOP_QUIET_MS;
    this.connectTimeoutMs = opts.connectTimeoutMs ?? 2000;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.setState('connecting');
    this.loopPromise = this.loop()
      .catch((e: unknown) => {
        this.lastError = e instanceof Error ? e.message : String(e);
      })
      .finally(() => {
        // One attempt per start(): afterwards start() may be called again.
        if (!this.reconnect) this.running = false;
      });
  }

  async stop(): Promise<void> {
    this.running = false;
    this.wakeSleeper();
    const sock = this.sock;
    if (sock && !sock.destroyed) {
      if (this.state === 'connected') {
        await this.waitQuiet();
        this.closeGently(sock);
      } else sock.destroy();
    }
    this.clearNoop();
    this.flushAll();
    const p = this.loopPromise;
    this.loopPromise = null;
    if (p) await p;
    this.setState('stopped');
  }

  /** Waits until no frame arrived for quietMs (closing while prints flow is a game-side race), at most STOP_CAP_MS. */
  private async waitQuiet(): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < STOP_CAP_MS) {
      const idle = Date.now() - (this.lastFrameAt ?? 0);
      if (idle >= this.quietMs) return;
      await new Promise<void>((r) => setTimeout(r, Math.min(100, this.quietMs - idle)));
    }
  }

  /** FIN first, then a hard close after a short grace in case the peer never answers. */
  private closeGently(sock: net.Socket): void {
    if (sock.destroyed) return;
    sock.end();
    const t = setTimeout(() => sock.destroy(), CLOSE_GRACE_MS);
    t.unref();
    sock.once('close', () => clearTimeout(t));
  }

  private clearNoop(): void {
    if (this.noopTimer) clearTimeout(this.noopTimer);
    this.noopTimer = null;
  }

  /** Schedules the next zero-byte packet noopMs after the last write of ours. */
  private armNoop(sock: net.Socket): void {
    this.clearNoop();
    this.noopTimer = setTimeout(() => {
      this.noopTimer = null;
      if (this.sock !== sock || sock.destroyed || sock.writableEnded) return;
      this.enqueueWrite(sock, Buffer.alloc(8)).catch(() => undefined);
    }, this.noopMs);
    this.noopTimer.unref();
  }

  /**
   * Every write after the handshake (CMND and the zero-byte noop) goes through one chain with CMND_GAP_MS before
   * and after, so two of them never arrive in one server read: the server only looks at the first dword.
   */
  private enqueueWrite(sock: net.Socket, frame: Buffer, requireConnected = false): Promise<void> {
    const run = async (): Promise<void> => {
      const wait = this.lastWriteAt + CMND_GAP_MS - Date.now();
      if (wait > 0) await new Promise<void>((r) => setTimeout(r, wait));
      if (this.sock !== sock || sock.destroyed || sock.writableEnded || (requireConnected && this.state !== 'connected')) {
        throw new DevconError('NOT_CONNECTED', 'F8 console not reachable (game closed or Enhanced client)');
      }
      await new Promise<void>((resolve, reject) => {
        this.lastWriteAt = Date.now();
        sock.write(frame, (err) => {
          if (err) reject(new DevconError('WRITE_FAILED', `devcon write failed: ${err.message}`));
          else resolve();
        });
      });
      this.lastWriteAt = Date.now();
      this.armNoop(sock);
    };
    const p = this.sendChain.then(run);
    this.sendChain = p.catch(() => undefined);
    return p;
  }

  status(): DevconStatus {
    const st: DevconStatus = {
      state: this.state,
      channels: [...new Set(this.channelNames.values())],
      commands: this.commands,
      firstSeq: this.ring[0]?.seq ?? this.counter,
      nextSeq: this.counter,
    };
    if (this.port !== undefined && this.state === 'connected') st.port = this.port;
    if (this.connectedAt !== undefined) st.connectedAt = this.connectedAt;
    if (this.lastFrameAt !== undefined) st.lastFrameAt = this.lastFrameAt;
    if (this.lastError !== undefined) st.lastError = this.lastError;
    if (this.processInfo) st.processInfo = this.processInfo;
    return st;
  }

  waitForConnected(timeoutMs: number): Promise<boolean> {
    if (this.state === 'connected') return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = (v: boolean): void => {
        clearTimeout(t);
        this.off('state', onState);
        resolve(v);
      };
      const onState = (s: DevconState): void => {
        if (s === 'connected') done(true);
        else if (s === 'stopped') done(false);
      };
      const t = setTimeout(() => done(false), timeoutMs);
      this.on('state', onState);
    });
  }

  readSince(seq: number | undefined, opts?: ReadOptions): ReadResult<number> {
    const limit = clampLimit(opts?.limit);
    const first = this.ring[0]?.seq ?? this.counter;
    const result: ReadResult<number> = { events: [], next: this.counter, hasMore: false };
    if (this.state !== 'connected') {
      result.note = `devcon not connected: ${this.state}${this.lastError ? ' ' + this.lastError : ''}`;
    }

    if (seq === undefined) {
      const matched = this.ring.filter((e) => matchesFilter(e, opts));
      result.events = matched.slice(-limit);
      return result;
    }

    if (seq < first) result.skipped = Math.min(first, this.counter) - seq;
    const startIdx = Math.max(0, seq - first);
    for (let i = startIdx; i < this.ring.length; i++) {
      const e = this.ring[i]!;
      if (!matchesFilter(e, opts)) continue;
      if (result.events.length >= limit) {
        result.hasMore = true;
        result.next = result.events[result.events.length - 1]!.seq + 1;
        break;
      }
      result.events.push(e);
    }
    return result;
  }

  sendCommand(command: string): Promise<void> {
    let frame: Buffer;
    try {
      validateCommand(command);
      frame = encodeCmnd(command);
    } catch (e) {
      return Promise.reject(e);
    }
    const s = this.sock;
    if (this.state !== 'connected' || !s || s.destroyed) {
      return Promise.reject(new DevconError('NOT_CONNECTED', 'F8 console not reachable (game closed or Enhanced client)'));
    }
    return this.enqueueWrite(s, frame, true);
  }

  // -------------------------------------------------------------------------
  // Connection loop
  // -------------------------------------------------------------------------

  private async loop(): Promise<void> {
    if (!this.reconnect) {
      // One attempt: the first port that accepts, then the session. No sleep, no retry.
      for (const port of this.ports) {
        if (!this.running) break;
        const sock = await this.connectPort(port);
        if (!sock) continue;
        await this.runSession(sock, port);
        break;
      }
      this.setState(this.running ? 'disconnected' : this.state);
      return;
    }
    let failures = 0;
    while (this.running) {
      let established = false;
      for (const port of this.ports) {
        if (!this.running) break;
        const sock = await this.connectPort(port);
        if (!sock) continue;
        established = await this.runSession(sock, port);
        break;
      }
      if (!this.running) break;
      this.setState('disconnected');
      failures = established ? 0 : failures + 1;
      const factor = Math.min(2 ** Math.max(0, failures - 1), 4);
      await this.sleep(this.reconnectMs * factor);
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.sleepResolve = resolve;
      this.sleepTimer = setTimeout(() => this.wakeSleeper(), ms);
      this.sleepTimer.unref();
    });
  }

  private wakeSleeper(): void {
    if (this.sleepTimer) clearTimeout(this.sleepTimer);
    this.sleepTimer = null;
    const r = this.sleepResolve;
    this.sleepResolve = null;
    r?.();
  }

  private connectPort(port: number): Promise<net.Socket | null> {
    return new Promise((resolve) => {
      const s = net.createConnection({ host: this.host, port });
      s.setNoDelay(true);
      s.on('error', () => undefined);
      this.sock = s;
      let done = false;
      const finish = (ok: boolean, err?: string): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (!ok) {
          s.destroy();
          if (this.sock === s) this.sock = null;
          if (err) this.lastError = err;
        }
        resolve(ok ? s : null);
      };
      const timer = setTimeout(() => finish(false, `connect timeout ${this.host}:${port}`), this.connectTimeoutMs);
      s.once('connect', () => finish(true));
      s.once('close', () => finish(false));
      s.once('error', (e: NodeJS.ErrnoException) => finish(false, `${e.code ?? e.message} ${this.host}:${port}`));
    });
  }

  /** Resolves when the socket closes; true if the AINF handshake had completed. */
  private runSession(sock: net.Socket, port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const decoder = new FrameDecoder();
      let gotAinf = false;
      this.sock = sock;
      this.port = port;
      this.channelNames.clear();
      this.commands = 0;
      this.processInfo = undefined;

      const handshakeTimer = setTimeout(() => {
        if (!gotAinf) {
          this.lastError = `no AINF from ${this.host}:${port} (not a FiveM devcon?)`;
          this.closeGently(sock);
        }
      }, HANDSHAKE_TIMEOUT_MS);

      sock.setKeepAlive(true, 10000);
      sock.on('error', (e: NodeJS.ErrnoException) => {
        this.lastError = `${e.code ?? e.message} ${this.host}:${port}`;
      });
      sock.on('data', (chunk: Buffer) => {
        const frames = decoder.push(chunk);
        if (frames.length > 0) this.lastFrameAt = Date.now();
        for (const f of frames) {
          if (f.type === 'AINF') {
            this.processInfo = decodeAinf(f.raw);
            if (!gotAinf) {
              gotAinf = true;
              clearTimeout(handshakeTimer);
              this.connectedAt = Date.now();
              this.setState('connected');
              logErr(`devcon connected on port ${port}`);
            }
          } else this.handleFrame(f);
        }
        if (decoder.error) {
          this.lastError = decoder.error;
          this.closeGently(sock);
        }
      });
      sock.on('close', () => {
        clearTimeout(handshakeTimer);
        if (this.sock === sock) {
          this.sock = null;
          this.clearNoop();
        }
        this.flushAll();
        if (gotAinf) {
          logErr('devcon connection lost');
          this.setState('disconnected');
        }
        resolve(gotAinf);
      });
      // The one and only PPCR of this connection, the first bytes we send.
      this.lastWriteAt = Date.now();
      sock.write(encodePpcr(), () => {
        this.lastWriteAt = Date.now();
        if (this.sock === sock) this.armNoop(sock);
      });
    });
  }

  private setState(s: DevconState): void {
    if (this.state === s) return;
    this.state = s;
    this.emit('state', s);
  }

  // -------------------------------------------------------------------------
  // Frame handling and line assembly
  // -------------------------------------------------------------------------

  private handleFrame(f: DevconFrame): void {
    if (f.type === 'CHAN') {
      for (const c of decodeChan(f.raw)) this.channelNames.set(c.hash, c.name);
    } else if (f.type === 'CVAR') {
      this.commands++;
    } else if (f.type === 'PRNT') {
      const { channelHash, message } = decodePrnt(f.raw);
      this.onPrint(this.channelNames.get(channelHash) ?? `#${channelHash}`, message);
    }
  }

  private onPrint(channel: string, message: string): void {
    const frag = this.fragments.get(channel) ?? { text: '' };
    if (frag.timer) clearTimeout(frag.timer);
    delete frag.timer;
    frag.text += message;
    const parts = frag.text.split('\n');
    frag.text = parts.pop() ?? '';
    for (const p of parts) this.pushLine(channel, p.replace(/\r$/, ''));
    if (frag.text.length > 0) {
      frag.timer = setTimeout(() => this.flushChannel(channel), FRAGMENT_FLUSH_MS);
      frag.timer.unref();
      this.fragments.set(channel, frag);
    } else this.fragments.delete(channel);
  }

  private flushChannel(channel: string): void {
    const frag = this.fragments.get(channel);
    if (!frag) return;
    if (frag.timer) clearTimeout(frag.timer);
    this.fragments.delete(channel);
    if (frag.text.length > 0) this.pushLine(channel, frag.text.replace(/\r$/, ''));
  }

  private flushAll(): void {
    for (const ch of [...this.fragments.keys()]) this.flushChannel(ch);
  }

  private pushLine(channel: string, text: string): void {
    if (text.length === 0) return;
    const open = this.openErrors.get(channel);
    const now = Date.now();
    if (open && now - open.at <= TRACE_WINDOW_MS && looksLikeContinuation(text)) {
      (open.ev.trace ??= []).push(stripColorCodes(text));
      open.at = now;
      return;
    }
    this.openErrors.delete(channel);
    const raw: RawLine = { seq: this.counter, channel, text };
    const ev = linesToEvents([raw], 'client', Date.now())[0];
    if (!ev) return;
    this.counter++;
    this.ring.push(ev);
    if (this.ring.length > this.bufferSize) this.ring.splice(0, this.ring.length - this.bufferSize);
    if (/SCRIPT ERROR:/.test(ev.text)) this.openErrors.set(channel, { ev, at: now });
    this.emit('line', ev);
  }
}
