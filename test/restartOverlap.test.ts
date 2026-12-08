// A restart whose log window keeps running alongside the next steps of a scenario (S12). The restart returns early with a
// pending window, the engine judges that window before the verdict. Engine side, with a controllable pending window.
import { rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetInputState } from '../src/input.js';
import { clearSnapshots } from '../src/playerState.js';
import { attachPendingWindow } from '../src/restart.js';
import type { PendingWindow, RestartResult } from '../src/restart.js';
import { runScenario } from '../src/scenario/engine.js';
import type { ScenarioReport } from '../src/scenario/engine.js';
import { renderReport } from '../src/scenario/report.js';
import { requireScenario } from '../src/scenario/schema.js';
import { encodeCursor } from '../src/util.js';
import { ev, makeKit } from './scenarioKit.js';
import type { Kit } from './scenarioKit.js';

let kit: Kit;
beforeEach(() => {
  resetInputState();
  clearSnapshots();
  kit = makeKit();
});
afterEach(() => rmSync(kit.dir, { recursive: true, force: true }));

const META = { source: 'inline' as const, sha256: 'a'.repeat(64) };

function restartResult(over: Partial<RestartResult> = {}): RestartResult {
  return {
    status: 'PASS',
    resource: 'myres',
    started: true,
    startSignal: 'bridge',
    precheck: { files: 1, errors: [], warnings: 0 },
    errors: [],
    warnings: [],
    unrelated: [],
    channels: { server: true, client: false, clientVia: 'none', bridge: true },
    coverage: 'server side only.',
    phaseMs: { precheck: 1, refresh: 1, ensure: 1, startSignal: 1, quiet: 1, analyse: 1 },
    window: { mode: 'fast', quietMs: 4000, capMs: 6000, watchedAfterStartMs: 4000, endedBy: 'quiet', reason: 'proven' },
    notes: [],
    cursor: encodeCursor({ v: 1 }),
    elapsedMs: 10,
    ...over,
  } as RestartResult;
}

/** An early restart result plus the handle that ends its window after `afterMs` with `final`. */
function earlyRestart(afterMs: number, final: Partial<RestartResult> = {}, opts: { fileBlockStarted?: boolean } = {}): { result: RestartResult; pending: PendingWindow; ended: () => number } {
  const result = restartResult({ window: { mode: 'fast', quietMs: 4000, capMs: 6000, watchedAfterStartMs: 600, endedBy: 'deferred', reason: 'proven' } });
  let endedAt = 0;
  const pending: PendingWindow = { resource: 'myres', done: undefined as unknown as Promise<RestartResult>, skipFileEnds: 0, fileBlockStarted: opts.fileBlockStarted ?? true };
  pending.done = new Promise<RestartResult>((resolve) => {
    setTimeout(() => {
      endedAt = Date.now();
      const fin = restartResult(final);
      pending.result = fin;
      resolve(fin);
    }, afterMs);
  });
  attachPendingWindow(result, pending);
  return { result, pending, ended: () => endedAt };
}

const sc = (steps: Record<string, unknown>[], extra: Record<string, unknown> = {}) => requireScenario({ resource: 'myres', drainMs: 0, steps, ...extra });
const run = (steps: Record<string, unknown>[], deps = kit.deps, opts: Parameters<typeof runScenario>[3] = {}, extra: Record<string, unknown> = {}): Promise<ScenarioReport> => runScenario(kit.ctx, sc(steps, extra), META, opts, deps);
/** Real sleeps: the kit's own sleep is capped at 2 ms. */
const real = (): typeof kit.deps => ({ ...kit.deps, sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) });
const errorIssue = { source: 'server', level: 'error', text: 'boom after 3 s', file: '@myres/a.lua', line: 4 };

describe('restart window alongside the next steps', () => {
  it('an error of the resource in the window fails the restart step and the scenario while step 2 runs', async () => {
    const early = earlyRestart(150, { status: 'FAIL', errors: [errorIssue] as never });
    const deps = { ...real(), restart: async () => early.result };
    const r = await run([{ do: 'restart' }, { do: 'sleep', ms: 400 }, { do: 'sleep', ms: 1 }], deps);
    expect(r.status).toBe('FAIL');
    expect(r.steps.map((s) => s.status)).toEqual(['FAIL', 'PASS', 'SKIPPED']);
    expect(r.steps[0]!.brief).toMatch(/log window of this restart ended FAIL/);
    expect(r.failure).toMatchObject({ index: 1, kind: 'restart', status: 'FAIL', framed: true });
    expect(r.failure?.detail).toMatch(/boom after 3 s/);
  });

  it('review: a later step that fails while the window finds an error is still named as the restart, with the step noted', async () => {
    const early = earlyRestart(150, { status: 'FAIL', errors: [errorIssue] as never });
    const deps = { ...real(), restart: async () => early.result };
    const r = await run([{ do: 'restart' }, { do: 'wait_log', pattern: 'never', timeoutMs: 400 }, { do: 'sleep', ms: 1 }], deps);
    expect(r.status).toBe('FAIL');
    expect(r.steps[0]!.status).toBe('FAIL');
    expect(r.steps[1]!.status).not.toBe('PASS');
    expect(r.failure).toMatchObject({ index: 1, kind: 'restart', status: 'FAIL' });
    expect(r.failure?.detail).toMatch(/boom after 3 s/);
    expect(r.failure?.detail).toMatch(/Step 2 \(wait_log\) ended/);
  });

  it('live: a window that ends FAIL during the final drain stops the drain at once, the verdict is FAIL named as the restart', async () => {
    const early = earlyRestart(200, { status: 'FAIL', errors: [errorIssue] as never });
    const deps = { ...real(), restart: async () => early.result };
    const t0 = Date.now();
    const r = await run([{ do: 'restart' }, { do: 'sleep', ms: 10 }], deps, {}, { drainMs: 3000 });
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(r.status).toBe('FAIL');
    expect(r.failure).toMatchObject({ index: 1, kind: 'restart', status: 'FAIL' });
    expect(r.drain.reason).toMatch(/stopped early because the log window of the restart ended without a PASS/);
  });

  it('a clean window saves the idle wait: the scenario ends when both the steps and the window are done', async () => {
    const early = earlyRestart(700);
    const deps = { ...real(), restart: async () => early.result };
    const t0 = Date.now();
    const r = await run([{ do: 'restart' }, { do: 'sleep', ms: 200 }], deps);
    const took = Date.now() - t0;
    expect(r.steps[0]!.status).toBe('PASS');
    expect(r.steps[0]!.brief).toMatch(/log window ended alongside the next steps without an error/);
    expect(r.status).not.toBe('FAIL');
    // The window (700 ms) ran next to the 200 ms step: about 700 ms, not 900.
    expect(took).toBeGreaterThanOrEqual(650);
    expect(took).toBeLessThan(880);
  });

  it('a scenario shorter than the window waits for the rest of it, and the drain says so', async () => {
    const early = earlyRestart(900);
    const deps = { ...real(), restart: async () => early.result };
    const r = await run([{ do: 'restart' }, { do: 'sleep', ms: 50 }], deps);
    expect(early.ended()).toBeGreaterThan(0);
    expect(r.drain.watchedMs).toBeGreaterThan(500);
    expect(r.drain.reason).toMatch(/rest of the log window of the restart/);
    expect(renderReport(r).text).toMatch(/rest of the log window/);
  });

  it('an error that the window finds also fails when the scenario was already over', async () => {
    const early = earlyRestart(300, { status: 'FAIL', errors: [errorIssue] as never });
    const deps = { ...real(), restart: async () => early.result };
    const r = await run([{ do: 'restart' }], deps);
    expect(r.status).toBe('FAIL');
    expect(r.failure).toMatchObject({ index: 1, kind: 'restart' });
  });

  it('an INCOMPLETE window result is not a pass either', async () => {
    const early = earlyRestart(100, { status: 'INCOMPLETE' });
    const deps = { ...real(), restart: async () => early.result };
    const r = await run([{ do: 'restart' }, { do: 'sleep', ms: 300 }], deps);
    expect(r.steps[0]!.status).toBe('ABORTED');
    expect(r.status).toBe('ABORTED');
  });

  it('a second restart step waits for the window of the first one', async () => {
    const first = earlyRestart(300);
    const second = earlyRestart(10);
    const results = [first.result, second.result];
    const deps = { ...real(), restart: async () => results.shift()! };
    const r = await run([{ do: 'restart' }, { do: 'restart' }], deps);
    // The first window had ended when the second restart began.
    expect(first.ended()).toBeGreaterThan(0);
    expect(r.steps.map((s) => s.status)).toEqual(['PASS', 'PASS']);
  });

  it('restart_and_verify then: a failing window of the restart before the scenario fails it, named as that restart', async () => {
    const early = earlyRestart(200, { status: 'FAIL', errors: [errorIssue] as never });
    const r = await run([{ do: 'sleep', ms: 400 }, { do: 'sleep', ms: 1 }], real(), { priorRestart: early.result });
    expect(r.status).toBe('FAIL');
    expect(r.failure).toMatchObject({ index: 0, kind: 'restart', status: 'FAIL' });
    expect(renderReport(r).text).toMatch(/restart before the scenario/);
  });

  it('then: the first restart step reuses the early restart and takes over its window', async () => {
    const early = earlyRestart(250, { status: 'FAIL', errors: [errorIssue] as never });
    let called = 0;
    const deps = { ...real(), restart: async () => (called++, restartResult()) };
    const r = await run([{ do: 'restart' }, { do: 'sleep', ms: 400 }], deps, { priorRestart: early.result });
    expect(called).toBe(0);
    expect(r.failure).toMatchObject({ index: 1, kind: 'restart' });
    expect(r.steps[0]!.status).toBe('FAIL');
  });

  it('fxserver.log lines printed before the early restart are held back until its own first line, then pass', async () => {
    const early = earlyRestart(600, {}, { fileBlockStarted: false });
    const deps = { ...real(), restart: async () => early.result };
    let n = 0;
    const sleep = async (ms: number): Promise<void> => {
      n++;
      if (n === 1) {
        // The old instance's stop line and its error reach the file late, before the new instance's own lines.
        kit.events.push(ev('SCRIPT ERROR: @myres/a.lua:2: old instance onResourceStop', { level: 'error', resource: 'myres', file: '@myres/a.lua', line: 2 }));
        kit.events.push(ev('Starting resource myres', { channel: 'resources', resource: 'myres' }));
        kit.events.push(ev('MARK new instance line', { resource: 'myres' }));
      }
      await new Promise((r) => setTimeout(r, ms));
    };
    const r = await run([{ do: 'restart' }, { do: 'wait_log', pattern: 'MARK new instance line', timeoutMs: 1500 }], { ...deps, sleep });
    expect(r.steps.map((s) => s.status)).toEqual(['PASS', 'PASS']);
    expect(r.status).not.toBe('FAIL');
    expect(r.drain.errors).toBe(0);
  });
});
