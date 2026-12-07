import { rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetInputState } from '../src/input.js';
import { clearSnapshots } from '../src/playerState.js';
import { createServer } from '../src/server.js';
import { INSTRUCTIONS } from '../src/server.js';
import { makeKit } from './scenarioKit.js';
import type { Kit } from './scenarioKit.js';

type Part = { type: string; text?: string };
type Res = { content: Part[]; isError?: boolean };
type Reg = Record<string, { handler: (a: unknown, c: unknown) => Promise<Res>; inputSchema: { safeParse: (v: unknown) => { success: boolean } }; description: string }>;

let kit: Kit;
beforeEach(() => {
  resetInputState();
  clearSnapshots();
  kit = makeKit();
});
afterEach(() => rmSync(kit.dir, { recursive: true, force: true }));

const tools = (): Reg => (createServer(kit.ctx) as unknown as { _registeredTools: Reg })._registeredTools;
const call = (name: string, args: Record<string, unknown>) => tools()[name]!.handler(args, {});
const text = (r: Res) => r.content.map((c) => c.text ?? '').join('\n');

const SC = { resource: 'myres', drainMs: 0, steps: [{ do: 'snapshot' }, { do: 'press_key', key: 'E', settleMs: 0 }, { do: 'expect', all: [{ kind: 'player', unchanged: true }] }] };

describe('save_scenario, list_scenarios, run_scenario by name', () => {
  it('writes once, lists it with its sha256, and runs it with one call', async () => {
    const saved = await call('save_scenario', { resource: 'myres', name: 'smoke', scenario: SC });
    expect(saved.isError).toBeUndefined();
    const sha = /sha256 ([0-9a-f]{64})/.exec(text(saved))![1]!;
    expect(text(saved)).toMatch(/SAVED myres\/smoke\.json/);

    const listed = text(await call('list_scenarios', {}));
    expect(listed).toMatch(/1 scenario\(s\)/);
    expect(listed).toContain(sha);
    expect(listed).toMatch(/UNTRUSTED_LOG/);

    const r = await call('run_scenario', { name: 'smoke' });
    expect(r.isError).toBeUndefined();
    const t = text(r);
    expect(t).toMatch(/^SCENARIO PASS_WEAK myres\/smoke: 3 of 3 steps passed/);
    expect(t).toContain(`sha256 ${sha} (saved file)`);
    // Same call with the resource given, and the file is checked again on each run.
    expect(text(await call('run_scenario', { name: 'smoke', resource: 'myres' }))).toMatch(/^SCENARIO PASS/);
  });

  it('save refuses an existing name without overwrite and a banned step with a reason', async () => {
    await call('save_scenario', { resource: 'myres', name: 'a', scenario: SC });
    const again = await call('save_scenario', { resource: 'myres', name: 'a', scenario: SC });
    expect(again.isError).toBe(true);
    expect(text(again)).toMatch(/overwrite true/);
    expect(text(await call('save_scenario', { resource: 'myres', name: 'a', scenario: SC, overwrite: true }))).toMatch(/REPLACED/);
    const banned = await call('save_scenario', { resource: 'myres', name: 'b', scenario: { steps: [{ do: 'exec_lua', code: 'x' }] } });
    expect(banned.isError).toBe(true);
    expect(text(banned)).toMatch(/exec_lua" is not allowed/);
    const trav = await call('save_scenario', { resource: 'myres', name: '../x', scenario: SC });
    expect(trav.isError).toBe(true);
  });

  it('run_scenario with an invalid inline scenario or with both or neither of name and scenario is a tool error before anything runs', async () => {
    const bad = await call('run_scenario', { scenario: { resource: 'myres', steps: [{ do: 'press_key', key: 'E', via: 'os' }] } });
    expect(bad.isError).toBe(true);
    expect(text(bad)).toMatch(/via "os" is not allowed/);
    expect((await call('run_scenario', {})).isError).toBe(true);
    expect((await call('run_scenario', { name: 'x', scenario: SC })).isError).toBe(true);
    expect((await call('run_scenario', { name: 'missing' })).isError).toBe(true);
    expect(kit.calls).toEqual([]);
  });

  it('validateOnly shows the plan and the hash and touches nothing', async () => {
    const r = await call('run_scenario', { scenario: SC, validateOnly: true });
    const t = text(r);
    expect(t).toMatch(/SCENARIO VALID inline scenario: 3 step\(s\), sha256 [0-9a-f]{64}\. Nothing was run\./);
    expect(t).toMatch(/\| 2 press_key/);
    expect(kit.calls).toEqual([]);
  });

  it('an inline scenario takes the resource argument when the scenario names none', async () => {
    const r = await call('run_scenario', { resource: 'myres', scenario: { drainMs: 0, steps: [{ do: 'sleep', ms: 1 }] } });
    expect(text(r)).toMatch(/^SCENARIO PASS_WEAK inline scenario \(myres\)/);
  });

  it('a second run while one is running is INPUT_BUSY', async () => {
    const slow = call('run_scenario', { scenario: { resource: 'myres', drainMs: 0, steps: [{ do: 'sleep', ms: 200 }] } });
    await new Promise((r) => setTimeout(r, 30));
    const second = await call('run_scenario', { scenario: { resource: 'myres', drainMs: 0, steps: [{ do: 'sleep', ms: 1 }] } });
    expect(second.isError).toBe(true);
    expect(text(second)).toMatch(/nother input action is still running/);
    expect(text(await slow)).toMatch(/^SCENARIO /);
  });

  it('a file edited on disk is validated on the next run', async () => {
    await call('save_scenario', { resource: 'myres', name: 'edit', scenario: SC });
    const { writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    writeFileSync(join(kit.dir, 'scenarios', 'myres', 'edit.json'), JSON.stringify({ resource: 'myres', steps: [{ do: 'resource_control', action: 'stop' }] }));
    const r = await call('run_scenario', { name: 'edit', resource: 'myres' });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/resource_control" is not allowed/);
  });
});

describe('tool schemas and texts', () => {
  it('run_scenario takes loose data and validates it with the scenario schema, the other args are typed', () => {
    const s = tools()['run_scenario']!.inputSchema;
    expect(s.safeParse({ name: 'ok' }).success).toBe(true);
    expect(s.safeParse({ name: '../x' }).success).toBe(false);
    expect(s.safeParse({ scenario: { steps: [] }, screenshotOnFail: 'yes' }).success).toBe(false);
    const save = tools()['save_scenario']!.inputSchema;
    expect(save.safeParse({ resource: 'a', name: 'b', scenario: {} }).success).toBe(true);
    expect(save.safeParse({ resource: '..', name: 'b', scenario: {} }).success).toBe(false);
  });

  it('descriptions name the banned things and the humanized rules hold', () => {
    const d = tools()['run_scenario']!.description;
    for (const w of ['exec_lua', 'server_command', 'client_command', 'resource_control', 'via os', 'bringToFront', 'PASS_WEAK', 'ABORTED']) expect(d).toContain(w);
    for (const [name, t] of Object.entries({ run_scenario: d, save_scenario: tools()['save_scenario']!.description, list_scenarios: tools()['list_scenarios']!.description, added_instructions: INSTRUCTIONS.split('\n').filter((l) => /run_scenario/.test(l)).join(' ') })) {
      expect(t, name).not.toMatch(/[—–·→;]/);
    }
    expect(INSTRUCTIONS).toMatch(/run_scenario/);
  });
});
