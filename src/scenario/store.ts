// Saved scenarios: <scenariosDir>/<resource>/<name>.json, outside the resources folder. Names are limited to a safe
// pattern, every path is checked to stay under the folder (also after symlinks), files are capped at 64 KB, regular files
// only, and a file is validated by the same schema as an inline scenario every time it is loaded.
import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readdir, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isInside } from '../config.js';
import type { Config } from '../types.js';
import { FivemMcpError } from '../errors.js';
import { MAX_SCENARIO_BYTES, SCENARIO_NAME_RE, ScenarioError, isSafeScenarioName, parseScenario, requireScenario } from './schema.js';
import type { Scenario } from './schema.js';

export interface LoadedScenario {
  scenario: Scenario;
  resource: string;
  name: string;
  /** SHA-256 of the file bytes. */
  sha256: string;
  bytes: number;
  /** Path relative to the scenarios folder, with forward slashes. */
  file: string;
}

/** The folder of saved scenarios. */
export function scenariosDirOf(config: Pick<Config, 'projectRoot' | 'scenariosDir' | 'resourcesDir'>): string {
  const dir = resolve(config.scenariosDir ?? join(config.projectRoot, 'scenarios'));
  if (isInside(config.resourcesDir, dir) || isInside(dir, config.resourcesDir)) {
    throw new FivemMcpError('CONFIG', 'the scenarios folder must be outside the resources folder: set scenariosDir to another place');
  }
  return dir;
}

export function sha256Of(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/** JSON with sorted keys, so the same scenario always has the same hash. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (typeof v === 'object' && v !== null) {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

/** Hash of a scenario given inline (no file bytes exist). */
export function scenarioHash(s: Scenario): string {
  return sha256Of(canonicalJson(s));
}

function checkName(what: string, v: string): void {
  if (!SCENARIO_NAME_RE.test(v)) {
    throw new FivemMcpError('BAD_ARGS', `${what} "${v.slice(0, 40)}" is not allowed: letters, digits, _ . - only (1 to 64 characters), not starting with . or -`);
  }
  if (!isSafeScenarioName(v)) {
    throw new FivemMcpError('BAD_ARGS', `${what} "${v.slice(0, 40)}" is not allowed: Windows device names (con, nul, aux, prn, com1, lpt1 and the like) and names ending in a dot cannot be files`);
  }
}

/**
 * The scenarios folder must not lie inside the resources folder after links and junctions are resolved either, or a
 * script under test could plant steps. Only folders that exist can be resolved: a missing one cannot be a link.
 */
async function assertOutsideResources(config: Pick<Config, 'resourcesDir'>, dir: string): Promise<void> {
  const real = async (p: string): Promise<string> => realpath(p).catch(() => resolve(p));
  const [d, r] = await Promise.all([real(dir), real(config.resourcesDir)]);
  if (isInside(r, d) || isInside(d, r)) {
    throw new FivemMcpError('CONFIG', 'the scenarios folder must be outside the resources folder (also after links are resolved): set scenariosDir to another place');
  }
}

/** The file path of a scenario, checked to lie below the scenarios folder. Throws BAD_ARGS for any name that could escape it. */
export function scenarioPath(config: Pick<Config, 'projectRoot' | 'scenariosDir' | 'resourcesDir'>, resource: string, name: string): string {
  checkName('resource', resource);
  checkName('name', name);
  const dir = scenariosDirOf(config);
  const file = resolve(dir, resource, `${name}.json`);
  const rel = relative(dir, file);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) throw new FivemMcpError('BAD_ARGS', 'the scenario path leaves the scenarios folder');
  return file;
}

async function readCapped(file: string): Promise<Buffer> {
  const st = await lstat(file);
  if (st.isSymbolicLink()) throw new FivemMcpError('BAD_ARGS', 'a scenario file may not be a symbolic link');
  if (!st.isFile()) throw new FivemMcpError('BAD_ARGS', 'a scenario must be a regular file');
  if (st.size > MAX_SCENARIO_BYTES) throw new ScenarioError(`the scenario file is ${st.size} bytes: the limit is ${MAX_SCENARIO_BYTES}`);
  // Read at most limit + 1 bytes so a file that grows between the check and the read is still caught.
  const fh = await open(file, 'r');
  try {
    const buf = Buffer.alloc(MAX_SCENARIO_BYTES + 1);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    if (bytesRead > MAX_SCENARIO_BYTES) throw new ScenarioError(`the scenario file is larger than ${MAX_SCENARIO_BYTES} bytes`);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/** After symlinks are resolved the file must still be below the (resolved) scenarios folder. */
async function assertRealInside(dir: string, file: string): Promise<void> {
  const [d, f] = await Promise.all([realpath(dir), realpath(file)]);
  if (!isInside(d, f)) throw new FivemMcpError('BAD_ARGS', 'the scenario path leaves the scenarios folder');
}

/** Reads, size-checks, hashes and validates one saved scenario. Throws ScenarioError listing every problem. */
export async function loadScenario(config: Pick<Config, 'projectRoot' | 'scenariosDir' | 'resourcesDir'>, resource: string, name: string): Promise<LoadedScenario> {
  const file = scenarioPath(config, resource, name);
  const dir = scenariosDirOf(config);
  let buf: Buffer;
  try {
    await assertOutsideResources(config, dir);
    buf = await readCapped(file);
    await assertRealInside(dir, file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new FivemMcpError('SCENARIO_NOT_FOUND', `no saved scenario "${resource}/${name}". list_scenarios shows what exists, save_scenario writes one`);
    }
    throw e;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(buf.toString('utf8'));
  } catch (e) {
    throw new ScenarioError(`the scenario file ${resource}/${name}.json is not JSON: ${(e as Error).message.slice(0, 120)}`);
  }
  const scenario = requireScenario(raw);
  if (scenario.resource !== undefined && scenario.resource !== resource) {
    throw new ScenarioError(`the file is in the folder of "${resource}" but says resource "${scenario.resource}"`);
  }
  return { scenario: { ...scenario, resource }, resource, name, sha256: sha256Of(buf), bytes: buf.length, file: `${resource}/${name}.json` };
}

export interface SavedInfo {
  resource: string;
  name: string;
  sha256: string;
  bytes: number;
  file: string;
  overwritten: boolean;
  previousSha256?: string;
}

/** Validates and writes a scenario below the scenarios folder. An existing file needs overwrite true. */
export async function saveScenario(
  config: Pick<Config, 'projectRoot' | 'scenariosDir' | 'resourcesDir'>,
  resource: string,
  name: string,
  raw: unknown,
  overwrite: boolean,
): Promise<SavedInfo> {
  const file = scenarioPath(config, resource, name);
  const parsed = parseScenario(raw);
  if (!parsed.ok) throw new ScenarioError(`the scenario is not valid:\n- ${parsed.errors.join('\n- ')}`);
  if (parsed.scenario.resource !== undefined && parsed.scenario.resource !== resource) {
    throw new ScenarioError(`the scenario says resource "${parsed.scenario.resource}" but it is saved for "${resource}"`);
  }
  const body = `${JSON.stringify({ version: 1, ...parsed.scenario, resource }, null, 2)}\n`;
  const bytes = Buffer.from(body, 'utf8');
  if (bytes.length > MAX_SCENARIO_BYTES) throw new ScenarioError(`the scenario is ${bytes.length} bytes: the limit is ${MAX_SCENARIO_BYTES}`);
  const dir = scenariosDirOf(config);
  await assertOutsideResources(config, dir);
  await mkdir(dirname(file), { recursive: true });
  // The folder may now exist as a link to somewhere else: check where it really is before writing.
  const realDir = await realpath(dirname(file));
  if (!isInside(await realpath(dir), realDir)) throw new FivemMcpError('BAD_ARGS', 'the scenario folder leaves the scenarios folder');
  let previous: string | undefined;
  try {
    const st = await lstat(file);
    if (st.isSymbolicLink() || !st.isFile()) throw new FivemMcpError('BAD_ARGS', 'the scenario path is not a regular file');
    previous = sha256Of(await readCapped(file).catch(() => Buffer.alloc(0)));
    if (!overwrite) {
      throw new FivemMcpError('SCENARIO_EXISTS', `the scenario "${resource}/${name}" already exists (sha256 ${previous.slice(0, 12)}). Pass overwrite true to replace it`);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, bytes, { flag: 'wx' });
  await rename(tmp, file);
  return { resource, name, sha256: sha256Of(bytes), bytes: bytes.length, file: `${resource}/${name}.json`, overwritten: previous !== undefined, ...(previous !== undefined ? { previousSha256: previous } : {}) };
}

export interface ListedScenario {
  resource: string;
  name: string;
  bytes: number;
  steps?: number;
  description?: string;
  sha256?: string;
  /** Why the file cannot run (not valid JSON, schema problems). */
  problem?: string;
}

const MAX_LISTED = 200;

/** Lists saved scenarios, optionally of one resource. Invalid files are listed with their problem, not hidden. */
export async function listScenarios(config: Pick<Config, 'projectRoot' | 'scenariosDir' | 'resourcesDir'>, resource?: string): Promise<{ scenarios: ListedScenario[]; dir: string; truncated: boolean }> {
  const dir = scenariosDirOf(config);
  if (resource !== undefined) checkName('resource', resource);
  const out: ListedScenario[] = [];
  let truncated = false;
  let resources: string[];
  try {
    resources = resource !== undefined ? [resource] : (await readdir(dir, { withFileTypes: true })).filter((d) => d.isDirectory() && SCENARIO_NAME_RE.test(d.name)).map((d) => d.name);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { scenarios: [], dir, truncated: false };
    throw e;
  }
  for (const res of resources.sort()) {
    let files: string[];
    try {
      files = (await readdir(join(dir, res), { withFileTypes: true })).filter((f) => f.isFile() && f.name.endsWith('.json') && SCENARIO_NAME_RE.test(f.name.slice(0, -5))).map((f) => f.name.slice(0, -5));
    } catch {
      continue;
    }
    for (const name of files.sort()) {
      if (out.length >= MAX_LISTED) {
        truncated = true;
        break;
      }
      try {
        const l = await loadScenario(config, res, name);
        out.push({
          resource: res,
          name,
          bytes: l.bytes,
          steps: l.scenario.steps.length,
          sha256: l.sha256,
          ...(l.scenario.description !== undefined ? { description: l.scenario.description } : {}),
        });
      } catch (e) {
        const bytes = await stat(join(dir, res, `${name}.json`)).then((s) => s.size, () => 0);
        out.push({ resource: res, name, bytes, problem: (e as Error).message.replace(/\s+/g, ' ').slice(0, 300) });
      }
    }
  }
  return { scenarios: out, dir, truncated };
}

/** Finds the resource of a scenario name when the caller gave only the name. Throws when it is missing or ambiguous. */
export async function resolveResource(config: Pick<Config, 'projectRoot' | 'scenariosDir' | 'resourcesDir'>, name: string): Promise<string> {
  checkName('name', name);
  const { scenarios } = await listScenarios(config);
  const hits = scenarios.filter((s) => s.name === name);
  if (hits.length === 0) throw new FivemMcpError('SCENARIO_NOT_FOUND', `no saved scenario named "${name}". list_scenarios shows what exists`);
  if (hits.length > 1) throw new FivemMcpError('BAD_ARGS', `the name "${name}" exists for several resources (${hits.map((h) => h.resource).join(', ')}): pass resource`);
  return hits[0]!.resource;
}
