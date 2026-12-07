import { rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RestartResult } from '../src/restart.js';

vi.mock('../src/restart.js', async (importOriginal) => {
  const m = await importOriginal<typeof import('../src/restart.js')>();
  return { ...m, restartAndVerify: vi.fn() };
});

import { resetInputState } from '../src/input.js';
import { clearSnapshots } from '../src/playerState.js';
import { restartAndVerify } from '../src/restart.js';
import { createServer } from '../src/server.js';
import { makeKit } from './scenarioKit.js';
import type { Kit } from './scenarioKit.js';

type Res = { content: { type: string; text?: string }[]; isError?: boolean };
let kit: Kit;
beforeEach(() => {
  resetInputState();
  clearSnapshots();
  kit = makeKit();
  vi.mocked(restartAndVerify).mockReset();
});
afterEach(() => rmSync(kit.dir, { recursive: true, force: true }));

function restartResult(status: 'PASS' | 'FAIL' | 'TIMEOUT'): RestartResult {
  return {
    status,
    resource: 'myres',
    started: status === 'PASS',
    startSignal: 'bridge',
    precheck: { files: 1, errors: [], warnings: 0 },
    errors: [],
    warnings: [],
    unrelated: [],
    channels: { server: true, client: false, clientVia: 'none', bridge: true },
    coverage: 'server side only.',
    phaseMs: { precheck: 1, refresh: 1, ensure: 1, startSignal: 1, quiet: 1, analyse: 1 },
    window: { mode: 'full', quietMs: 6000, capMs: 18000, watchedAfterStartMs: 6000, endedBy: 'settle', reason: 'first restart' },
    notes: [],
    cursor: 'x',
    elapsedMs: 10,
  } as RestartResult;
}

const call = (name: string, args: Record<string, unknown>): Promise<Res> => {
  const reg = (createServer(kit.ctx) as unknown as { _registeredTools: Record<string, { handler: (a: unknown, c: unknown) => Promise<Res> }> })._registeredTools;
  return reg[name]!.handler(args, {});
};
const text = (r: Res) => r.content.map((c) => c.text ?? '').join('\n');
const steps = [{ do: 'snapshot' }, { do: 'press_key', key: 'E', settleMs: 0 }, { do: 'expect', all: [{ kind: 'player', unchanged: true }] }];

describe('restart_and_verify then', () => {
  it('runs inline steps after a PASS and puts both reports in one result', async () => {
    vi.mocked(restartAndVerify).mockResolvedValue(restartResult('PASS'));
    const r = await call('restart_and_verify', { resource: 'myres', then: { steps, drainMs: 0 } });
    const t = text(r);
    expect(r.isError).toBeUndefined();
    expect(t).toMatch(/^PASS: myres started/);
    // "unchanged" is a negative check: it holds but proves nothing, so the scenario is PASS_WEAK.
    expect(t).toMatch(/then: PASS_WEAK\nSCENARIO PASS_WEAK inline scenario \(myres\): 3 of 3 steps passed/);
    expect(kit.calls.filter((c) => c === 'input control')).toHaveLength(1);
  });

  it('runs a saved scenario of the restarted resource by name', async () => {
    vi.mocked(restartAndVerify).mockResolvedValue(restartResult('PASS'));
    await call('save_scenario', { resource: 'myres', name: 'smoke', scenario: { resource: 'myres', drainMs: 0, steps } });
    const t = text(await call('restart_and_verify', { resource: 'myres', then: { scenario: 'smoke' } }));
    expect(t).toMatch(/SCENARIO PASS_WEAK myres\/smoke/);
  });

  it('skips the scenario when the restart is not a PASS and never touches the game', async () => {
    for (const status of ['FAIL', 'TIMEOUT'] as const) {
      vi.mocked(restartAndVerify).mockResolvedValue(restartResult(status));
      const t = text(await call('restart_and_verify', { resource: 'myres', then: { steps, drainMs: 0 } }));
      expect(t).toMatch(new RegExp(`then: skipped, the restart status is ${status}`));
      expect(t).not.toMatch(/SCENARIO/);
    }
    expect(kit.calls).toEqual([]);
  });

  it('a then that cannot run is refused before the restart happens', async () => {
    vi.mocked(restartAndVerify).mockResolvedValue(restartResult('PASS'));
    const banned = await call('restart_and_verify', { resource: 'myres', then: { steps: [{ do: 'exec_lua', code: 'x' }] } });
    expect(banned.isError).toBe(true);
    expect(text(banned)).toMatch(/exec_lua" is not allowed/);
    const missing = await call('restart_and_verify', { resource: 'myres', then: { scenario: 'nope' } });
    expect(missing.isError).toBe(true);
    const both = await call('restart_and_verify', { resource: 'myres', then: { scenario: 'a', steps } });
    expect(both.isError).toBe(true);
    expect(vi.mocked(restartAndVerify)).not.toHaveBeenCalled();
  });

  it('without then the result is the plain restart text', async () => {
    vi.mocked(restartAndVerify).mockResolvedValue(restartResult('PASS'));
    const t = text(await call('restart_and_verify', { resource: 'myres' }));
    expect(t).not.toMatch(/then:/);
  });
});
