import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BridgeClient } from '../src/bridge.js';
import type { AppContext } from '../src/context.js';
import { confirmCanary, fastProven, fastProvenFresh, noteGap, sessionOf, startCanary } from '../src/lateErrors.js';
import { loadProof, PROOF_LIFETIME_MS, proofPath, saveProof } from '../src/proofCache.js';
import { ServerLogTail } from '../src/serverLog.js';
import type { BridgeEvent } from '../src/types.js';

let dir: string;
let log: string;
let ring: BridgeEvent[];
let canaryCalls: number;
let bootId: string;
let eventSeq: number;

const lines = (n: string): { level: 'warn' | 'error'; text: string }[] => [
  { level: 'warn', text: `Warning: MCP-CANARY ${n} warn-1 (canary)` },
  { level: 'warn', text: `Warning: MCP-CANARY ${n} warn-2 (canary)` },
  { level: 'error', text: `SCRIPT ERROR: @mcp_bridge/canary.lua:1: MCP-CANARY ${n} error-1 (canary)` },
  { level: 'error', text: `SCRIPT ERROR: @mcp_bridge/canary.lua:2: MCP-CANARY ${n} error-2 (canary)` },
];

/** One MCP process: its own context (and so its own session), the same state directory and bridge. */
function process_(logPath = log): AppContext {
  const bridge = {
    ping: async () => ({ ok: true, players: [], bootId, eventSeq }),
    events: async (since?: number, limit = 500) => {
      const evs = since ? ring.filter((e) => e.seq >= since).slice(0, limit) : ring.slice(-limit);
      return { ok: true, events: evs, next: evs.length ? evs.at(-1)!.seq + 1 : since ? since : ring.length + 1, dropped: 0 };
    },
    canary: async (r: { nonce: string }) => {
      canaryCalls++;
      for (const l of lines(r.nonce)) {
        ring.push({ seq: ring.length + 1, ts: Date.now(), kind: 'console', level: l.level, text: l.text, channel: 'script:mcp_bridge' });
        appendFileSync(log, `[script:mcp_bridge] ${l.text}\n`);
      }
      return { ok: true, printed: 4 };
    },
  } as unknown as BridgeClient;
  return {
    config: { bridgeToken: 'token-123456', bridgeResourceName: 'mcp_bridge', devconStateDir: join(dir, 'state'), fxserverLogPath: logPath },
    serverLog: new ServerLogTail({ logPath }),
    bridge,
    resources: { resolveLocation: async () => ({ exists: false }) },
  } as unknown as AppContext;
}

async function prove(ctx: AppContext): Promise<void> {
  startCanary(ctx);
  await sessionOf(ctx).canaryTask;
  const r = await confirmCanary(ctx, sessionOf(ctx).canary.sentAt! + 1000);
  expect(r.state).toBe('proven');
}

async function reuse(ctx: AppContext): Promise<void> {
  startCanary(ctx);
  await sessionOf(ctx).canaryTask;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fdm-proof-'));
  log = join(dir, 'fxserver.log');
  writeFileSync(log, '[           resources] Started resource old\n');
  ring = [];
  canaryCalls = 0;
  bootId = 'boot-aaaa';
  eventSeq = 1;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('canary proof cache (R4)', () => {
  it('a proven canary writes the proof with ids only and no token', async () => {
    const a = process_();
    await prove(a);
    const raw = readFileSync(proofPath(a), 'utf8');
    const rec = JSON.parse(raw) as Record<string, unknown>;
    expect(rec).toMatchObject({ schema: 1, bootId: 'boot-aaaa', logPath: log, gap: false });
    expect(typeof rec.eventSeq).toBe('number');
    expect(typeof rec.provenAt).toBe('number');
    expect(raw).not.toMatch(/token-123456|MCP-CANARY/);
    expect(canaryCalls).toBe(1);
  });

  it('a new process with the same boot id reuses the proof and prints no canary', async () => {
    await prove(process_());
    eventSeq = 40;
    const b = process_();
    await reuse(b);
    expect(canaryCalls).toBe(1);
    expect(sessionOf(b).canary.status).toBe('proven');
    expect(sessionOf(b).canary.detail).toMatch(/reused from another MCP process/);
    expect(sessionOf(b).canaryProven).toBe(true);
    expect(fastProven(b)).toBe(true);
    expect(sessionOf(b).proofFromCache).toBe(true);
  });

  it('a changed boot id ignores the proof, deletes the file and sends a canary of its own', async () => {
    const a = process_();
    await prove(a);
    bootId = 'boot-bbbb';
    const b = process_();
    await reuse(b);
    expect(sessionOf(b).canaryProven).toBe(false);
    expect(canaryCalls).toBe(2);
    expect(sessionOf(b).canary.status).toBe('sent');
    expect(existsSync(proofPath(a))).toBe(false);
  });

  it('an expired proof is ignored and deleted', async () => {
    const a = process_();
    await prove(a);
    const rec = JSON.parse(readFileSync(proofPath(a), 'utf8')) as { provenAt: number };
    rec.provenAt -= PROOF_LIFETIME_MS + 1000;
    writeFileSync(proofPath(a), JSON.stringify(rec));
    const b = process_();
    await reuse(b);
    expect(sessionOf(b).canaryProven).toBe(false);
    expect(canaryCalls).toBe(2);
    expect(loadProof(b, { bootId, eventSeq }).record).toBeUndefined();
  });

  it('a gap replaces the cached proof with a gap record and the next process finds no proof', async () => {
    const a = process_();
    await prove(a);
    expect(existsSync(proofPath(a))).toBe(true);
    noteGap(a, 'a warning reached fxserver.log and not the bridge');
    expect(JSON.parse(readFileSync(proofPath(a), 'utf8'))).toMatchObject({ bootId: 'boot-aaaa', gap: true });
    expect(loadProof(a, { bootId, eventSeq }).record).toBeUndefined();
    expect(fastProven(a)).toBe(false);
    const b = process_();
    await reuse(b);
    expect(sessionOf(b).canaryProven).toBe(false);
    expect(canaryCalls).toBe(2);
  });

  it('a record marked with a gap is never reused', () => {
    const a = process_();
    saveProof(a, { bootId, eventSeq });
    const rec = JSON.parse(readFileSync(proofPath(a), 'utf8')) as object;
    writeFileSync(proofPath(a), JSON.stringify({ ...rec, gap: true }));
    expect(loadProof(a, { bootId, eventSeq }).record).toBeUndefined();
    // Kept while it can matter (same boot), so a late writer cannot replace it.
    expect(existsSync(proofPath(a))).toBe(true);
    // A new bridge boot makes it obsolete: deleted.
    expect(loadProof(a, { bootId: 'boot-new', eventSeq }).record).toBeUndefined();
    expect(existsSync(proofPath(a))).toBe(false);
  });

  it('review round 4: a process that confirms its canary after another process recorded a gap does not write the proof back', async () => {
    const a = process_();
    startCanary(a);
    await sessionOf(a).canaryTask;
    expect(sessionOf(a).canary.status).toBe('sent');
    // Process B sees a gap for the same bridge boot while A still waits for its canary lines.
    const b = process_();
    sessionOf(b).proofBootId = bootId;
    noteGap(b, 'a warning reached fxserver.log and not the bridge');
    const r = await confirmCanary(a, sessionOf(a).canary.sentAt! + 1000);
    expect(r.state).toBe('gap');
    expect(fastProven(a)).toBe(false);
    expect(JSON.parse(readFileSync(proofPath(a), 'utf8'))).toMatchObject({ gap: true });
    // The next process finds no proof to reuse.
    const c = process_();
    await reuse(c);
    expect(sessionOf(c).canaryProven).toBe(false);
    expect(sessionOf(c).proofFromCache).toBe(false);
  });

  it('review round 4: a process holding its own proof drops it at the fast stop check when another process recorded a gap', async () => {
    const a = process_();
    await prove(a);
    expect(await fastProvenFresh(a)).toBe(true);
    const b = process_();
    sessionOf(b).proofBootId = bootId;
    noteGap(b, 'gap');
    expect(await fastProvenFresh(a)).toBe(false);
    expect(fastProven(a)).toBe(false);
  });

  it('a corrupt file is ignored and the process sends its own canary', async () => {
    const a = process_();
    await prove(a);
    writeFileSync(proofPath(a), '{not json');
    const b = process_();
    await reuse(b);
    expect(sessionOf(b).canaryProven).toBe(false);
    expect(canaryCalls).toBe(2);
    writeFileSync(proofPath(b), JSON.stringify({ schema: 1, bootId: 7 }));
    expect(loadProof(b, { bootId, eventSeq }).record).toBeUndefined();
  });

  it('an event counter that went back is ignored', async () => {
    eventSeq = 500;
    const a = process_();
    await prove(a);
    eventSeq = 3;
    const b = process_();
    await reuse(b);
    expect(sessionOf(b).canaryProven).toBe(false);
    expect(canaryCalls).toBe(2);
  });

  it('another fxserver.log path is ignored and the file is left for the other setup', async () => {
    const a = process_();
    await prove(a);
    const other = process_(join(dir, 'other', 'fxserver.log'));
    expect(loadProof(other, { bootId, eventSeq }).record).toBeUndefined();
    expect(existsSync(proofPath(a))).toBe(true);
  });

  it('a bridge without boot id or counter never reuses', () => {
    const a = process_();
    saveProof(a, { bootId, eventSeq });
    expect(loadProof(a, undefined).record).toBeUndefined();
    expect(loadProof(a, { bootId: undefined, eventSeq: undefined }).record).toBeUndefined();
    saveProof(a, { bootId: undefined, eventSeq: 4 });
    expect(loadProof(a, { bootId, eventSeq }).record).toBeDefined();
  });

  it('the fast stop check drops a reused proof when its file is gone (another process found a gap)', async () => {
    await prove(process_());
    const b = process_();
    await reuse(b);
    expect(await fastProvenFresh(b)).toBe(true);
    rmSync(proofPath(b), { force: true });
    expect(await fastProvenFresh(b)).toBe(false);
    expect(sessionOf(b).proofFromCache).toBe(false);
  });
});
