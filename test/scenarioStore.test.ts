import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { MAX_SCENARIO_BYTES } from '../src/scenario/schema.js';
import { listScenarios, loadScenario, resolveResource, saveScenario, scenarioHash, scenarioPath, scenariosDirOf, sha256Of } from '../src/scenario/store.js';

let dir: string;
let config: ReturnType<typeof loadConfig>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fdm-store-'));
  config = loadConfig({ env: {}, projectRoot: dir, configPath: join(dir, 'cfg.json') });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const sc = (over: Record<string, unknown> = {}) => ({ resource: 'myres', description: 'd', steps: [{ do: 'sleep', ms: 1 }], ...over });

describe('scenarios folder', () => {
  it('defaults next to the config file and honours scenariosDir and FIVEM_SCENARIOS_DIR', () => {
    expect(config.scenariosDir).toBe(join(dir, 'scenarios'));
    expect(scenariosDirOf(config)).toBe(join(dir, 'scenarios'));
    const other = join(dir, 'elsewhere');
    expect(loadConfig({ env: { FIVEM_SCENARIOS_DIR: other }, projectRoot: dir, configPath: join(dir, 'cfg.json') }).scenariosDir).toBe(other);
    writeFileSync(join(dir, 'cfg2.json'), JSON.stringify({ scenariosDir: 'my-scenarios' }));
    expect(loadConfig({ env: {}, projectRoot: dir, configPath: join(dir, 'cfg2.json') }).scenariosDir).toBe(join(dir, 'my-scenarios'));
  });
  it('refuses a folder inside the resources folder, and a resources folder inside it', () => {
    const res = join(dir, 'res');
    expect(() => loadConfig({ env: { FIVEM_RESOURCES_DIR: res, FIVEM_SCENARIOS_DIR: join(res, 'x') }, projectRoot: dir, configPath: join(dir, 'cfg.json') })).toThrow(/outside the resources folder/);
    expect(() => loadConfig({ env: { FIVEM_RESOURCES_DIR: join(dir, 'a', 'res'), FIVEM_SCENARIOS_DIR: dir }, projectRoot: dir, configPath: join(dir, 'cfg.json') })).toThrow(/outside the resources folder/);
    expect(() => scenariosDirOf({ ...config, scenariosDir: join(config.resourcesDir, 'x') })).toThrow(/outside the resources folder/);
  });
});

describe('path safety', () => {
  it.each(['..', '.', '../x', 'a/b', 'a\\b', '.hidden', '-x', '', 'x'.repeat(65), 'a b', 'a:b', 'con\0'])('refuses the name %j', (name) => {
    expect(() => scenarioPath(config, 'myres', name)).toThrow(/not allowed/);
    expect(() => scenarioPath(config, name, 'ok')).toThrow(/not allowed/);
  });
  it('builds <dir>/<resource>/<name>.json for a safe name', () => {
    expect(scenarioPath(config, 'my_res-1', 'claim.v2')).toBe(join(dir, 'scenarios', 'my_res-1', 'claim.v2.json'));
  });
  it('save refuses traversal in resource and name and writes nothing outside', async () => {
    await expect(saveScenario(config, '..', 'x', sc(), false)).rejects.toThrow(/not allowed/);
    await expect(saveScenario(config, 'myres', '../../evil', sc(), false)).rejects.toThrow(/not allowed/);
    expect(existsSync(join(dir, 'evil.json'))).toBe(false);
    await expect(loadScenario(config, 'myres', '../cfg')).rejects.toThrow(/not allowed/);
  });
  it('refuses a scenario file that is a symbolic link (when the platform allows making one)', async () => {
    mkdirSync(join(dir, 'scenarios', 'myres'), { recursive: true });
    writeFileSync(join(dir, 'outside.json'), JSON.stringify(sc()));
    try {
      symlinkSync(join(dir, 'outside.json'), join(dir, 'scenarios', 'myres', 'link.json'));
    } catch {
      return; // no permission to make links here
    }
    await expect(loadScenario(config, 'myres', 'link')).rejects.toThrow(/symbolic link/);
  });
});

describe('save, load, list', () => {
  it('saves a valid scenario, prints the sha256 of the file, and loads it back with the same hash', async () => {
    const saved = await saveScenario(config, 'myres', 'one', sc(), false);
    expect(saved.file).toBe('myres/one.json');
    expect(saved.overwritten).toBe(false);
    const bytes = readFileSync(join(dir, 'scenarios', 'myres', 'one.json'));
    expect(saved.sha256).toBe(sha256Of(bytes));
    const l = await loadScenario(config, 'myres', 'one');
    expect(l.sha256).toBe(saved.sha256);
    expect(l.scenario.steps).toHaveLength(1);
    expect(l.scenario.resource).toBe('myres');
  });
  it('fills in the resource, and refuses a different one', async () => {
    await saveScenario(config, 'myres', 'noRes', { steps: [{ do: 'sleep', ms: 1 }] }, false);
    expect((await loadScenario(config, 'myres', 'noRes')).scenario.resource).toBe('myres');
    await expect(saveScenario(config, 'myres', 'x', sc({ resource: 'other' }), false)).rejects.toThrow(/saved for "myres"/);
  });
  it('an existing file needs overwrite and shows both hashes', async () => {
    const a = await saveScenario(config, 'myres', 'one', sc(), false);
    await expect(saveScenario(config, 'myres', 'one', sc({ description: 'changed' }), false)).rejects.toThrow(/overwrite true/);
    const b = await saveScenario(config, 'myres', 'one', sc({ description: 'changed' }), true);
    expect(b.overwritten).toBe(true);
    expect(b.previousSha256).toBe(a.sha256);
    expect(b.sha256).not.toBe(a.sha256);
  });
  it('refuses an invalid scenario with the list of problems and writes no file', async () => {
    await expect(saveScenario(config, 'myres', 'bad', sc({ steps: [{ do: 'exec_lua', code: 'x' }] }), false)).rejects.toThrow(/exec_lua/);
    expect(existsSync(join(dir, 'scenarios', 'myres', 'bad.json'))).toBe(false);
  });
  it('validates again on every load: a hand edited file with a banned step is refused', async () => {
    await saveScenario(config, 'myres', 'one', sc(), false);
    writeFileSync(join(dir, 'scenarios', 'myres', 'one.json'), JSON.stringify(sc({ steps: [{ do: 'server_command', command: 'quit' }] })));
    await expect(loadScenario(config, 'myres', 'one')).rejects.toThrow(/server_command/);
    writeFileSync(join(dir, 'scenarios', 'myres', 'one.json'), '{not json');
    await expect(loadScenario(config, 'myres', 'one')).rejects.toThrow(/not JSON/);
    writeFileSync(join(dir, 'scenarios', 'myres', 'one.json'), JSON.stringify(sc({ resource: 'other' })));
    await expect(loadScenario(config, 'myres', 'one')).rejects.toThrow(/says resource "other"/);
  });
  it('caps the file size on load and on save', async () => {
    mkdirSync(join(dir, 'scenarios', 'myres'), { recursive: true });
    writeFileSync(join(dir, 'scenarios', 'myres', 'big.json'), ' '.repeat(MAX_SCENARIO_BYTES + 1));
    await expect(loadScenario(config, 'myres', 'big')).rejects.toThrow(/limit is/);
    const steps = Array.from({ length: 60 }, (_, i) => ({ do: 'sleep', ms: 1, label: `${i}`.padEnd(80, 'x') }));
    const r = await saveScenario(config, 'myres', 'many', { resource: 'myres', steps }, false);
    expect(r.bytes).toBeLessThanOrEqual(MAX_SCENARIO_BYTES);
    await expect(saveScenario(config, 'myres', 'huge', { resource: 'myres', description: 'x'.repeat(100), steps: Array.from({ length: 60 }, () => ({ do: 'expect', all: Array.from({ length: 20 }, () => ({ kind: 'log', pattern: 'p'.repeat(200) })) })) }, false)).rejects.toThrow(/limit is/);
  });
  it('a missing scenario says how to find or make one', async () => {
    await expect(loadScenario(config, 'myres', 'nope')).rejects.toThrow(/list_scenarios/);
  });
  it('lists scenarios, also broken ones with their problem, and finds a resource by name', async () => {
    await saveScenario(config, 'myres', 'a', sc(), false);
    await saveScenario(config, 'other', 'b', sc({ resource: 'other', description: undefined }), false);
    writeFileSync(join(dir, 'scenarios', 'other', 'broken.json'), '{nope');
    writeFileSync(join(dir, 'scenarios', 'other', 'notes.txt'), 'x');
    writeFileSync(join(dir, 'scenarios', 'other', '.hidden.json'), '{}');
    const all = await listScenarios(config);
    expect(all.scenarios.map((s) => `${s.resource}/${s.name}`)).toEqual(['myres/a', 'other/b', 'other/broken']);
    expect(all.scenarios[0]).toMatchObject({ steps: 1, description: 'd' });
    expect(all.scenarios[2]!.problem).toMatch(/not JSON/);
    expect((await listScenarios(config, 'other')).scenarios).toHaveLength(2);
    expect(await resolveResource(config, 'b')).toBe('other');
    await saveScenario(config, 'other', 'a', sc({ resource: 'other' }), false);
    await expect(resolveResource(config, 'a')).rejects.toThrow(/several resources/);
    await expect(resolveResource(config, 'zzz')).rejects.toThrow(/no saved scenario/);
    expect((await listScenarios({ ...config, scenariosDir: join(dir, 'none') })).scenarios).toEqual([]);
  });
  it('the inline hash does not depend on key order', () => {
    const a = scenarioHash({ resource: 'r', steps: [{ do: 'sleep', ms: 1 }] });
    const b = scenarioHash({ steps: [{ ms: 1, do: 'sleep' }], resource: 'r' } as never);
    expect(a).toBe(b);
  });
});

describe('review regressions: device names and linked folders', () => {
  it.each(['con', 'NUL', 'aux', 'com1', 'lpt3', 'nul.backup', 'x.'])('refuses the reserved name %j as scenario and resource', async (name) => {
    expect(() => scenarioPath(config, 'myres', name)).toThrow(/Windows device names/);
    expect(() => scenarioPath(config, name, 'ok')).toThrow(/Windows device names/);
    await expect(saveScenario(config, 'myres', name, sc(), false)).rejects.toThrow(/Windows device names/);
  });

  it('refuses a scenarios folder that is a link into the resources folder', async () => {
    const resourcesDir = join(dir, 'res');
    const target = join(resourcesDir, 'planted');
    mkdirSync(target, { recursive: true });
    const link = join(dir, 'linked-scenarios');
    try {
      symlinkSync(target, link, 'junction');
    } catch {
      return; // No permission to create links on this machine: nothing to test.
    }
    const linked = { ...config, resourcesDir, scenariosDir: link };
    await expect(saveScenario(linked, 'myres', 'one', sc(), false)).rejects.toThrow(/outside the resources folder \(also after links are resolved\)/);
    expect(existsSync(join(target, 'myres', 'one.json'))).toBe(false);
  });
});
