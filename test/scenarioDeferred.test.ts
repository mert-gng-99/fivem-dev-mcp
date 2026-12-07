import { rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetInputState } from '../src/input.js';
import { clearSnapshots } from '../src/playerState.js';
import { runScenario } from '../src/scenario/engine.js';
import type { ScenarioReport } from '../src/scenario/engine.js';
import { renderReport } from '../src/scenario/report.js';
import { parseScenario, requireScenario } from '../src/scenario/schema.js';
import type { RestartResult } from '../src/restart.js';
import { encodeCursor } from '../src/util.js';
import { ev, makeKit } from './scenarioKit.js';
import type { Kit } from './scenarioKit.js';

let kit: Kit;
let t = 1_000_000;
beforeEach(() => {
  resetInputState();
  clearSnapshots();
  kit = makeKit();
  t = 1_000_000;
});
afterEach(() => rmSync(kit.dir, { recursive: true, force: true }));

const META = { source: 'inline' as const, sha256: 'b'.repeat(64) };
/** Fake clock: only sleeping moves time, so a blocking window costs no real time. */
const deps = () => ({ ...kit.deps, now: () => t, sleep: async (ms: number) => void (t += ms) });
const run = (steps: Record<string, unknown>[], extra: Record<string, unknown> = {}, d = deps()): Promise<ScenarioReport> =>
  runScenario(kit.ctx, requireScenario({ resource: 'myres', drainMs: 0, steps, ...extra }), META, {}, d);
const BOOM = (): ReturnType<typeof ev> => ev('SCRIPT ERROR: @myres/server.lua:9: boom', { resource: 'myres', file: '@myres/server.lua', line: 9, level: 'error' });
/** A clock where a sleep of exactly 10 ms also makes the script raise an error (no input step is running, so only the watch can see it). */
const errorOnTinySleep = () => ({ ...deps(), sleep: async (ms: number) => void ((t += ms), ms === 10 && kit.events.push(BOOM())) });
const press = (extra: Record<string, unknown> = {}) => ({ do: 'press_key', key: 'E', settleMs: 0, ...extra });
const cashAfterPress = (n: number) => () => {
  kit.onInput = () => {
    (kit.player['accounts'] as Record<string, number>)['cash'] = 100 + n;
  };
};

describe('negative checks watched alongside the steps', () => {
  it('a noErrors check with withinMs does not block, covers its window and shows as held', async () => {
    cashAfterPress(50)();
    const r = await run([
      { do: 'snapshot' },
      press(),
      { do: 'expect', withinMs: 3000, all: [{ kind: 'noErrors' }] },
      press(),
      { do: 'expect', all: [{ kind: 'player', accounts: { cash: { delta: 50 } } }] },
    ]);
    expect(r.steps[2]!.status).toBe('PASS');
    expect(r.steps[2]!.ms).toBeLessThan(500);
    expect(r.steps[2]!.brief).toMatch(/watched alongside the next steps for at least 3000 ms/);
    expect(r.status).toBe('PASS');
    expect(r.watched).toHaveLength(1);
    expect(r.watched[0]).toMatchObject({ index: 3, status: 'held', windowMs: 3000 });
    // The final drain waited out the rest of the window although drainMs is 0.
    expect(r.watched[0]!.watchedMs).toBeGreaterThanOrEqual(3000);
    expect(r.drain.watchedMs).toBeGreaterThanOrEqual(2900);
    expect(renderReport(r).text).toMatch(/Negative checks watched alongside the steps and judged at the end: 1 held, 0 violated/);
  });

  it('positive checks keep blocking, a mixed expect only defers its negative part', async () => {
    cashAfterPress(50)();
    const r = await run([
      { do: 'snapshot' },
      press(),
      { do: 'expect', withinMs: 2000, all: [{ kind: 'player', accounts: { cash: { delta: 50 } } }, { kind: 'noErrors' }] },
    ]);
    expect(r.steps[2]!.status).toBe('PASS');
    expect(r.watched).toHaveLength(1);
    expect(r.proof).toContain('player');
    expect(r.status).toBe('PASS');
  });

  it('blocking true keeps the old behaviour: the step lasts the whole window', async () => {
    const r = await run([{ do: 'snapshot' }, press(), { do: 'expect', withinMs: 3000, blocking: true, all: [{ kind: 'noErrors' }] }]);
    expect(r.steps[2]!.ms).toBeGreaterThanOrEqual(3000);
    expect(r.watched).toEqual([]);
  });

  it('an error that arrives during a later step fails the scenario at the expect step that asked for the watch', async () => {
    const r = await run([press(), { do: 'expect', withinMs: 3000, all: [{ kind: 'noErrors' }] }, { do: 'sleep', ms: 10 }, { do: 'sleep', ms: 20 }, press()], {}, errorOnTinySleep());
    expect(r.status).toBe('FAIL');
    expect(r.failure?.index).toBe(2);
    expect(r.failure?.detail).toMatch(/negative check watched alongside/);
    expect(r.steps[1]!.status).toBe('FAIL');
    expect(r.steps[4]!.status).toBe('SKIPPED');
    expect(r.watched[0]!.status).toBe('violated');
  });

  it('an error that already exists fails the step at once, as before', async () => {
    const r = await run([{ do: 'sleep', ms: 10 }, press(), { do: 'expect', withinMs: 3000, all: [{ kind: 'noErrors' }] }], {}, errorOnTinySleep());
    expect(r.status).toBe('FAIL');
    expect(r.failure?.index).toBe(3);
    expect(r.steps[2]!.ms).toBeLessThan(500);
    expect(r.watched).toEqual([]);
  });

  it('a log absent check is judged at the end and fails when the line shows up later', async () => {
    const d = { ...deps(), sleep: async (ms: number) => void ((t += ms), ms === 10 && kit.events.push(ev('[myres] DUPLICATE reward', { resource: 'myres' }))) };
    const r = await run([press(), { do: 'expect', withinMs: 2000, all: [{ kind: 'log', pattern: 'DUPLICATE', absent: true }] }, { do: 'sleep', ms: 10 }, { do: 'sleep', ms: 20 }], {}, d);
    expect(r.status).toBe('FAIL');
    expect(r.watched[0]!.status).toBe('violated');
  });

  it('an unchanged check is sampled after later steps inside its window and fails when the state changed', async () => {
    const r = await run([
      { do: 'snapshot' },
      { do: 'expect', withinMs: 3000, all: [{ kind: 'player', unchanged: true }] },
      { do: 'sleep', ms: 500 },
      press(),
    ].map((x, i) => (i === 3 ? press({}) : x)));
    // Nothing changed: held.
    expect(r.watched[0]).toMatchObject({ status: 'held' });
    kit.onInput = () => {
      (kit.player['accounts'] as Record<string, number>)['cash'] = 150;
    };
    t = 1_000_000;
    const r2 = await run([{ do: 'snapshot' }, { do: 'expect', withinMs: 3000, all: [{ kind: 'player', unchanged: true }] }, press(), { do: 'sleep', ms: 10 }]);
    expect(r2.status).toBe('FAIL');
    expect(r2.watched[0]!.status).toBe('violated');
    expect(r2.failure?.detail).toMatch(/accounts\.cash \+50/);
  });

  it('an unchanged check stops being sampled after its window, so a later legitimate change is not a violation', async () => {
    kit.onInput = () => {
      (kit.player['accounts'] as Record<string, number>)['cash'] = 150;
    };
    const r = await run([
      { do: 'snapshot' },
      { do: 'expect', withinMs: 1000, all: [{ kind: 'player', unchanged: true }] },
      { do: 'sleep', ms: 1500 },
      { do: 'sleep', ms: 100 },
      press(),
      { do: 'expect', all: [{ kind: 'player', accounts: { cash: { delta: 50 } } }] },
    ]);
    expect(r.watched[0]!.status).toBe('held');
    expect(r.status).toBe('PASS');
  });

  it('an error before a restart step is caught before the restart starts a new log epoch', async () => {
    const d = {
      ...errorOnTinySleep(),
      restart: async () => ({ status: 'PASS', resource: 'myres', started: true, errors: [], warnings: [], unrelated: [], window: { mode: 'full', quietMs: 1, capMs: 1, watchedAfterStartMs: 1, endedBy: 'quiet', reason: 'x' }, cursor: encodeCursor({ v: 1, i: 99 } as never) }) as unknown as RestartResult,
    };
    const r = await run([{ do: 'expect', withinMs: 3000, all: [{ kind: 'noErrors' }] }, { do: 'sleep', ms: 10 }, { do: 'restart' }, { do: 'sleep', ms: 20 }], {}, d);
    expect(r.status).toBe('FAIL');
    expect(r.watched[0]!.status).toBe('violated');
  });
});

describe('schema', () => {
  it('blocking is accepted with withinMs and refused without', () => {
    expect(parseScenario({ resource: 'a', steps: [{ do: 'expect', withinMs: 100, blocking: true, all: [{ kind: 'noErrors' }] }] }).ok).toBe(true);
    const bad = parseScenario({ resource: 'a', steps: [{ do: 'expect', blocking: true, all: [{ kind: 'noErrors' }] }] });
    expect(bad.ok).toBe(false);
  });
});
