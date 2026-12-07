import { mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BridgeClient } from '../src/bridge.js';
import { canaryId, isCanary, newCanaryNonce } from '../src/canary.js';
import type { AppContext } from '../src/context.js';
import { EventHub } from '../src/events.js';
import { collectLate, confirmCanary, recordVerdict, sessionOf, startCanary, takeLate } from '../src/lateErrors.js';
import { ServerLogTail } from '../src/serverLog.js';
import type { BridgeEvent } from '../src/types.js';

let dir: string;
let log: string;
let ring: BridgeEvent[];
let ctx: AppContext;
let canaryCalls: number;
let printOnCall: ((nonce: string) => void) | undefined;

function push(text: string, level: BridgeEvent['level'], channel = 'script:mcp_bridge'): void {
  ring.push({ seq: ring.length + 1, ts: Date.now(), kind: 'console', level, text, channel });
}
const lines = (n: string): { id: string; level: 'warn' | 'error'; text: string }[] => [
  { id: 'warn-1', level: 'warn', text: `Warning: MCP-CANARY ${n} warn-1 (canary)` },
  { id: 'warn-2', level: 'warn', text: `Warning: MCP-CANARY ${n} warn-2 (canary)` },
  { id: 'error-1', level: 'error', text: `SCRIPT ERROR: @mcp_bridge/canary.lua:1: MCP-CANARY ${n} error-1 (canary)` },
  { id: 'error-2', level: 'error', text: `SCRIPT ERROR: @mcp_bridge/canary.lua:2: MCP-CANARY ${n} error-2 (canary)` },
];
const printAll = (n: string, o: { bridge?: boolean; file?: boolean } = {}): void => {
  for (const l of lines(n)) {
    if (o.bridge !== false) push(l.text, l.level);
    if (o.file !== false) appendFileSync(log, `[script:mcp_bridge] ${l.text}\n`);
  }
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fdm-canary-'));
  log = join(dir, 'fxserver.log');
  writeFileSync(log, '[           resources] Started resource old\n');
  ring = [];
  canaryCalls = 0;
  printOnCall = (n) => printAll(n);
  const bridge = {
    events: async (since?: number, limit = 500) => {
      const evs = since ? ring.filter((e) => e.seq >= since).slice(0, limit) : ring.slice(-limit);
      return { ok: true, events: evs, next: evs.length ? evs.at(-1)!.seq + 1 : since ? since : ring.length + 1, dropped: 0 };
    },
    canary: async (r: { nonce: string }) => {
      canaryCalls++;
      printOnCall?.(r.nonce);
      return { ok: true, printed: 4 };
    },
  } as unknown as BridgeClient;
  ctx = {
    config: { bridgeToken: 'token-123456', bridgeResourceName: 'mcp_bridge' },
    serverLog: new ServerLogTail({ logPath: log }),
    bridge,
    resources: { resolveLocation: async () => ({ exists: false }) },
  } as unknown as AppContext;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const sent = async (): Promise<string> => {
  startCanary(ctx);
  await sessionOf(ctx).canaryTask;
  return sessionOf(ctx).canary.nonce!;
};
const later = (ms: number): void => {
  sessionOf(ctx).canary.sentAt! -= ms;
};

describe('canary lines', () => {
  it('are recognised only with a nonce this process issued and the bridge resource in the line', () => {
    const n = newCanaryNonce('mcp_bridge');
    const e = { text: `Warning: MCP-CANARY ${n} warn-1 (x)`, channel: 'script:mcp_bridge', resource: 'mcp_bridge' };
    expect(isCanary(e)).toBe(true);
    expect(canaryId({ ...e, source: 'server', seq: 1, ts: 1, level: 'warn' }, n)).toBe('warn-1');
    // A script of another resource that prints the marker is not hidden.
    expect(isCanary({ ...e, channel: 'script:evil', resource: 'evil' })).toBe(false);
    expect(isCanary({ ...e, text: 'Warning: MCP-CANARY 0000000000000000 warn-1 (x)' })).toBe(false);
    expect(isCanary({ ...e, text: 'MCP-CANARY without nonce' })).toBe(false);
  });

  it('the canary route is token and dev gated, rate limited and prints fixed lines only', () => {
    const main = readFileSync(join(__dirname, '..', 'resource', 'mcp_bridge', 'server', 'main.lua'), 'utf8');
    const route = main.slice(main.indexOf("H.POST['/canary']"), main.indexOf('-- input ------'));
    expect(route).toContain('requireDev(ctx, false)');
    expect(route).toContain("^%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x$");
    expect(route).toContain('CANARY_MIN_GAP_S');
    expect((route.match(/print\(/g) ?? []).length).toBe(4);
    expect(route).not.toMatch(/body\.(?!nonce)/);
    // It sits behind the same token checks as every route: it is registered in H and dispatched after them.
    expect(main.indexOf("H.POST['/canary']")).toBeLessThan(main.indexOf("local handler = H[method] and H[method][path]"));
  });

  it('the canary quota is a rolling hour, never a lock until the bridge restarts (live: 12 sessions used it up)', () => {
    const main = readFileSync(join(__dirname, '..', 'resource', 'mcp_bridge', 'server', 'main.lua'), 'utf8');
    const block = main.slice(main.indexOf('-- canary ------'), main.indexOf('-- input ------'));
    expect(block).not.toMatch(/until the bridge restarts/);
    expect(block).not.toContain('CANARY_MAX_TOTAL');
    expect(block).toMatch(/CANARY_WINDOW_S = 3600/);
    expect(block).toMatch(/CANARY_MAX_PER_WINDOW = 30/);
    // Old stamps leave the window, so the quota refills by itself.
    expect(block).toMatch(/if now - t < CANARY_WINDOW_S then kept\[#kept \+ 1\] = t end/);
  });
});

describe('canary proof', () => {
  it('proves the channels once both copies of every line arrived at least 8 s after printing', async () => {
    const n = await sent();
    expect(sessionOf(ctx).canary.status).toBe('sent');
    const early = await confirmCanary(ctx);
    expect(early.state).toBe('waiting');
    expect(sessionOf(ctx).canaryProven).toBe(false);
    later(9000);
    const c = await confirmCanary(ctx);
    expect(c.state).toBe('proven');
    expect(c.detail).toMatch(/4 canary lines/);
    expect(sessionOf(ctx).canaryProven).toBe(true);
    expect(n).toMatch(/^[0-9a-f]{16}$/);
  });

  it('is sent once per session', async () => {
    await sent();
    startCanary(ctx);
    await sessionOf(ctx).canaryTask;
    expect(canaryCalls).toBe(1);
  });

  it('a line the file has but the bridge never delivered is a gap and turns everything off', async () => {
    printOnCall = (nn) => {
      for (const l of lines(nn)) {
        if (l.id !== 'error-2') push(l.text, l.level);
        appendFileSync(log, `[script:mcp_bridge] ${l.text}\n`);
      }
    };
    await sent();
    later(9000);
    const c = await confirmCanary(ctx);
    expect(c.state).toBe('gap');
    expect(sessionOf(ctx).bridgeGap).toMatch(/error-2/);
    expect(sessionOf(ctx).canaryProven).toBe(false);
  });

  it('a line missing everywhere is not a gap, it waits and then fails without proof', async () => {
    printOnCall = (nn) => {
      for (const l of lines(nn)) if (l.id !== 'warn-1') {
        push(l.text, l.level);
        appendFileSync(log, `[script:mcp_bridge] ${l.text}\n`);
      }
    };
    await sent();
    later(9000);
    expect((await confirmCanary(ctx)).state).toBe('waiting');
    later(30_000);
    expect((await confirmCanary(ctx)).state).toBe('failed');
    expect(sessionOf(ctx).canaryProven).toBe(false);
    expect(sessionOf(ctx).bridgeGap).toBeUndefined();
  });

  it('a wrong level on one channel is not a match', async () => {
    printOnCall = (nn) => {
      for (const l of lines(nn)) {
        push(l.text, l.id === 'warn-2' ? 'info' : l.level);
        appendFileSync(log, `[script:mcp_bridge] ${l.text}\n`);
      }
    };
    await sent();
    later(9000);
    expect((await confirmCanary(ctx)).state).not.toBe('proven');
    expect(sessionOf(ctx).canaryProven).toBe(false);
  });

  it('an older bridge without the route leaves the proof off and says unsupported', async () => {
    (ctx.bridge as unknown as { canary: () => Promise<never> }).canary = async () => {
      throw new Error('no route POST /canary');
    };
    await sent();
    expect(sessionOf(ctx).canary.status).toBe('unsupported');
    expect((await confirmCanary(ctx)).state).toBe('none');
  });

  it('canary lines never reach the late-error block or a read', async () => {
    const reader = new EventHub({ serverLog: ctx.serverLog, bridge: ctx.bridge });
    const mark = await reader.mark();
    recordVerdict(ctx, { resource: '*', label: 'x', verdict: 'PASS', cursor: mark, events: [], fileLifeSeen: true });
    await sent();
    await collectLate(ctx);
    expect(takeLate(ctx)).toEqual([]);
    const r = await reader.read(mark, { limit: 1000, bridgeConsole: 'include', dedupServer: false });
    expect(r.events.filter((e) => e.text.includes('MCP-CANARY'))).toEqual([]);
    const kept = await reader.read(mark, { limit: 1000, bridgeConsole: 'include', dedupServer: false, keepCanary: true });
    expect(kept.events.filter((e) => e.text.includes('MCP-CANARY')).length).toBe(8);
  });
});
