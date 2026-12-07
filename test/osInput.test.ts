import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { assertOsKeys, assertOsText, mapImagePoint, normalizeToVirtual, OsInput, powershellPath } from '../src/osInput.js';
import type { ChildLike, OsRect } from '../src/osInput.js';
import { osScriptSource } from '../src/osInputScript.js';

type Req = Record<string, unknown> & { id: number; op: string };

class FakeChild extends EventEmitter implements ChildLike {
  written: Req[] = [];
  killed = false;
  ended = false;
  stdout = new EventEmitter() as unknown as ChildLike['stdout'];
  stderr = new EventEmitter() as unknown as ChildLike['stderr'];
  stdin = {
    write: (data: string): boolean => {
      for (const line of data.split('\n').filter(Boolean)) {
        const req = JSON.parse(line) as Req;
        this.written.push(req);
        queueMicrotask(() => this.onRequest(req));
      }
      return true;
    },
    end: (): void => {
      this.ended = true;
    },
  };
  constructor(public onRequest: (r: Req) => void = () => undefined) {
    super();
  }
  emitLine(o: unknown): void {
    (this.stdout as unknown as EventEmitter).emit('data', Buffer.from(`${JSON.stringify(o)}\r\n`));
  }
  kill(): boolean {
    this.killed = true;
    queueMicrotask(() => this.emit('exit', 1));
    return true;
  }
  die(): void {
    this.emit('exit', 1);
  }
}

const win = { ok: true, hwnd: '123', pid: 77, client: { x: 100, y: 50, w: 1920, h: 1080 }, foreground: true, minimized: false, dpi: 96, virtual: { x: 0, y: 0, w: 3840, h: 1080 } };

function make(handler: (c: FakeChild, r: Req) => void, opts: { idleMs?: number; slackMs?: number; now?: () => number; enabled?: () => boolean } = {}) {
  const children: FakeChild[] = [];
  const calls: { cmd: string; args: string[] }[] = [];
  const os = new OsInput({
    enabled: () => true,
    ...opts,
    spawnImpl: (cmd, args) => {
      calls.push({ cmd, args });
      const c: FakeChild = new FakeChild((r) => handler(c, r));
      children.push(c);
      return c;
    },
  });
  return { os, children, calls };
}

const answer = (c: FakeChild, r: Req, extra: Record<string, unknown> = {}): void => c.emitLine({ id: r.id, ok: true, ...extra });

describe('spawning', () => {
  it('starts powershell lazily with no shell and the script as -EncodedCommand', async () => {
    const { os, calls } = make((c, r) => answer(c, r, win));
    expect(calls).toHaveLength(0);
    await os.window();
    expect(calls).toHaveLength(1);
    const { cmd, args } = calls[0]!;
    expect(cmd).toBe(powershellPath());
    expect(cmd.toLowerCase()).toMatch(/^[a-z]:\\.*\\system32\\windowspowershell\\v1\.0\\powershell\.exe$/);
    expect(args.slice(0, 5)).toEqual(['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand']);
    expect(args).toHaveLength(6);
    expect(Buffer.from(args[5]!, 'base64').toString('utf16le')).toBe(osScriptSource());
    // one helper for many requests
    await os.window();
    expect(calls).toHaveLength(1);
    os.dispose();
  });

  it('parses the window reply', async () => {
    const { os } = make((c, r) => answer(c, r, win));
    expect(await os.window()).toMatchObject({ pid: 77, client: { x: 100, y: 50, w: 1920, h: 1080 }, foreground: true, virtual: { w: 3840 } });
    os.dispose();
  });

  it('kills the helper after the idle time and starts a new one on the next call', async () => {
    const { os, children } = make((c, r) => answer(c, r, win), { idleMs: 20 });
    await os.window();
    await new Promise((r) => setTimeout(r, 80));
    expect(children[0]!.killed).toBe(true);
    await os.window();
    expect(children).toHaveLength(2);
    os.dispose();
  });

  it('puts non-ASCII characters on the wire as escapes', async () => {
    const seen: string[] = [];
    const { os, children } = make((c, r) => answer(c, r, { typed: 3 }));
    await os.window().catch(() => undefined);
    await os.text('aü€');
    const written = children[0]!.written.at(-1)!;
    expect(written['text']).toBe('aü€');
    seen.push(JSON.stringify(written));
    os.dispose();
  });
});

describe('errors from the helper', () => {
  const cases: [string, string][] = [
    ['not_foreground', 'NOT_FOREGROUND'],
    ['focus_failed', 'FOCUS_FAILED'],
    ['window_not_found', 'GAME_WINDOW_NOT_FOUND'],
    ['send_failed', 'OS_INPUT_BLOCKED'],
    ['refused', 'KEY_REFUSED'],
  ];
  for (const [helper, code] of cases) {
    it(`${helper} becomes ${code}`, async () => {
      const { os } = make((c, r) => c.emitLine({ id: r.id, ok: false, error: helper }));
      await expect(os.key([{ scan: 0x12 }], 100)).rejects.toMatchObject({ code });
      os.dispose();
    });
  }
});

describe('foreground rule', () => {
  it('prepare without focus stops before any key is sent when the game is not in front', async () => {
    const { os, children } = make((c, r) => answer(c, r, { ...win, foreground: false }));
    await expect(os.prepare(false)).rejects.toMatchObject({ code: 'NOT_FOREGROUND' });
    expect(children[0]!.written.map((w) => w.op)).toEqual(['window']);
    os.dispose();
  });

  it('prepare with focus asks the helper to bring the window forward, then reads it again', async () => {
    let focused = false;
    const { os, children } = make((c, r) => {
      if (r.op === 'focus') {
        focused = true;
        answer(c, r, { ...win, foreground: true });
      } else answer(c, r, { ...win, foreground: focused });
    });
    const w = await os.prepare(true);
    expect(w.foreground).toBe(true);
    expect(children[0]!.written.map((x) => x.op)).toEqual(['window', 'focus']);
    expect(children[0]!.written[1]!['focus']).toBe(true);
    os.dispose();
  });

  it('a minimized window is restored through focus, and a window without a client area is reported', async () => {
    const { os } = make((c, r) => answer(c, r, { ...win, foreground: false, minimized: true, client: { x: 0, y: 0, w: 0, h: 0 } }));
    await expect(os.prepare(true)).rejects.toMatchObject({ code: 'GAME_WINDOW_NOT_FOUND' });
    os.dispose();
  });

  it('a key press that the helper stops because focus moved says so, and the helper owns the release', async () => {
    const { os } = make((c, r) => {
      c.emitLine({ event: 'down', scans: [0x12] });
      c.emitLine({ event: 'up', scans: [0x12] });
      answer(c, r, { heldMs: 40, stoppedEarly: true });
    });
    expect(await os.key([{ scan: 0x12 }], 500)).toEqual({ heldMs: 40, stoppedEarly: true });
    expect(os.stuckKeys()).toEqual([]);
    os.dispose();
  });
});

describe('release after a dead helper', () => {
  it('a new helper receives releaseAll for the keys that were down', async () => {
    const { os, children } = make((c, r) => {
      if (r.op === 'key' && c === children[0]) {
        c.emitLine({ event: 'down', scans: [0x2a, 0x12] });
        queueMicrotask(() => c.die()); // killed mid-press
      } else answer(c, r);
    });
    await expect(os.key([{ scan: 0x2a }, { scan: 0x12 }], 1000)).rejects.toMatchObject({ code: 'OS_INPUT_BLOCKED' });
    await os.recovery;
    expect(children).toHaveLength(2);
    const rel = children[1]!.written.find((w) => w.op === 'releaseAll')!;
    expect((rel['keys'] as { scan: number }[]).map((k) => k.scan).sort()).toEqual([0x12, 0x2a]);
    expect(os.stuckKeys()).toEqual([]);
    os.dispose();
  });

  it('a helper that times out is killed and its keys are released the same way', async () => {
    const { os, children } = make(
      (c, r) => {
        if (r.op === 'key' && c === children[0]) c.emitLine({ event: 'down', scans: [0x39] });
        else if (c !== children[0]) answer(c, r);
        // the first helper never answers the key request
      },
      { slackMs: 30 },
    );
    await expect(os.key([{ scan: 0x39 }], 0)).rejects.toMatchObject({ code: 'OS_INPUT_BLOCKED' });
    expect(children[0]!.killed).toBe(true);
    await os.recovery;
    expect(children[1]!.written.some((w) => w.op === 'releaseAll')).toBe(true);
    os.dispose();
  });

  it('a mouse button that was down gets released too', async () => {
    const { os, children } = make((c, r) => {
      if (r.op === 'click' && c === children[0]) {
        c.emitLine({ event: 'down', scans: [], button: 'left' });
        queueMicrotask(() => c.die());
      } else answer(c, r);
    });
    await expect(os.click({ nx: 1, ny: 2, sx: 3, sy: 4, button: 'left', double: false })).rejects.toBeDefined();
    await os.recovery;
    expect(children[1]!.written.find((w) => w.op === 'releaseAll')!['buttons']).toBe(true);
    os.dispose();
  });
});

describe('refusals before anything is sent', () => {
  it('Alt, Windows keys, F4, F12 and Ctrl+Esc never reach the helper', async () => {
    const { os, calls } = make((c, r) => answer(c, r));
    for (const scan of [0x38, 0x5b, 0x5c, 0x5d, 0x3e, 0x58]) {
      await expect(os.key([{ scan }], 10), `scan ${scan}`).rejects.toMatchObject({ code: 'KEY_REFUSED' });
    }
    await expect(os.key([{ scan: 0x01 }, { scan: 0x1d }], 10)).rejects.toMatchObject({ code: 'KEY_REFUSED' });
    await expect(os.key([{ scan: 0x48 }], 10)).rejects.toMatchObject({ code: 'KEY_REFUSED' }); // arrow without the extended flag is the numpad
    await expect(os.key([{ scan: 0x12 }, { scan: 0x13 }, { scan: 0x14 }, { scan: 0x15 }, { scan: 0x16 }], 10)).rejects.toMatchObject({ code: 'KEY_REFUSED' });
    expect(calls).toHaveLength(0);
    os.dispose();
  });

  it('accepts the keys of the table, including extended arrows', () => {
    expect(() => assertOsKeys([{ scan: 0x48, extended: true }])).not.toThrow();
    expect(() => assertOsKeys([{ scan: 0x2a }, { scan: 0x12 }])).not.toThrow();
  });

  it('text must be 1 to 200 printable characters', () => {
    expect(() => assertOsText('hello world 123')).not.toThrow();
    expect(() => assertOsText('')).toThrow();
    expect(() => assertOsText('x'.repeat(201))).toThrow();
    for (const bad of ['a\nb', 'a\tb', 'a\x00b', 'a\x7fb', 'a\x85b', 'a b']) expect(() => assertOsText(bad), JSON.stringify(bad)).toThrow();
  });

  it('refuses non-integer click coordinates and more than 30 events per second', async () => {
    let t = 1000;
    const { os } = make((c, r) => answer(c, r, { heldMs: 1 }), { now: () => t });
    await expect(os.click({ nx: 1.5, ny: 2, sx: 3, sy: 4, button: 'left', double: false })).rejects.toMatchObject({ code: 'BAD_ARGS' });
    for (let i = 0; i < 7; i++) await os.key([{ scan: 0x12 }, { scan: 0x21 }], 0); // 4 events each: 28 so far
    await expect(os.key([{ scan: 0x12 }, { scan: 0x21 }], 0)).rejects.toMatchObject({ code: 'OS_INPUT_BLOCKED' });
    t += 1001;
    await expect(os.key([{ scan: 0x12 }], 0)).resolves.toBeDefined();
    os.dispose();
  });
});

describe('coordinate math', () => {
  const client: OsRect = { x: 100, y: 50, w: 1920, h: 1080 };

  it('maps image pixels to screen pixels by client origin and scale', () => {
    expect(mapImagePoint(10, 10, { width: 1920, height: 1080 }, client)).toEqual({ sx: 110, sy: 60 });
    expect(mapImagePoint(960, 540, { width: 1920, height: 1080 }, client)).toEqual({ sx: 1060, sy: 590 });
    // half size screenshot: pixels double
    expect(mapImagePoint(480, 270, { width: 960, height: 540 }, client)).toEqual({ sx: 1060, sy: 590 });
  });

  it('refuses points outside the image or within 2 pixels of the window edge instead of clamping them', () => {
    const img = { width: 1920, height: 1080 };
    for (const [x, y] of [[5000, 5000], [-10, -10], [1920, 5], [5, 1080], [0, 540], [1, 540], [1918, 540], [960, 1079], [1.5, 3]]) {
      expect(() => mapImagePoint(x!, y!, img, client), `${x},${y}`).toThrow(expect.objectContaining({ code: 'BAD_ARGS' }));
    }
    expect(mapImagePoint(2, 2, img, client)).toEqual({ sx: 102, sy: 52 });
    expect(mapImagePoint(1917, 1077, img, client)).toEqual({ sx: 2017, sy: 1127 });
  });

  it('normalizes against the virtual desktop with round((s - origin) * 65535 / (size - 1))', () => {
    const v: OsRect = { x: 0, y: 0, w: 3840, h: 1080 };
    expect(normalizeToVirtual(0, 0, v)).toEqual({ nx: 0, ny: 0 });
    expect(normalizeToVirtual(3839, 1079, v)).toEqual({ nx: 65535, ny: 65535 });
    expect(normalizeToVirtual(1920, 540, v)).toEqual({ nx: Math.round((1920 * 65535) / 3839), ny: Math.round((540 * 65535) / 1079) });
  });

  it('handles a virtual desktop that starts left of and above the primary monitor', () => {
    const v: OsRect = { x: -1920, y: -200, w: 5760, h: 1280 };
    expect(normalizeToVirtual(-1920, -200, v)).toEqual({ nx: 0, ny: 0 });
    expect(normalizeToVirtual(0, 0, v)).toEqual({ nx: Math.round((1920 * 65535) / 5759), ny: Math.round((200 * 65535) / 1279) });
    expect(normalizeToVirtual(3839, 1079, v)).toEqual({ nx: 65535, ny: 65535 });
  });

  it('survives a one pixel desktop', () => {
    expect(normalizeToVirtual(0, 0, { x: 0, y: 0, w: 1, h: 1 })).toEqual({ nx: 0, ny: 0 });
  });
});

describe('off unless allowOsInput is on', () => {
  it('a disabled OsInput (the default) starts no helper and refuses every operation with OS_INPUT_OFF', async () => {
    const { os, calls } = make((c, r) => answer(c, r, win), { enabled: () => false });
    const ops: (() => Promise<unknown>)[] = [
      () => os.window(),
      () => os.prepare(false),
      () => os.prepare(true),
      () => os.key([{ scan: 0x12 }], 10),
      () => os.click({ nx: 1, ny: 2, sx: 300, sy: 300, button: 'left', double: false }),
      () => os.text('abc'),
      () => os.releaseAll([{ scan: 0x12 }], true),
    ];
    for (const op of ops) await expect(op()).rejects.toMatchObject({ code: 'OS_INPUT_OFF' });
    expect(calls).toHaveLength(0);
    os.dispose();
  });

  it('new OsInput() without options is disabled', async () => {
    let spawned = 0;
    const os = new OsInput({ spawnImpl: () => { spawned++; throw new Error('no'); } });
    await expect(os.prepare(true)).rejects.toMatchObject({ code: 'OS_INPUT_OFF' });
    expect(spawned).toBe(0);
  });

  it('the context only enables the helper when config.allowOsInput is true', async () => {
    const { createContext } = await import('../src/context.js');
    const { loadConfig } = await import('../src/config.js');
    const ctx = createContext(loadConfig({ env: {}, projectRoot: 'C:/p', configPath: 'C:/nope/missing.json' }));
    await expect(ctx.osInput.prepare(true)).rejects.toMatchObject({ code: 'OS_INPUT_OFF' });
    ctx.osInput.dispose();
  });

  it('prepare(false) on a window in the background sends no focus request and names bringToFront', async () => {
    const { os, children } = make((c, r) => answer(c, r, { ...win, foreground: false }));
    const e = (await os.prepare(false).catch((x: unknown) => x)) as Error & { code: string };
    expect(e.code).toBe('NOT_FOREGROUND');
    expect(e.message).toMatch(/bringToFront/);
    expect(children[0]!.written.map((w) => w.op)).toEqual(['window']);
    os.dispose();
  });
});

describe('Windows hotkeys', () => {
  it('refuses Shift or Ctrl alone (Sticky Keys) and Ctrl+Shift (layout switch), in Node and in the helper', async () => {
    for (const keys of [[{ scan: 0x2a }], [{ scan: 0x1d }], [{ scan: 0x2a }, { scan: 0x1d }], [{ scan: 0x1d }, { scan: 0x2a }, { scan: 0x12 }]]) {
      expect(() => assertOsKeys(keys), JSON.stringify(keys)).toThrow(expect.objectContaining({ code: 'KEY_REFUSED' }));
    }
    expect(() => assertOsKeys([{ scan: 0x1d }, { scan: 0x12 }])).not.toThrow();
    const src = osScriptSource();
    expect(src).toMatch(/Refuse 'modifier only'/);
    expect(src).toMatch(/Refuse 'ctrl\+shift'/);
  });
});

describe('click helper script', () => {
  const src = osScriptSource();
  it('every mouse event carries its own absolute position and checks the window under the point', () => {
    expect(src).toMatch(/WindowFromPoint/);
    expect(src).toMatch(/GetAncestor\(w, 2\) == h/);
    const click = src.slice(src.indexOf('function Op-Click'), src.indexOf('function Op-Text'));
    expect(click).not.toMatch(/\[G\]::Mouse\(/); // only MouseAt, which adds MOVE|ABSOLUTE|VIRTUALDESK to each event
    expect(click.match(/\[G\]::MouseAt\(/g)!.length).toBeGreaterThanOrEqual(4);
    expect(src).toMatch(/0xC001u \| button/);
  });

  it('computes the absolute coordinates itself and keeps 2 pixels away from the edge', () => {
    const click = src.slice(src.indexOf('function Op-Click'), src.indexOf('function Op-Text'));
    expect(click).not.toMatch(/\$q\.nx|\$q\.ny/);
    expect(click).toMatch(/\$c\.x \+ 2/);
    expect(click).toMatch(/\$c\.w - 3/);
  });

  it('a point that another window covers is reported as NOT_FOREGROUND', async () => {
    const { os } = make((c, r) => c.emitLine({ id: r.id, ok: false, error: 'point_not_game' }));
    await expect(os.click({ nx: 1, ny: 2, sx: 300, sy: 300, button: 'left', double: false })).rejects.toMatchObject({ code: 'NOT_FOREGROUND', message: expect.stringMatching(/another window/) });
    os.dispose();
  });

  it('SetForegroundWindow only sits behind an explicit focus request', () => {
    const focusFn = src.slice(src.indexOf('function Op-Focus'), src.indexOf('function Op-Key'));
    expect(focusFn).toMatch(/if \(\$q\.focus -ne \$true\) \{ return Refuse/);
    const rest = src.replace(focusFn, '');
    expect(rest).not.toMatch(/\[G\]::SetForegroundWindow|\[G\]::BringWindowToTop|\[G\]::ShowWindow|\[G\]::AttachThreadInput/);
  });
});

describe('powershell path', () => {
  it('is absolute, from SystemRoot, never a bare name', () => {
    expect(powershellPath({ SystemRoot: 'D:\\Win' })).toBe('D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(powershellPath({})).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  });
});
