import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MAX_STEPS, parseScenario, requireScenario, STEP_KINDS } from '../src/scenario/schema.js';

const ok = (raw: unknown) => {
  const r = parseScenario(raw);
  if (!r.ok) throw new Error(r.errors.join('\n'));
  return r.scenario;
};
const bad = (raw: unknown): string => {
  const r = parseScenario(raw);
  expect(r.ok).toBe(false);
  return r.ok ? '' : r.errors.join('\n');
};
const one = (step: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ resource: 'myres', steps: [step], ...extra });

describe('scenario schema: what is accepted', () => {
  it('accepts a step of every kind with its main fields', () => {
    const steps = [
      { do: 'restart', timeoutMs: 20000, settleMs: 0, runTests: true, thorough: true },
      { do: 'snapshot', as: 'start' },
      { do: 'teleport', x: 1, y: 2, z: 3, heading: 90, settleMs: 500 },
      { do: 'teleport', to: 'waypoint' },
      { do: 'set_waypoint', x: 10, y: 20 },
      { do: 'set_waypoint', clear: true },
      { do: 'look_at', x: 1, y: 2, z: 3 },
      { do: 'look_at', model: 'prop_bench_01a', radius: 20 },
      { do: 'press_key', key: 'E', holdMs: 100, expect: 'rewarded', via: 'control' },
      { do: 'press_key', command: '+selftest_key' },
      { do: 'target', option: 'Selftest talk', model: 'a_m_y_business_01' },
      { do: 'nui_click', frame: 'mcp_selftest', text: 'Test button' },
      { do: 'nui_click', x: 10, y: 20, imageLayer: 'ui' },
      { do: 'nui_type', text: 'hello', field: 'type here', submit: true },
      { do: 'wait_log', pattern: 'MARK ui opened', timeoutMs: 8000 },
      { do: 'wait_log', pattern: 'ui (opened|closed)', regex: true, since: 'now' },
      { do: 'wait_ui', frame: 'mcp_selftest', state: 'open' },
      { do: 'wait_coords', x: 1, y: 2, z: 3, radius: 5 },
      { do: 'world_list', model: 'prop_bench_01a', x: 1, y: 2, z: 3, radius: 4, min: 1 },
      { do: 'run_test', side: 'server' },
      { do: 'sleep', ms: 500 },
      {
        do: 'expect',
        withinMs: 2000,
        all: [
          { kind: 'player', accounts: { cash: { delta: 50 } }, items: { water: { min: 1 } } },
          { kind: 'ui', frame: 'mcp_selftest', state: 'closed' },
          { kind: 'world', model: 'prop_bench_01a', coords: 'vector3(1.0, 2.0, 3.0)', radius: 3 },
          { kind: 'coords', x: 1, y: 2, z: 3 },
          { kind: 'log', pattern: 'rewarded', minCount: 2 },
          { kind: 'log', pattern: 'error', absent: true },
          { kind: 'noErrors' },
        ],
      },
    ];
    const s = ok({ resource: 'myres', description: 'all kinds', drainMs: 1000, steps });
    expect(s.steps).toHaveLength(steps.length);
    // Every kind is covered by this list.
    expect(new Set(s.steps.map((x) => x.do))).toEqual(new Set(STEP_KINDS));
  });

  it('the example scenario for mcp_selftest is valid', () => {
    const raw = JSON.parse(readFileSync(fileURLToPath(new URL('../test-resources/scenarios/mcp_selftest/claim_reward.json', import.meta.url)), 'utf8'));
    const s = ok(raw);
    expect(s.resource).toBe('mcp_selftest');
    expect(s.steps.some((x) => x.do === 'expect')).toBe(true);
  });

  it('the example covers the E reward and the panel button, restarts once without runTests and sleeps only for the cooldown', () => {
    const raw = JSON.parse(readFileSync(fileURLToPath(new URL('../test-resources/scenarios/mcp_selftest/claim_reward.json', import.meta.url)), 'utf8'));
    const s = ok(raw);
    const restarts = s.steps.filter((x) => x.do === 'restart');
    expect(restarts).toHaveLength(1);
    // runTests would stop restart_and_verify then from reusing its own restart.
    expect(restarts[0]).not.toHaveProperty('runTests');
    expect(s.steps.some((x) => x.do === 'press_key' && x.key === 'E')).toBe(true);
    expect(s.steps.some((x) => x.do === 'nui_click' && x.text === 'Ödül al')).toBe(true);
    expect(s.steps.filter((x) => x.do === 'wait_ui').length).toBeGreaterThanOrEqual(2);
    const sleeps = s.steps.filter((x) => x.do === 'sleep');
    expect(sleeps).toHaveLength(1);
  });
});

describe('scenario schema: what is rejected', () => {
  it.each(['exec_lua', 'server_command', 'client_command', 'resource_control', 'player', 'screenshot', 'launch_client'])('rejects the step kind %s with a reason', (kind) => {
    const msg = bad(one({ do: kind, code: 'return 1', command: 'quit', action: 'addMoney' }));
    expect(msg).toContain(`"${kind}" is not allowed in a scenario`);
    expect(msg).toMatch(/steps\[0\]/);
  });

  it('rejects via os, bringToFront, screenshot on a step, diffPlayer and force', () => {
    expect(bad(one({ do: 'press_key', key: 'E', via: 'os' }))).toMatch(/via "os" is not allowed/);
    expect(bad(one({ do: 'nui_click', text: 'x', via: 'os' }))).toMatch(/via "os" is not allowed/);
    expect(bad(one({ do: 'press_key', key: 'E', bringToFront: true }))).toMatch(/bringToFront is not allowed/);
    expect(bad(one({ do: 'press_key', key: 'E', screenshot: true }))).toMatch(/screenshotOnFail/);
    expect(bad(one({ do: 'press_key', key: 'E', diffPlayer: true }))).toMatch(/snapshot step/);
    expect(bad(one({ do: 'restart', force: true }))).toMatch(/force is not allowed/);
  });

  it('rejects unknown kinds, unknown fields and bad values (strict objects)', () => {
    expect(bad(one({ do: 'teleport_all' }))).toMatch(/steps\[0\]/);
    expect(bad(one({ do: 'sleep', ms: 5, extra: 1 }))).toMatch(/steps\[0\]/);
    expect(bad(one({ do: 'sleep', ms: 99999 }))).toMatch(/ms/);
    expect(bad(one({ do: 'press_key', key: 'F4' }))).toMatch(/steps\[0\]/);
    expect(bad(one({ do: 'press_key', key: 'E', via: 'weird' }))).toMatch(/via/);
    expect(bad({ resource: 'a/b', steps: [{ do: 'sleep', ms: 1 }] })).toMatch(/resource/);
    expect(bad({ resource: 'myres', steps: [] })).toMatch(/steps/);
    expect(bad({ resource: 'myres', extra: true, steps: [{ do: 'sleep', ms: 1 }] })).toMatch(/extra|Unrecognized/i);
  });

  it('caps the number of steps', () => {
    const steps = Array.from({ length: MAX_STEPS + 1 }, () => ({ do: 'sleep', ms: 1 }));
    expect(bad({ resource: 'myres', steps })).toMatch(/steps/);
    expect(ok({ resource: 'myres', steps: steps.slice(0, MAX_STEPS) }).steps).toHaveLength(MAX_STEPS);
  });

  it('checks fields that need each other', () => {
    expect(bad({ steps: [{ do: 'restart' }] })).toMatch(/needs resource/);
    expect(bad(one({ do: 'press_key' }))).toMatch(/exactly one of key, control, command/);
    expect(bad(one({ do: 'press_key', key: 'E', command: 'x' }))).toMatch(/exactly one/);
    expect(bad(one({ do: 'nui_click', frame: 'x' }))).toMatch(/selector, text, or x and y/);
    expect(bad(one({ do: 'look_at' }))).toMatch(/aim target/);
    expect(bad(one({ do: 'wait_coords', x: 1, y: 2 }))).toMatch(/x, y and z/);
    expect(bad(one({ do: 'world_list', model: 'x', x: 1, y: 2, z: 3, min: 3, max: 1 }))).toMatch(/max is below min/);
    expect(bad(one({ do: 'press_key', key: 'E', expectRegex: true }))).toMatch(/expectRegex needs expect/);
  });

  it('refuses a regex the linear engine cannot run, at validation time', () => {
    expect(bad(one({ do: 'wait_log', pattern: '(a)\\1', regex: true }))).toMatch(/regex/i);
    expect(bad(one({ do: 'press_key', key: 'E', expect: '(?=x)', expectRegex: true }))).toMatch(/regex|lookaround/i);
    expect(bad(one({ do: 'expect', all: [{ kind: 'log', pattern: 'a(?!b)', regex: true }] }))).toMatch(/regex|lookaround|invalid/i);
  });

  it('a player assertion needs a snapshot step before it and something to compare', () => {
    const expectPlayer = { do: 'expect', all: [{ kind: 'player', accounts: { cash: { delta: 1 } } }] };
    expect(bad(one(expectPlayer))).toMatch(/no snapshot step named "start"/);
    expect(ok({ resource: 'myres', steps: [{ do: 'snapshot' }, expectPlayer] }).steps).toHaveLength(2);
    expect(bad({ resource: 'myres', steps: [{ do: 'snapshot', as: 'a' }, { do: 'expect', since: 'a', all: [{ kind: 'player', since: 'a' }] }] })).toMatch(/steps\[1\]/);
    expect(bad({ resource: 'myres', steps: [{ do: 'snapshot' }, { do: 'expect', all: [{ kind: 'player', unchanged: true, accounts: { cash: { delta: 0 } } }] }] })).toMatch(/unchanged cannot be combined/);
    expect(bad({ resource: 'myres', steps: [{ do: 'snapshot' }, { do: 'expect', all: [{ kind: 'player', accounts: { cash: {} } }] }] })).toMatch(/delta, min or max/);
  });

  it('requireScenario throws a tool error that lists the problems', () => {
    expect(() => requireScenario(one({ do: 'exec_lua' }))).toThrow(/not valid/);
  });
});

describe('review regressions: checks that cannot fail and unsafe names', () => {
  it('refuses a numeric matcher that holds for any change', async () => {
    const { parseScenario } = await import('../src/scenario/schema.js');
    const r = parseScenario({ steps: [{ do: 'snapshot' }, { do: 'expect', all: [{ kind: 'player', accounts: { cash: { min: -1000000000 } } }] }] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join('\n')).toMatch(/cannot fail/);
  });

  it('refuses a world check with min 0 and no max', async () => {
    const { parseScenario } = await import('../src/scenario/schema.js');
    const r = parseScenario({ steps: [{ do: 'expect', all: [{ kind: 'world', model: 'prop_bench_01a', x: 1, y: 2, z: 3, min: 0 }] }] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join('\n')).toMatch(/min 0 without max can never fail/);
  });

  it('refuses Windows device names and a trailing dot as scenario or resource names', async () => {
    const { isSafeScenarioName } = await import('../src/scenario/schema.js');
    for (const bad of ['con', 'NUL', 'nul.json', 'com1', 'Lpt9.x', 'aux', 'prn', 'name.']) expect(isSafeScenarioName(bad)).toBe(false);
    for (const good of ['console', 'nullable', 'com10', 'smoke', 'a.b']) expect(isSafeScenarioName(good)).toBe(true);
  });
});
