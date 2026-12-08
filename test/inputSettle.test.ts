// R1: the short settle of input tools. A plain action ends 700 ms after the press when the bridge ring and the client log
// both answer. Everything that waits for a result (expect, diffPlayer, screenshot), a resource with server JS, a ring that
// is not proven live and a bridge without a client log keep the old waits. An error that a slow handler prints after the
// short window must reach the late ledger.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BridgeClient } from '../src/bridge.js';
import { ClientLogTail } from '../src/clientLog.js';
import type { AppContext } from '../src/context.js';
import { EventHub } from '../src/events.js';
import type { HubEvent } from '../src/events.js';
import { collectLate, runInToolCall, takeLate } from '../src/lateErrors.js';
import { ServerLogTail } from '../src/serverLog.js';
import type { BridgeEvent, BridgeEventsResponse, Cursor } from '../src/types.js';
import { runVerified, SHORT_SETTLE_MS } from '../src/verify.js';
import type { ActionReport, UiFrame } from '../src/verify.js';

let seq = 0;
const ev = (text: string, over: Partial<HubEvent> = {}): HubEvent => ({ source: 'server', seq: ++seq, ts: 1, level: 'info', text, via: 'fxserver.log', ...over });

class FakeHub {
  all: HubEvent[] = [];
  bridge = true;
  client: 'file' | 'devcon' | 'none' = 'file';
  mark = async (): Promise<Cursor> => ({ v: 1, bridge: this.all.length });
  read = async (token: Cursor | string | undefined): Promise<unknown> => {
    const from = typeof token === 'object' && typeof token.bridge === 'number' ? token.bridge : 0;
    return { events: this.all.slice(from), next: 'tok', cursor: { v: 1, bridge: this.all.length }, hasMore: false, skipped: 0, notes: [], channels: { server: true, client: this.client, bridge: this.bridge } };
  };
}

function rig(resources?: Record<string, unknown>): { ctx: AppContext; hub: FakeHub } {
  const hub = new FakeHub();
  const ctx = {
    config: { bridgeToken: undefined, rconPassword: undefined },
    hub,
    resources: resources ?? { resolveLocation: async () => ({ exists: false }) },
    bridge: { player: async () => ({ ok: true, action: 'get', data: {} }) },
  } as unknown as AppContext;
  return { ctx, hub };
}

const delivered = (over: Partial<ActionReport> = {}): ActionReport => ({ delivered: true, via: 'control', details: { key: 'E' }, ...over });
const noNui = { frameSummary: async (): Promise<UiFrame[]> => { throw new Error('no nui') }, nuiFocus: async (): Promise<boolean | undefined> => undefined };

/** Runs a verified action under fake timers and tells when it finished. */
async function timeIt(ctx: AppContext, opts: Parameters<typeof runVerified>[1], action: () => Promise<ActionReport>, pollMs = 100): Promise<{ doneAt: number; text: string }> {
  vi.useFakeTimers();
  const t0 = Date.now();
  let doneAt = -1;
  let text = '';
  const p = runVerified(ctx, opts, action, { pollMs, ...noNui }).then((o) => {
    doneAt = Date.now() - t0;
    text = o.text;
  });
  for (let i = 0; i < 400 && doneAt < 0; i++) await vi.advanceTimersByTimeAsync(50);
  await p;
  return { doneAt, text };
}

afterEach(() => vi.useRealTimers());

describe('short settle', () => {
  it('a plain action with a live ring and client log ends after 700 ms and says so', async () => {
    const { ctx } = rig();
    const r = await timeIt(ctx, {}, async () => delivered());
    expect(r.doneAt).toBeGreaterThanOrEqual(SHORT_SETTLE_MS);
    expect(r.doneAt).toBeLessThan(1100);
    expect(r.text).toMatch(/"settleRule": "short"/);
    expect(r.text).toMatch(/"settleMs": 700/);
    expect(r.text).toMatch(/note: short settle \(700 ms\)/);
    expect(r.text).toMatch(/LATE ERRORS/);
  });

  it('the old 2000 ms wait stays for expect, diffPlayer and screenshot', async () => {
    for (const opts of [{ expect: 'never' }, { diffPlayer: true }, { screenshot: true }]) {
      const { ctx } = rig();
      const r = await timeIt(ctx, opts, async () => delivered());
      expect(r.doneAt, JSON.stringify(opts)).toBeGreaterThanOrEqual(2000);
      expect(r.text, JSON.stringify(opts)).not.toMatch(/settleRule/);
    }
  });

  it('an explicit settleMs is kept', async () => {
    const { ctx } = rig();
    const r = await timeIt(ctx, { settleMs: 1500 }, async () => delivered());
    expect(r.doneAt).toBeGreaterThanOrEqual(1500);
    expect(r.text).not.toMatch(/settleRule/);
  });

  it('without a client log, or without the bridge ring, the old waits stay', async () => {
    const a = rig();
    a.hub.client = 'none';
    const noClient = await timeIt(a.ctx, {}, async () => delivered());
    expect(noClient.doneAt).toBeGreaterThanOrEqual(2000);
    expect(noClient.text).not.toMatch(/settleRule/);
    const b = rig();
    b.hub.bridge = false;
    const noRing = await timeIt(b.ctx, {}, async () => delivered());
    expect(noRing.doneAt).toBeGreaterThanOrEqual(6000);
  });

  it('a resource with server JS keeps its full wait (stderr of node reaches only fxserver.log)', async () => {
    const manifest = { serverScripts: ['server/main.js'], sharedScripts: [], clientScripts: [], dependencies: [], parseError: undefined };
    const info = { name: 'jsres', manifest };
    const { ctx } = rig({ find: async () => ({ primary: info, all: [info] }), list: async () => [] } as never);
    const r = await timeIt(ctx, { resource: 'jsres' }, async () => delivered());
    expect(r.doneAt).toBeGreaterThanOrEqual(2000);
    expect(r.text).not.toMatch(/settleRule/);
    // The same resource with Lua only gets the short window.
    const lua = { name: 'luares', manifest: { ...manifest, serverScripts: ['server/main.lua'] } };
    const b = rig({ find: async () => ({ primary: lua, all: [lua] }), list: async () => [] } as never);
    const short = await timeIt(b.ctx, { resource: 'luares' }, async () => delivered());
    expect(short.doneAt).toBeLessThan(1100);
    expect(short.text).toMatch(/"settleRule": "short"/);
  });

  it('an action that should leave an audit line but did not: the full 2000 ms wait runs and says why', async () => {
    const { ctx, hub } = rig();
    const r = await timeIt(ctx, {}, async () => delivered({ auditExpected: true }));
    expect(r.doneAt).toBeGreaterThanOrEqual(2000);
    expect(r.text).toMatch(/did not show the audit line/);
    expect(r.text).not.toMatch(/"settleRule"/);
    // With the line the short window holds.
    const again = rig();
    const ok = await timeIt(again.ctx, {}, async () => {
      again.hub.all.push(ev('input control 38 100ms player 1', { source: 'bridge', via: 'bridge' }));
      return delivered({ auditExpected: true });
    });
    expect(ok.doneAt).toBeLessThan(1100);
    expect(ok.text).toMatch(/"settleRule": "short"/);
    void hub;
  });

  it('a client log that stops answering during the short window switches to the full wait', async () => {
    const { ctx, hub } = rig();
    vi.useFakeTimers();
    const t0 = Date.now();
    let doneAt = -1;
    let text = '';
    const p = runVerified(ctx, {}, async () => delivered(), { pollMs: 100, ...noNui }).then((o) => {
      doneAt = Date.now() - t0;
      text = o.text;
    });
    await vi.advanceTimersByTimeAsync(200);
    hub.client = 'none';
    for (let i = 0; i < 200 && doneAt < 0; i++) await vi.advanceTimersByTimeAsync(50);
    await p;
    expect(doneAt).toBeGreaterThanOrEqual(2000);
    expect(text).not.toMatch(/"settleRule"/);
    expect(text).toMatch(/stopped answering during the short settle/);
    expect(text.split('\n')[0]).toBe('RESULT OK via control');
  });

  it('a line of the resource under test still extends the short window', async () => {
    const { ctx, hub } = rig();
    vi.useFakeTimers();
    const t0 = Date.now();
    let doneAt = -1;
    const p = runVerified(ctx, {}, async () => delivered(), { pollMs: 100, ...noNui }).then(() => {
      doneAt = Date.now() - t0;
    });
    await vi.advanceTimersByTimeAsync(600);
    hub.all.push(ev('[myres] still working'));
    for (let i = 0; i < 100 && doneAt < 0; i++) await vi.advanceTimersByTimeAsync(50);
    await p;
    expect(doneAt).toBeGreaterThanOrEqual(1100);
    expect(doneAt).toBeLessThanOrEqual(1400);
  });
});

// A real hub over files and a fake bridge ring: the failing handler prints 1.5 s after the key press.
describe('error 1.5 s after a key press', () => {
  let dir: string;
  let bridgeEvents: { ev: BridgeEvent; visibleAt: number }[] = [];
  let ctx: AppContext;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'fdm-late15-'));
    const log = join(dir, 'fxserver.log');
    writeFileSync(log, '[           resources] Started resource old\n');
    const clientDir = join(dir, 'clogs');
    mkdirSync(clientDir);
    writeFileSync(join(clientDir, 'CitizenFX_log_2026-12-06T120000.log'), '[    1234] [b3570_GTAProce]             MainThrd/ boot\n');
    bridgeEvents = [];
    const bridge = {
      events: async (since?: number, limit = 500): Promise<BridgeEventsResponse> => {
        const now = Date.now();
        const all = bridgeEvents.filter((e) => e.visibleAt <= now).map((e) => e.ev);
        const evs = since ? all.filter((e) => e.seq >= since).slice(0, limit) : all.slice(-limit);
        return { ok: true, events: evs, next: evs.length ? evs.at(-1)!.seq + 1 : since ? since : all.length + 1, dropped: 0 };
      },
      player: async () => ({ ok: true, action: 'get', data: {} }),
    } as unknown as BridgeClient;
    const serverLog = new ServerLogTail({ logPath: log });
    const clientLog = new ClientLogTail({ logDir: clientDir });
    ctx = {
      config: { bridgeToken: 'token-123456', rconPassword: undefined },
      serverLog,
      clientLog,
      bridge,
      hub: new EventHub({ serverLog, clientLog, bridge }),
      resources: { resolveLocation: async () => ({ exists: false }) },
    } as unknown as AppContext;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const push = (text: string, level: 'info' | 'error', delayMs: number, channel = 'script:myres'): void => {
    const e: BridgeEvent = { seq: bridgeEvents.length + 1, ts: Date.now() + delayMs, kind: 'console', level, text, channel };
    bridgeEvents.push({ ev: e, visibleAt: Date.now() + delayMs });
  };

  it('is OK with the short settle, says so, and the next call shows the error under the late ledger', async () => {
    const out = await runInToolCall('press_key', () =>
      runVerified(ctx, { resource: 'myres' }, async () => {
        push('input control 38 100ms player 1', 'info', 0, 'mcp_bridge');
        // The handler waits and then fails, long after the short window.
        push('SCRIPT ERROR: @myres/client/main.lua:21: attempt to index a nil value', 'error', 1500);
        return delivered({ auditExpected: true });
      }, { ...noNui, pollMs: 50 }),
    );
    expect(out.status).toBe('OK');
    expect(out.errorCount).toBe(0);
    expect(out.text).toMatch(/"settleRule": "short"/);
    expect(out.text).toMatch(/short settle \(700 ms\)/);
    // The head line itself says the window was short: an OK here is not a full one.
    expect(out.text.split('\n')[0]).toMatch(/^RESULT OK via control \(short window \d+ ms, later errors show under LATE ERRORS\)$/);
    // The error arrives later: the ledger collects it for the next verifying call.
    await new Promise((r) => setTimeout(r, 1000));
    await collectLate(ctx);
    const late = takeLate(ctx);
    expect(late).toHaveLength(1);
    expect(late[0]!.total).toBe(1);
    expect(late[0]!.errors[0]!.text).toMatch(/attempt to index a nil value/);
    expect(late[0]!.label).toMatch(/press_key/);
  }, 15000);

  it('with expect matched before the error the OK says the window was cut, and the ledger has the error', async () => {
    const out = await runInToolCall('press_key', () =>
      runVerified(ctx, { resource: 'myres', expect: 'MARK trapkey down' }, async () => {
        push('input command +trapkey player 1', 'info', 0, 'mcp_bridge');
        push('MARK trapkey down', 'info', 100);
        push('SCRIPT ERROR: @myres/client/main.lua:30: late handler error', 'error', 1500);
        return delivered({ via: 'command', auditExpected: true });
      }, { ...noNui, pollMs: 50 }),
    );
    expect(out.status).toBe('OK');
    expect(out.expectMatched).toBe(true);
    expect(out.text.split('\n')[0]).toMatch(/^RESULT OK via command \(short window \d+ ms, later errors show under LATE ERRORS\)$/);
    expect(out.text).toMatch(/"settleRule": "expect"/);
    expect(out.text).toMatch(/note: the window ended 300 ms after the expect line/);
    await new Promise((r) => setTimeout(r, 1200));
    await collectLate(ctx);
    const late = takeLate(ctx);
    expect(late).toHaveLength(1);
    expect(late[0]!.errors[0]!.text).toMatch(/late handler error/);
  }, 15000);

  it('the same error inside the short window is caught by the result itself', async () => {
    const out = await runVerified(ctx, { resource: 'myres' }, async () => {
      push('input control 38 100ms player 1', 'info', 0, 'mcp_bridge');
      push('SCRIPT ERROR: @myres/client/main.lua:21: boom', 'error', 300);
      return delivered({ auditExpected: true });
    }, { ...noNui, pollMs: 50 });
    expect(out.status).toBe('ERRORS');
    expect(out.errorCount).toBe(1);
  }, 15000);
});
