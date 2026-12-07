// Owns the decision whether this process may attach to the game's F8 console socket (devcon.dll).
// Default mode "off": never. Mode "lazy": only when a tool asks, with a lock so one process per machine holds the
// socket, and only while a player is in game, the client log is quiet and no restart or scenario is running.
// Why so strict: devcon.dll has unlocked shared state that its print thread and network thread both change, and it
// closes clients while text is written to them (citizenfx/fivem PR 4206, not merged). Attaching during busy moments
// can crash the game. Lazy mode makes those windows small, it cannot remove the risk on the game side.
import { closeSync, existsSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { mkdir, open, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DevconClient } from './devcon.js';
import type { Config, DevconState } from './types.js';
import { logErr } from './util.js';

const LOCK_FILE = 'devcon.lock';
const MARKER_FILE = 'devcon.disabled';
const LOCK_STALE_MS = 10_000;
const HEARTBEAT_MS = 3000;
const LOG_QUIET_MS = 5000;
const HOLD_COOLDOWN_MS = 10_000;
const DISCONNECT_COOLDOWN_MS = 60_000;
const CRASH_POLL_MS = 2000;
const CONNECT_WAIT_MS = 5000;
const MAX_CRASH_READ = 256 * 1024;
const CRASH_RE = /caused FiveM to stop working|Process crash captured/i;

export const OFF_NOTE =
  'F8 socket off by default because attaching to devcon.dll can crash the game, client lines come from the client log file';

export interface GateStatus {
  mode: 'off' | 'lazy';
  state: DevconState;
  note?: string;
  /** Why the last ensure() said no. */
  reason?: string;
}

export interface GateDeps {
  config: Pick<Config, 'devcon'> & Partial<Pick<Config, 'devconStateDir'>>;
  devcon: DevconClient;
  clientLog: { latestFile(): Promise<string | null> };
  /** Bridge ping. A rejection means the bridge is unreachable. */
  ping: () => Promise<{ players: unknown[] }>;
  now?: () => number;
  stateDir?: string;
  /** Test knobs. */
  crashPollMs?: number;
  heartbeatMs?: number;
}

interface Marker {
  at: string;
  module: string;
  log: string;
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

export class DevconGate {
  private readonly mode: 'off' | 'lazy';
  private readonly devcon: DevconClient;
  private readonly clientLog: GateDeps['clientLog'];
  private readonly ping: GateDeps['ping'];
  private readonly now: () => number;
  private readonly dir: string;
  private readonly crashPollMs: number;
  private readonly heartbeatMs: number;

  private holds = 0;
  private lastHoldEnd = 0;
  private lastDisconnectAt = 0;
  private stoodDown = false;
  private lastReason: string | undefined;
  private lockHeld = false;
  private heartbeat: NodeJS.Timeout | null = null;
  private watcher: NodeJS.Timeout | null = null;
  private watchPath: string | null = null;
  private watchOffset = 0;
  private pending: Promise<boolean> | null = null;
  private wasConnected = false;
  private disposed = false;
  private readonly onExit = (): void => this.releaseLockSync();

  constructor(deps: GateDeps) {
    this.mode = deps.config.devcon === 'lazy' ? 'lazy' : 'off';
    this.devcon = deps.devcon;
    this.clientLog = deps.clientLog;
    this.ping = deps.ping;
    this.now = deps.now ?? Date.now;
    this.dir = deps.stateDir ?? deps.config.devconStateDir ?? join(process.env.LOCALAPPDATA ?? '.', 'fivem-dev-mcp');
    this.crashPollMs = deps.crashPollMs ?? CRASH_POLL_MS;
    this.heartbeatMs = deps.heartbeatMs ?? HEARTBEAT_MS;
    if (this.mode === 'lazy') this.devcon.on('state', (s: DevconState) => this.onState(s));
  }

  get lockPath(): string {
    return join(this.dir, LOCK_FILE);
  }

  get markerPath(): string {
    return join(this.dir, MARKER_FILE);
  }

  status(): GateStatus {
    if (this.mode === 'off') return { mode: 'off', state: 'disabled', note: OFF_NOTE };
    const marker = this.readMarker();
    if (this.stoodDown || marker) {
      const m = marker;
      const at = m?.at ?? new Date(this.now()).toISOString();
      return {
        mode: 'lazy',
        state: 'stood_down',
        note: `stood down after a game crash at ${at} in ${m?.module ?? 'unknown'}. Delete ${this.markerPath} to allow the F8 socket again.`,
      };
    }
    if (this.devcon.status().state === 'connected') return { mode: 'lazy', state: 'connected' };
    return {
      mode: 'lazy',
      state: 'standby',
      note: this.lastReason ?? 'F8 socket attaches only when a tool needs it, the game is in game and the console is quiet',
      ...(this.lastReason ? { reason: this.lastReason } : {}),
    };
  }

  /** True when the F8 socket is connected and usable. Never connects in mode off. */
  async ensure(reason: string): Promise<boolean> {
    return (await this.check(reason)).ok;
  }

  async check(reason: string): Promise<{ ok: boolean; reason?: string }> {
    if (this.mode === 'off') return { ok: false, reason: OFF_NOTE };
    if (this.devcon.status().state === 'connected') return { ok: true };
    this.pending ??= this.attach(reason).finally(() => {
      this.pending = null;
    });
    const ok = await this.pending;
    return ok ? { ok: true } : { ok: false, reason: this.lastReason ?? 'F8 socket not available' };
  }

  /** Marks a restart or scenario step. While held (and for 10 s after) the gate stays closed. Never disconnects. */
  hold(): () => void {
    if (this.mode === 'off') return () => undefined;
    this.holds++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.holds = Math.max(0, this.holds - 1);
      this.lastHoldEnd = this.now();
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.stopWatcher();
    this.stopHeartbeat();
    await this.devcon.stop().catch(() => undefined);
    this.releaseLockSync();
  }

  // -------------------------------------------------------------------------

  private deny(why: string): false {
    this.lastReason = why;
    return false;
  }

  private async attach(reason: string): Promise<boolean> {
    if (this.disposed) return this.deny('shutting down');
    if (this.stoodDown || this.readMarker()) {
      return this.deny(this.status().note ?? 'stood down after a game crash');
    }
    if (this.holds > 0) return this.deny('a restart or scenario is running');
    if (this.lastHoldEnd > 0 && this.now() - this.lastHoldEnd < HOLD_COOLDOWN_MS) {
      return this.deny('a restart or scenario ended less than 10 s ago, the console is still busy');
    }
    if (this.lastDisconnectAt > 0 && this.now() - this.lastDisconnectAt < DISCONNECT_COOLDOWN_MS) {
      return this.deny('the F8 socket was closed or refused less than 60 s ago, no quick reconnect');
    }
    let players = 0;
    try {
      players = (await this.ping()).players.length;
    } catch {
      return this.deny('bridge unreachable, cannot tell whether a player is in game');
    }
    if (players < 1) return this.deny('no player in game');
    const age = await this.logAgeMs();
    if (age === undefined) return this.deny('no client log found, cannot tell whether the console is quiet');
    if (age < LOG_QUIET_MS) return this.deny('the client log changed in the last 5 s, the console is busy');
    if (!(await this.acquireLock())) return this.deny('another fivem-dev-mcp process owns the F8 socket');

    const base = await this.watchBase();
    this.devcon.start();
    const ok = await this.waitConnected();
    if (!ok) {
      this.lastDisconnectAt = this.now();
      await this.devcon.stop().catch(() => undefined);
      this.releaseLockSync();
      return this.deny('could not connect to the F8 socket (game not listening)');
    }
    this.wasConnected = true;
    this.lastReason = undefined;
    this.startWatcher(base);
    logErr(`devcon attached on request (${reason})`);
    return true;
  }

  private waitConnected(): Promise<boolean> {
    return new Promise((resolve) => {
      const done = (v: boolean): void => {
        clearTimeout(t);
        this.devcon.off('state', onState);
        resolve(v);
      };
      const onState = (s: DevconState): void => {
        if (s === 'connected') done(true);
        else if (s === 'disconnected' || s === 'stopped') done(false);
      };
      const t = setTimeout(() => done(false), CONNECT_WAIT_MS);
      this.devcon.on('state', onState);
      if (this.devcon.status().state === 'connected') done(true);
    });
  }

  private async logAgeMs(): Promise<number | undefined> {
    try {
      const p = await this.clientLog.latestFile();
      if (!p) return undefined;
      return this.now() - (await stat(p)).mtimeMs;
    } catch {
      return undefined;
    }
  }

  private onState(s: DevconState): void {
    if (s === 'connected') return;
    if (!this.wasConnected) return;
    if (s !== 'disconnected' && s !== 'stopped') return;
    this.wasConnected = false;
    this.lastDisconnectAt = this.now();
    this.stopWatcher();
    const resetByPeer = /ECONNRESET/.test(this.devcon.status().lastError ?? '');
    const finish = (): void => {
      this.releaseLockSync();
    };
    if (!resetByPeer || this.disposed) return finish();
    // A reset connection with nobody in game afterwards looks like the game dying.
    void this.ping().then(
      (p) => {
        if (p.players.length === 0) void this.standDown('unknown', 'socket reset and no player in game');
        else finish();
      },
      () => finish(),
    );
  }

  // --- lock ---------------------------------------------------------------

  private async acquireLock(): Promise<boolean> {
    if (this.lockHeld) return true;
    await mkdir(this.dir, { recursive: true });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fh = await open(this.lockPath, 'wx');
        try {
          await fh.writeFile(JSON.stringify({ pid: process.pid, heartbeatAt: Date.now() }));
        } finally {
          await fh.close();
        }
        this.lockHeld = true;
        this.startHeartbeat();
        process.on('exit', this.onExit);
        return true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return false;
      }
      if (attempt === 1 || this.lockOwnerAlive()) return false;
      try {
        const stale = `${this.lockPath}.stale.${process.pid}.${Math.random().toString(36).slice(2)}`;
        renameSync(this.lockPath, stale);
        unlinkSync(stale);
      } catch {
        // someone else stole it first: the retry decides
      }
    }
    return false;
  }

  private lockOwnerAlive(): boolean {
    try {
      const j = JSON.parse(readFileSync(this.lockPath, 'utf8')) as { pid?: unknown; heartbeatAt?: unknown };
      if (typeof j.pid !== 'number' || typeof j.heartbeatAt !== 'number') return false;
      return Date.now() - j.heartbeatAt < LOCK_STALE_MS && pidAlive(j.pid);
    } catch (e) {
      // Unreadable now (being replaced) counts as alive once, a corrupt file as dead.
      return (e as NodeJS.ErrnoException).code === 'EBUSY' || (e as NodeJS.ErrnoException).code === 'EPERM';
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeat = setInterval(() => {
      const tmp = `${this.lockPath}.${process.pid}.tmp`;
      try {
        const fd = openSync(tmp, 'w');
        try {
          writeSync(fd, JSON.stringify({ pid: process.pid, heartbeatAt: Date.now() }));
        } finally {
          closeSync(fd);
        }
        renameSync(tmp, this.lockPath);
      } catch {
        // retried on the next beat
      }
    }, this.heartbeatMs);
    this.heartbeat.unref();
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  /** Removes the lock file only when it names this process. */
  private releaseLockSync(): void {
    this.stopHeartbeat();
    process.off('exit', this.onExit);
    if (!this.lockHeld) return;
    this.lockHeld = false;
    try {
      const j = JSON.parse(readFileSync(this.lockPath, 'utf8')) as { pid?: unknown };
      if (j.pid === process.pid) unlinkSync(this.lockPath);
    } catch {
      // already gone
    }
  }

  // --- crash watcher --------------------------------------------------------

  private async watchBase(): Promise<{ path: string; size: number } | null> {
    try {
      const p = await this.clientLog.latestFile();
      if (!p) return null;
      return { path: p, size: (await stat(p)).size };
    } catch {
      return null;
    }
  }

  private startWatcher(base: { path: string; size: number } | null): void {
    this.stopWatcher();
    this.watchPath = base?.path ?? null;
    this.watchOffset = base?.size ?? 0;
    this.watcher = setInterval(() => void this.pollCrash(), this.crashPollMs);
    this.watcher.unref();
  }

  private stopWatcher(): void {
    if (this.watcher) clearInterval(this.watcher);
    this.watcher = null;
  }

  private async pollCrash(): Promise<void> {
    try {
      const p = await this.clientLog.latestFile();
      if (!p) return;
      if (p !== this.watchPath) {
        this.watchPath = p;
        this.watchOffset = 0;
      }
      const size = (await stat(p)).size;
      if (size < this.watchOffset) this.watchOffset = 0;
      if (size === this.watchOffset) return;
      const start = Math.max(this.watchOffset, size - MAX_CRASH_READ);
      const fh = await open(p, 'r');
      let text: string;
      try {
        const buf = Buffer.alloc(size - start);
        const { bytesRead } = await fh.read(buf, 0, buf.length, start);
        text = buf.toString('utf8', 0, bytesRead);
      } finally {
        await fh.close();
      }
      this.watchOffset = size;
      const m = CRASH_RE.exec(text);
      if (!m) return;
      const line = text.split(/\r?\n/).find((l) => CRASH_RE.test(l)) ?? '';
      const mod = /devcon\.dll/i.test(text) ? 'devcon.dll' : /([\w.-]+\.(?:dll|exe))/i.exec(line)?.[1] ?? 'unknown';
      await this.standDown(mod, p.split(/[\\/]/).pop() ?? 'unknown');
    } catch {
      // next tick
    }
  }

  /** Stops using the socket for good: until the marker file is deleted, in every process. */
  private async standDown(module: string, log: string): Promise<void> {
    this.stoodDown = true;
    this.wasConnected = false;
    this.stopWatcher();
    const marker: Marker = { at: new Date(this.now()).toISOString(), module, log };
    try {
      await mkdir(this.dir, { recursive: true });
      await writeFile(this.markerPath, JSON.stringify(marker), 'utf8');
    } catch (e) {
      logErr('devcon stand-down marker not written:', e instanceof Error ? e.message : String(e));
    }
    await this.devcon.stop().catch(() => undefined);
    this.releaseLockSync();
    logErr(`devcon stood down after a game crash in ${module}`);
  }

  private readMarker(): Marker | null {
    if (!existsSync(this.markerPath)) return null;
    try {
      const j = JSON.parse(readFileSync(this.markerPath, 'utf8')) as Partial<Marker>;
      return { at: String(j.at ?? 'unknown time'), module: String(j.module ?? 'unknown'), log: String(j.log ?? '') };
    } catch {
      return { at: 'unknown time', module: 'unknown', log: '' };
    }
  }
}
