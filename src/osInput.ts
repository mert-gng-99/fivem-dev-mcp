// OS-level keyboard and mouse input for the FiveM window, through one persistent PowerShell child.
//
// Protocol, JSON lines on stdin and stdout:
//   request  { id, op: 'window' | 'focus' | 'key' | 'click' | 'text' | 'releaseAll', ... }
//   reply    { id, ok, error?, ... }   error: not_foreground, focus_failed, window_not_found, send_failed, refused
//   notice   { event: 'down' | 'up', scans: [...], button? }   sent around every press so a dead child can be cleaned up
// Arguments never go into a shell string: the helper is started with -EncodedCommand and everything else is JSON on stdin.
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { win32 } from 'node:path';
import { FivemMcpError } from './errors.js';
import { encodedOsScript, OS_ALLOWED, OS_REFUSED_SCANS } from './osInputScript.js';

export interface OsRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface OsWindow {
  hwnd: string;
  pid: number;
  /** Client area in screen pixels. */
  client: OsRect;
  foreground: boolean;
  minimized: boolean;
  dpi: number;
  /** The virtual desktop (all monitors) in screen pixels. */
  virtual: OsRect;
}

export interface OsKey {
  scan: number;
  extended?: boolean;
}

// ---------------------------------------------------------------------------
// Pure helpers: validation and coordinate math
// ---------------------------------------------------------------------------

export const OS_LIMITS = { holdMs: 2000, keys: 4, text: 200, eventsPerSecond: 30 } as const;

const ALLOWED_TAGS = new Set(OS_ALLOWED.map((k) => `${k.scan}:${k.ext ? 1 : 0}`));

/** Throws KEY_REFUSED unless every key is on the OS allowlist and the combination is not a system shortcut. */
export function assertOsKeys(keys: readonly OsKey[]): void {
  if (keys.length < 1 || keys.length > OS_LIMITS.keys) throw new FivemMcpError('KEY_REFUSED', `1 to ${OS_LIMITS.keys} keys per press`);
  for (const k of keys) {
    if (!Number.isInteger(k.scan) || OS_REFUSED_SCANS.includes(k.scan) || !ALLOWED_TAGS.has(`${k.scan}:${k.extended ? 1 : 0}`)) {
      throw new FivemMcpError('KEY_REFUSED', `scancode ${String(k.scan).slice(0, 12)} is not allowed for OS input (Alt, Windows keys, F4 and F12 are never sent)`);
    }
  }
  if (keys.some((k) => k.scan === 0x1d) && keys.some((k) => k.scan === 0x01)) {
    throw new FivemMcpError('KEY_REFUSED', 'Ctrl+Esc (and Ctrl+Shift+Esc) are system shortcuts: refused');
  }
  // Shift alone (five times opens the Sticky Keys dialog) and Ctrl+Shift (switches the keyboard layout on many PCs)
  // are Windows hotkeys, not game keys.
  if (keys.every((k) => OS_MODIFIER_SCANS.includes(k.scan))) {
    throw new FivemMcpError('KEY_REFUSED', 'a press of only Shift or Ctrl is a Windows hotkey (Sticky Keys): press it with another key, or use the control path');
  }
  if (keys.some((k) => k.scan === 0x1d) && keys.some((k) => k.scan === 0x2a)) {
    throw new FivemMcpError('KEY_REFUSED', 'Ctrl+Shift switches the Windows keyboard layout: refused on the OS path');
  }
}

/** Left Shift and left Ctrl. */
export const OS_MODIFIER_SCANS: readonly number[] = [0x2a, 0x1d];

/** Printable characters only: no controls, no DEL, no C1 controls. */
export function assertOsText(text: string): void {
  if (text.length < 1 || text.length > OS_LIMITS.text) throw new FivemMcpError('BAD_ARGS', `OS text must be 1 to ${OS_LIMITS.text} characters`);
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f) || cp === 0x2028 || cp === 0x2029) {
      throw new FivemMcpError('BAD_ARGS', 'OS text may only hold printable characters (no control characters or line breaks)');
    }
  }
}

/** Pixels kept clear of the client edge: a click there could land on the window border or a window next to it. */
export const OS_CLICK_INSET = 2;

/**
 * Screenshot pixel to screen pixel: clientOrigin + px * clientSize / imageSize. A point outside the image, or within
 * OS_CLICK_INSET pixels of the client edge, is refused with BAD_ARGS instead of being moved to the edge.
 */
export function mapImagePoint(px: number, py: number, image: { width: number; height: number }, client: OsRect): { sx: number; sy: number } {
  if (!Number.isInteger(px) || !Number.isInteger(py) || px < 0 || py < 0 || px >= image.width || py >= image.height) {
    throw new FivemMcpError('BAD_ARGS', `x,y is outside the ${image.width}x${image.height} image`);
  }
  const sx = client.x + Math.floor((px * client.w) / image.width);
  const sy = client.y + Math.floor((py * client.h) / image.height);
  const i = OS_CLICK_INSET;
  if (sx < client.x + i || sy < client.y + i || sx > client.x + client.w - 1 - i || sy > client.y + client.h - 1 - i) {
    throw new FivemMcpError('BAD_ARGS', `x,y is within ${i} pixels of the game window edge: refused so the click cannot land outside the game`);
  }
  return { sx, sy };
}

/** Screen pixel to the 0..65535 range MOUSEEVENTF_ABSOLUTE|MOUSEEVENTF_VIRTUALDESK wants: round((s - origin) * 65535 / (size - 1)). */
export function normalizeToVirtual(sx: number, sy: number, virtual: OsRect): { nx: number; ny: number } {
  return {
    nx: Math.round(((sx - virtual.x) * 65535) / Math.max(1, virtual.w - 1)),
    ny: Math.round(((sy - virtual.y) * 65535) / Math.max(1, virtual.h - 1)),
  };
}

// ---------------------------------------------------------------------------
// Child process
// ---------------------------------------------------------------------------

/** What OsInput needs from a child process (the real ChildProcess, or a test fake). */
export interface ChildLike {
  stdin: { write(data: string): unknown; end(): unknown };
  stdout: { on(event: 'data', cb: (chunk: Buffer | string) => void): unknown };
  stderr?: { on(event: 'data', cb: (chunk: Buffer | string) => void): unknown } | null;
  on(event: 'exit' | 'error' | 'close', cb: (...a: unknown[]) => void): unknown;
  kill(): unknown;
}

export type SpawnFn = (command: string, args: string[]) => ChildLike;

/**
 * Full path of Windows PowerShell. A bare "powershell.exe" is looked up in the current directory first, where a
 * planted file could run instead.
 */
export function powershellPath(env: NodeJS.ProcessEnv = process.env): string {
  const root = env['SystemRoot'] ?? env['SYSTEMROOT'] ?? env['windir'] ?? env['WINDIR'] ?? 'C:\\Windows';
  return win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

const defaultSpawn: SpawnFn = (command, args) =>
  spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false, cwd: tmpdir() }) as unknown as ChildLike;

export interface OsInputOptions {
  /**
   * Whether OS input is allowed at all (the allowOsInput config flag). While it returns false no helper is started and
   * every operation fails with OS_INPUT_OFF. Default: always false.
   */
  enabled?: () => boolean;
  spawnImpl?: SpawnFn;
  /** The child is killed after this long without requests. Default 60000. */
  idleMs?: number;
  /** Extra time on top of an operation's own duration. The first call also compiles the helper. Default 20000. */
  slackMs?: number;
  /** Test hook for the events-per-second limiter. */
  now?: () => number;
}

interface PendingReq {
  resolve: (r: Record<string, unknown>) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const ERROR_CODES: Record<string, 'NOT_FOREGROUND' | 'FOCUS_FAILED' | 'GAME_WINDOW_NOT_FOUND' | 'OS_INPUT_BLOCKED' | 'KEY_REFUSED'> = {
  not_foreground: 'NOT_FOREGROUND',
  focus_failed: 'FOCUS_FAILED',
  window_not_found: 'GAME_WINDOW_NOT_FOUND',
  send_failed: 'OS_INPUT_BLOCKED',
  refused: 'KEY_REFUSED',
  point_not_game: 'NOT_FOREGROUND',
};

const ERROR_TEXT: Record<string, string> = {
  not_foreground: 'the FiveM window is not in front, so nothing was sent',
  focus_failed: 'Windows would not bring the FiveM window to the front',
  window_not_found: 'no FiveM game window was found (process FiveM_*_GTAProcess with a window)',
  send_failed: 'Windows refused the input (SendInput returned 0: the game may run as administrator, or the desktop is locked)',
  refused: 'the input helper refused the request',
  point_not_game: 'another window is under the click point, so no button event was sent',
};

const liveInstances = new Set<OsInput>();
let exitHookInstalled = false;

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => {
    for (const o of liveInstances) o.shutdownSync();
  });
}

export class OsInput {
  private readonly enabled: () => boolean;
  private readonly spawnImpl: SpawnFn;
  private readonly idleMs: number;
  private readonly slackMs: number;
  private readonly now: () => number;
  private child: ChildLike | undefined;
  private buf = '';
  private nextId = 1;
  private readonly pending = new Map<number, PendingReq>();
  private readonly downScans = new Map<string, OsKey>();
  private mouseDown = false;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private sentAt: number[] = [];
  /** Settles when the cleanup after a child death is done. For tests. */
  recovery: Promise<void> = Promise.resolve();

  constructor(opts: OsInputOptions = {}) {
    this.enabled = opts.enabled ?? (() => false);
    this.spawnImpl = opts.spawnImpl ?? defaultSpawn;
    this.idleMs = opts.idleMs ?? 60000;
    this.slackMs = opts.slackMs ?? 20000;
    this.now = opts.now ?? Date.now;
  }

  // ----- operations

  async window(): Promise<OsWindow> {
    return parseWindow(await this.request({ op: 'window' }, 0));
  }

  /**
   * Brings the game window forward (restores it when minimized). Never sends an Alt key. Only called by prepare(true),
   * which the tools only do for a call with via "os" and bringToFront true while allowOsInput is on.
   */
  private async focus(): Promise<OsWindow> {
    return parseWindow(await this.request({ op: 'focus', focus: true }, 1000));
  }

  /**
   * The window when it is in front. With `bringToFront` it is brought forward first; without it a window in the
   * background is NOT_FOREGROUND and nothing is sent. `broughtForward` tells whether this call had to bring it forward.
   */
  async prepare(bringToFront: boolean): Promise<OsWindow & { broughtForward: boolean }> {
    const w = await this.window();
    if (w.foreground && !w.minimized) {
      assertUsableWindow(w);
      return { ...w, broughtForward: false };
    }
    if (bringToFront !== true) {
      throw new FivemMcpError(
        'NOT_FOREGROUND',
        `${ERROR_TEXT['not_foreground']!}. OS input only works while the game is the active window. Pass bringToFront true to let the tool bring it forward (it then takes over your screen), or use a background path`,
      );
    }
    const f = await this.focus();
    assertUsableWindow(f);
    return { ...f, broughtForward: true };
  }

  /** Presses the keys together, holds them (checking the foreground every 20 ms) and releases them in finally. */
  async key(keys: readonly OsKey[], holdMs: number): Promise<{ heldMs: number; stoppedEarly: boolean }> {
    assertOsKeys(keys);
    const hold = Math.min(Math.max(Math.floor(holdMs), 0), OS_LIMITS.holdMs);
    this.takeEvents(keys.length * 2);
    const r = await this.request({ op: 'key', keys: keys.map((k) => ({ scan: k.scan, ext: k.extended === true })), holdMs: hold }, hold);
    return { heldMs: Number(r['heldMs'] ?? 0), stoppedEarly: r['stoppedEarly'] === true };
  }

  /**
   * A click at a screen point computed by mapImagePoint. The helper reads the window again, refuses a point outside the
   * client area (inset by OS_CLICK_INSET), computes the absolute coordinates itself and sends every mouse event with
   * its own position after checking that the game window is the one under the point. nx, ny are only informative.
   */
  async click(a: { nx: number; ny: number; sx: number; sy: number; button: 'left' | 'right'; double: boolean }): Promise<void> {
    for (const n of [a.nx, a.ny, a.sx, a.sy]) if (!Number.isInteger(n)) throw new FivemMcpError('BAD_ARGS', 'click coordinates must be integers');
    if (a.button !== 'left' && a.button !== 'right') throw new FivemMcpError('BAD_ARGS', 'button must be left or right');
    this.takeEvents(a.double ? 5 : 3);
    await this.request({ op: 'click', nx: a.nx, ny: a.ny, sx: a.sx, sy: a.sy, button: a.button, double: a.double }, a.double ? 200 : 100);
  }

  async text(text: string): Promise<{ typed: number }> {
    assertOsText(text);
    const r = await this.request({ op: 'text', text }, text.length * 20);
    return { typed: Number(r['typed'] ?? 0) };
  }

  async releaseAll(keys: readonly OsKey[] = [...this.downScans.values()], buttons = this.mouseDown): Promise<void> {
    await this.request({ op: 'releaseAll', keys: keys.map((k) => ({ scan: k.scan, ext: k.extended === true })), buttons }, 0);
    this.downScans.clear();
    this.mouseDown = false;
  }

  /** Keys the helper reported as pressed and not yet released. */
  stuckKeys(): OsKey[] {
    return [...this.downScans.values()];
  }

  dispose(): void {
    this.shutdownSync();
    liveInstances.delete(this);
  }

  // ----- plumbing

  /** At most 30 key and click events per second: waits are not worth it, a faster caller is a bug. */
  private takeEvents(n: number): void {
    const t = this.now();
    this.sentAt = this.sentAt.filter((s) => t - s < 1000);
    if (this.sentAt.length + n > OS_LIMITS.eventsPerSecond) {
      throw new FivemMcpError('OS_INPUT_BLOCKED', `more than ${OS_LIMITS.eventsPerSecond} OS input events per second: slow down`);
    }
    for (let i = 0; i < n; i++) this.sentAt.push(t);
  }

  private ensureChild(): ChildLike {
    if (this.child) return this.child;
    const child = this.spawnImpl(powershellPath(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodedOsScript()]);
    this.child = child;
    this.buf = '';
    liveInstances.add(this);
    installExitHook();
    child.stdout.on('data', (c) => this.onData(child, String(c)));
    child.stderr?.on('data', () => undefined);
    const gone = (): void => this.onGone(child);
    child.on('exit', gone);
    child.on('error', gone);
    child.on('close', gone);
    return child;
  }

  private onData(child: ChildLike, chunk: string): void {
    if (child !== this.child) return;
    this.buf += chunk;
    if (this.buf.length > 1_000_000) this.buf = '';
    let nl: number;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (line.startsWith('{')) this.onLine(line);
    }
  }

  private onLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof msg['event'] === 'string') {
      const scans = Array.isArray(msg['scans']) ? (msg['scans'] as unknown[]).filter((s): s is number => typeof s === 'number') : [];
      if (msg['event'] === 'down') {
        for (const s of scans) this.downScans.set(String(s), { scan: s, extended: s === 0x48 || s === 0x50 || s === 0x4b || s === 0x4d });
        if (typeof msg['button'] === 'string') this.mouseDown = true;
      } else if (msg['event'] === 'up') {
        for (const s of scans) this.downScans.delete(String(s));
        this.mouseDown = false;
      }
      return;
    }
    const id = msg['id'];
    if (typeof id !== 'number') return;
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    clearTimeout(p.timer);
    p.resolve(msg);
  }

  private onGone(child: ChildLike): void {
    if (child !== this.child) return;
    this.child = undefined;
    clearTimeout(this.idleTimer);
    const err = new FivemMcpError('OS_INPUT_BLOCKED', 'the OS input helper stopped');
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pending.delete(id);
    }
    // A key held down when the helper died stays down in Windows: a new helper sends the key-ups.
    if (this.downScans.size > 0 || this.mouseDown) this.recovery = this.recover();
  }

  private async recover(): Promise<void> {
    const keys = [...this.downScans.values()];
    const buttons = this.mouseDown;
    try {
      await this.request({ op: 'releaseAll', keys: keys.map((k) => ({ scan: k.scan, ext: k.extended === true })), buttons }, 0);
      this.downScans.clear();
      this.mouseDown = false;
    } catch {
      // The next request retries through stuckKeys().
    }
  }

  private request(body: Record<string, unknown>, holdMs: number): Promise<Record<string, unknown>> {
    // The release of keys a live helper pressed is always allowed; everything else needs the flag.
    if (!this.enabled() && !(body['op'] === 'releaseAll' && this.child)) {
      return Promise.reject(new FivemMcpError('OS_INPUT_OFF', 'OS input is off (allowOsInput is not set): nothing was sent and no helper was started'));
    }
    const child = this.ensureChild();
    const id = this.nextId++;
    clearTimeout(this.idleTimer);
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new FivemMcpError('OS_INPUT_BLOCKED', `the OS input helper did not answer ${String(body['op'])} in time`));
        // A stuck helper may hold keys: killing it starts the cleanup in onGone.
        this.killChild(child);
      }, holdMs + this.slackMs);
      this.pending.set(id, {
        resolve: (r) => {
          this.armIdle();
          if (r['ok'] === false) {
            const key = typeof r['error'] === 'string' ? r['error'] : 'send_failed';
            const code = ERROR_CODES[key] ?? 'OS_INPUT_BLOCKED';
            const detail = typeof r['detail'] === 'string' ? ` (${r['detail'].slice(0, 120)})` : '';
            reject(new FivemMcpError(code, `${ERROR_TEXT[key] ?? 'the OS input helper failed'}${detail}`));
          } else resolve(r);
        },
        reject,
        timer,
      });
      try {
        // Non-ASCII goes out as \uXXXX so the console code page of the helper cannot change it.
        const line = JSON.stringify({ id, ...body }).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
        child.stdin.write(`${line}\n`);
      } catch {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new FivemMcpError('OS_INPUT_BLOCKED', 'could not write to the OS input helper'));
      }
    });
  }

  private armIdle(): void {
    clearTimeout(this.idleTimer);
    if (this.pending.size > 0 || !this.child) return;
    const child = this.child;
    this.idleTimer = setTimeout(() => {
      if (this.pending.size === 0) this.killChild(child);
    }, this.idleMs);
    (this.idleTimer as { unref?: () => void }).unref?.();
  }

  private killChild(child: ChildLike): void {
    try {
      child.kill();
    } catch {
      // already gone
    }
  }

  /** Process exit: ask the helper to finish (stdin closes, it releases keys in its finally blocks) and stop it when idle. */
  shutdownSync(): void {
    const child = this.child;
    if (!child) return;
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    if (this.pending.size === 0 && this.downScans.size === 0 && !this.mouseDown) this.killChild(child);
  }
}

function parseWindow(r: Record<string, unknown>): OsWindow {
  const rect = (v: unknown): OsRect => {
    const o = (typeof v === 'object' && v !== null ? v : {}) as Record<string, unknown>;
    return { x: Number(o['x'] ?? 0), y: Number(o['y'] ?? 0), w: Number(o['w'] ?? 0), h: Number(o['h'] ?? 0) };
  };
  const w: OsWindow = {
    hwnd: String(r['hwnd'] ?? ''),
    pid: Number(r['pid'] ?? 0),
    client: rect(r['client']),
    foreground: r['foreground'] === true,
    minimized: r['minimized'] === true,
    dpi: Number(r['dpi'] ?? 96),
    virtual: rect(r['virtual']),
  };
  return w;
}

/** Throws unless the window has a client area to aim at (a minimized window has none). */
export function assertUsableWindow(w: OsWindow): void {
  if (w.client.w <= 0 || w.client.h <= 0 || w.virtual.w <= 0 || w.virtual.h <= 0) {
    throw new FivemMcpError('GAME_WINDOW_NOT_FOUND', 'the FiveM window has no usable client area (minimized?)');
  }
}
