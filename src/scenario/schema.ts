// Scenario format: an ordered list of steps that run_scenario executes inside the server. The schema is the allow list:
// every step kind and every field is named here, objects are strict, and the kinds that run your own code or write to the
// player (exec_lua, server_command, client_command, resource_control, player writes), OS input, bringToFront and
// screenshots on every step do not exist, so they cannot be expressed.
import { z } from 'zod/v4';
import { FivemMcpError } from '../errors.js';
import { KEY_NAMES } from '../keys.js';
import { compileLogPattern } from '../tools/logTools.js';
import { buildAim } from '../world.js';

export const SCENARIO_VERSION = 1;
export const MAX_STEPS = 60;
export const MAX_ASSERTIONS = 20;
/** A saved scenario file is read only up to this size. */
export const MAX_SCENARIO_BYTES = 64 * 1024;
/** Whole run, restart included. */
export const MAX_SCENARIO_MS = 120_000;
/** Names of scenarios and of the resource folder they live in: starts with a letter, digit or _, so never "." or "..". */
export const SCENARIO_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
/**
 * Windows device names (con, nul, com1 and so on, also with an extension) and names ending in a dot: Win32 maps the first
 * to devices and strips the trailing dot, so the file written or read would not be the one named.
 */
const RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com\d|lpt\d|conin\$|conout\$)(?:\..*)?$|\.$/i;

/** True for a scenario or folder name that is safe on every file system this runs on. */
export function isSafeScenarioName(v: string): boolean {
  return SCENARIO_NAME_RE.test(v) && !RESERVED_NAME_RE.test(v);
}

const name = z.string().regex(SCENARIO_NAME_RE, 'letters, digits, _ . - (1 to 64 characters, not starting with . or -)');
const resourceName = z.string().regex(/^[\w.-]{1,64}$/, 'resource name: letters, digits, _ . -');
const snapshotName = z.string().regex(/^\w{1,32}$/, 'snapshot name: letters, digits, _ (1 to 32)');
const label = z.string().max(80).optional();
const player = z.number().int().min(1).optional();
const coord = z.number().min(-16000).max(16000);
const zCoord = z.number().min(-500).max(3000);
const modelName = z.union([z.string().regex(/^\w{1,64}$/), z.number().int()]);
const pattern = z.string().min(1).max(200);

const aim = {
  x: coord.optional(),
  y: coord.optional(),
  z: zCoord.optional(),
  coords: z.string().min(3).max(200).optional(),
  netId: z.number().int().min(1).max(65535).optional(),
  spawnId: z.string().regex(/^w\d{1,6}$/).optional(),
  model: modelName.optional(),
  radius: z.number().min(1).max(100).optional(),
};

/** What the input steps share with the input tools, minus screenshot and diffPlayer (the scenario does those itself). */
const verify = {
  settleMs: z.number().int().min(0).max(15000).optional(),
  expect: pattern.optional(),
  expectRegex: z.boolean().optional(),
  resource: resourceName.optional(),
};

const place = {
  x: coord.optional(),
  y: coord.optional(),
  z: zCoord.optional(),
  coords: z.string().min(3).max(200).optional(),
};

const strict = z.strictObject;

const worldCheckShape = {
  model: modelName,
  ...place,
  radius: z.number().min(0.5).max(100).optional(),
  min: z.number().int().min(0).max(50).optional(),
  max: z.number().int().min(0).max(50).optional(),
  types: z.array(z.enum(['object', 'ped', 'vehicle'])).min(1).max(3).optional(),
};

const numMatcher = strict({
  delta: z.number().int().min(-1e9).max(1e9).optional(),
  min: z.number().int().min(-1e9).max(1e9).optional(),
  max: z.number().int().min(-1e9).max(1e9).optional(),
})
  .refine((m) => m.delta !== undefined || m.min !== undefined || m.max !== undefined, { message: 'give delta, min or max' })
  .refine((m) => m.delta !== undefined || (m.min !== undefined && m.min > -1e9) || (m.max !== undefined && m.max < 1e9), {
    message: 'this matcher holds for any change, so it cannot fail: give delta, or a bound that some change would break',
  })
  .refine((m) => m.min === undefined || m.max === undefined || m.min <= m.max, { message: 'max is below min' });

export const assertionSchema = z.discriminatedUnion('kind', [
  strict({ kind: z.literal('noErrors'), resource: resourceName.optional() }),
  strict({
    kind: z.literal('log'),
    pattern,
    regex: z.boolean().optional(),
    minCount: z.number().int().min(1).max(100).optional(),
    sources: z.array(z.enum(['server', 'client', 'bridge'])).min(1).max(3).optional(),
    resource: resourceName.optional(),
    /** The line must NOT appear. */
    absent: z.boolean().optional(),
  }),
  strict({
    kind: z.literal('player'),
    /** Snapshot to compare with. Default "start". */
    since: snapshotName.optional(),
    player,
    accounts: z.record(z.string().regex(/^\w{1,32}$/), numMatcher).optional(),
    items: z.record(z.string().regex(/^[\w.-]{1,64}$/), numMatcher).optional(),
    job: strict({ name: z.string().regex(/^[\w-]{1,64}$/), grade: z.number().int().min(0).max(100).optional(), onDuty: z.boolean().optional() }).optional(),
    gang: strict({ name: z.string().regex(/^[\w-]{1,64}$/), grade: z.number().int().min(0).max(100).optional() }).optional(),
    /** Nothing changed since the snapshot (accounts, items, job, gang). Hunger, thirst and stress are ignored. */
    unchanged: z.boolean().optional(),
  }),
  strict({ kind: z.literal('ui'), frame: resourceName, state: z.enum(['open', 'closed']) }),
  strict({ kind: z.literal('world'), ...worldCheckShape, player }),
  strict({
    kind: z.literal('coords'),
    ...place,
    radius: z.number().min(0.5).max(500).optional(),
    flat: z.boolean().optional(),
    player,
  }),
]);

export const stepSchema = z.discriminatedUnion('do', [
  strict({
    do: z.literal('restart'),
    label,
    resource: resourceName.optional(),
    timeoutMs: z.number().int().min(1000).max(120000).optional(),
    settleMs: z.number().int().min(0).max(60000).optional(),
    runTests: z.boolean().optional(),
    thorough: z.boolean().optional(),
  }),
  strict({ do: z.literal('snapshot'), label, as: snapshotName.optional(), player }),
  strict({
    do: z.literal('teleport'),
    label,
    to: z.enum(['coords', 'waypoint', 'back']).optional(),
    ...place,
    heading: z.number().min(0).max(360).optional(),
    method: z.enum(['auto', 'command', 'native']).optional(),
    keepVehicle: z.boolean().optional(),
    player,
    ...verify,
  }),
  strict({ do: z.literal('set_waypoint'), label, x: coord.optional(), y: coord.optional(), clear: z.boolean().optional(), player }),
  strict({
    do: z.literal('look_at'),
    label,
    ...aim,
    offsetZ: z.number().min(-5).max(5).optional(),
    turnPed: z.boolean().optional(),
    player,
  }),
  strict({
    do: z.literal('press_key'),
    label,
    key: z.enum(KEY_NAMES).optional(),
    control: z.union([z.number().int().min(0).max(360), z.array(z.number().int().min(0).max(360)).min(1).max(4)]).optional(),
    command: z.string().regex(/^\+?[A-Za-z0-9_.:-]{1,64}$/).optional(),
    modifiers: z.array(z.enum(['SHIFT', 'CTRL'])).max(2).optional(),
    holdMs: z.number().int().min(0).max(2000).optional(),
    via: z.enum(['auto', 'control', 'command', 'nui']).optional(),
    player,
    ...verify,
  }),
  strict({
    do: z.literal('target'),
    label,
    option: z.string().min(1).max(100),
    ...aim,
    system: z.enum(['qb-target', 'ox_target']).optional(),
    waitMs: z.number().int().min(100).max(3000).optional(),
    focus: z.boolean().optional(),
    holdMs: z.number().int().min(1000).max(10000).optional(),
    player,
    ...verify,
  }),
  strict({
    do: z.literal('nui_click'),
    label,
    frame: resourceName.optional(),
    selector: z.string().min(1).max(300).optional(),
    text: z.string().min(1).max(200).optional(),
    index: z.number().int().min(0).max(49).optional(),
    x: z.number().int().min(0).max(20000).optional(),
    y: z.number().int().min(0).max(20000).optional(),
    imageWidth: z.number().int().min(1).max(10000).optional(),
    imageHeight: z.number().int().min(1).max(10000).optional(),
    imageLayer: z.enum(['ui', 'game']).optional(),
    button: z.enum(['left', 'right']).optional(),
    double: z.boolean().optional(),
    via: z.enum(['auto', 'cdp', 'dom']).optional(),
    player,
    ...verify,
  }),
  strict({
    do: z.literal('nui_type'),
    label,
    text: z.string().min(1).max(500),
    frame: resourceName.optional(),
    selector: z.string().min(1).max(300).optional(),
    field: z.string().min(1).max(200).optional(),
    index: z.number().int().min(0).max(49).optional(),
    clear: z.boolean().optional(),
    submit: z.boolean().optional(),
    via: z.enum(['auto', 'cdp']).optional(),
    player,
    ...verify,
  }),
  strict({
    do: z.literal('wait_log'),
    label,
    pattern,
    regex: z.boolean().optional(),
    sources: z.array(z.enum(['server', 'client', 'bridge'])).min(1).max(3).optional(),
    resource: resourceName.optional(),
    minLevel: z.enum(['info', 'warn', 'error']).optional(),
    timeoutMs: z.number().int().min(100).max(60000).optional(),
    /** "scenario" (default): any line since the scenario or its last restart. "now": only lines after this step starts. */
    since: z.enum(['scenario', 'now']).optional(),
  }),
  strict({
    do: z.literal('wait_ui'),
    label,
    frame: resourceName,
    state: z.enum(['open', 'closed']),
    timeoutMs: z.number().int().min(100).max(30000).optional(),
  }),
  strict({
    do: z.literal('wait_coords'),
    label,
    ...place,
    radius: z.number().min(0.5).max(500).optional(),
    flat: z.boolean().optional(),
    player,
    timeoutMs: z.number().int().min(100).max(60000).optional(),
  }),
  strict({ do: z.literal('world_list'), label, ...worldCheckShape, player }),
  strict({
    do: z.literal('run_test'),
    label,
    resource: resourceName.optional(),
    side: z.enum(['server', 'client', 'both']).optional(),
    player,
    timeoutMs: z.number().int().min(100).max(60000).optional(),
  }),
  strict({ do: z.literal('sleep'), label, ms: z.number().int().min(0).max(10000) }),
  strict({
    do: z.literal('expect'),
    label,
    all: z.array(assertionSchema).min(1).max(MAX_ASSERTIONS),
    /** Check again every 500 ms for up to this long before the step fails. Default 0. */
    withinMs: z.number().int().min(0).max(15000).optional(),
    /**
     * With withinMs, checks that only watch for errors or for unchanged state (noErrors, log absent, player unchanged) do not
     * hold up the next steps: they are watched alongside them and judged at the end of the scenario, covering at least
     * withinMs. true makes them block for the whole window, as positive checks do.
     */
    blocking: z.boolean().optional(),
  }),
]);

export const scenarioSchema = strict({
  version: z.literal(SCENARIO_VERSION).optional(),
  description: z.string().max(200).optional(),
  /** The resource under test: its errors count, the rest are reported as other errors. */
  resource: resourceName.optional(),
  /** Server id for steps that do not name a player. */
  player,
  /** Watch the logs this long after the last step. Default 2000 with the bridge channel, else 6000. 0 skips it. */
  drainMs: z.number().int().min(0).max(15000).optional(),
  steps: z.array(stepSchema).min(1).max(MAX_STEPS),
});

export type Step = z.infer<typeof stepSchema>;
export type Assertion = z.infer<typeof assertionSchema>;
export type Scenario = z.infer<typeof scenarioSchema>;
export type StepKind = Step['do'];

export const STEP_KINDS: readonly StepKind[] = [
  'restart', 'snapshot', 'teleport', 'set_waypoint', 'look_at', 'press_key', 'target', 'nui_click', 'nui_type',
  'wait_log', 'wait_ui', 'wait_coords', 'world_list', 'run_test', 'sleep', 'expect',
];

/** Steps that send input into the game (they count against the 5 per second limit and need the strict dev gate). */
export const INPUT_KINDS: ReadonlySet<StepKind> = new Set<StepKind>(['teleport', 'set_waypoint', 'look_at', 'press_key', 'target', 'nui_click', 'nui_type']);

const BANNED_KINDS: Record<string, string> = {
  exec_lua: 'it runs your own Lua. Write a test with MCPTest and use run_test, or call exec_lua yourself outside a scenario',
  server_command: 'it runs console commands. Use the resource_control or server_command tool yourself, outside a scenario',
  client_command: 'it runs F8 commands. Use the client_command tool yourself, outside a scenario',
  resource_control: 'it starts and stops resources. Use the restart step, which keeps the protected resource rules',
  player: 'player actions can change money, items and jobs. A scenario only reads the player: use a snapshot step and an expect step with a player assertion',
  screenshot: 'screenshots on every step are not allowed. Pass screenshotOnFail true to run_scenario to get one of the failing step',
  launch_client: 'it starts the game',
  nui_state: 'it is not a step. Use wait_ui or an expect step with a ui assertion',
  read_server_log: 'it is not a step. Use wait_log or an expect step with a log assertion',
  wait_for_log: 'use wait_log',
  restart_and_verify: 'use the restart step',
  run_scenario: 'scenarios cannot start scenarios',
  teleport_player: 'use teleport',
};

export class ScenarioError extends FivemMcpError<'SCENARIO_INVALID'> {
  constructor(message: string) {
    super('SCENARIO_INVALID', message);
  }
}

function pathOf(p: PropertyKey[]): string {
  return p.map((k, i) => (typeof k === 'number' ? `[${k}]` : i === 0 ? String(k) : `.${String(k)}`)).join('');
}

/** Targeted messages for the things a scenario must never hold, before the schema parse says only "invalid". */
function bannedProblems(raw: unknown): string[] {
  const out: string[] = [];
  if (typeof raw !== 'object' || raw === null) return out;
  const steps = (raw as { steps?: unknown }).steps;
  if (!Array.isArray(steps)) return out;
  steps.forEach((s, i) => {
    if (typeof s !== 'object' || s === null) return;
    const o = s as Record<string, unknown>;
    const at = `steps[${i}]`;
    if (typeof o['do'] === 'string' && Object.prototype.hasOwnProperty.call(BANNED_KINDS, o['do'])) {
      out.push(`${at}.do "${o['do']}" is not allowed in a scenario: ${BANNED_KINDS[o['do']]}`);
    }
    if (o['via'] === 'os') out.push(`${at}.via "os" is not allowed in a scenario: real OS input takes over the user's screen`);
    if ('bringToFront' in o) out.push(`${at}.bringToFront is not allowed in a scenario`);
    if ('screenshot' in o) out.push(`${at}.screenshot is not allowed on a step. Pass screenshotOnFail true to run_scenario to get one of the failing step`);
    if ('diffPlayer' in o) out.push(`${at}.diffPlayer is not a step field. Use a snapshot step and an expect step with a player assertion`);
    if ('force' in o) out.push(`${at}.force is not allowed in a scenario: protected resources stay protected`);
  });
  return out;
}

function checkRegex(problems: string[], at: string, pat: string): void {
  try {
    compileLogPattern(pat, true);
  } catch (e) {
    problems.push(`${at}: ${(e as Error).message}`);
  }
}

function checkPoint(problems: string[], at: string, a: { x?: number | undefined; y?: number | undefined; z?: number | undefined; coords?: string | undefined }, needZ = true): void {
  const hasXyz = a.x !== undefined || a.y !== undefined || a.z !== undefined;
  if (a.coords !== undefined && hasXyz) problems.push(`${at}: give x,y,z or coords, not both`);
  else if (a.coords === undefined && needZ && (a.x === undefined || a.y === undefined || a.z === undefined)) problems.push(`${at}: give x, y and z (or coords)`);
}

/** Checks that need more than one field or more than one step. Pure, no I/O. */
function semanticProblems(s: Scenario): string[] {
  const problems: string[] = [];
  const snapshots = new Set<string>();
  s.steps.forEach((st, i) => {
    const at = `steps[${i}] (${st.do})`;
    switch (st.do) {
      case 'restart':
        if ((st.resource ?? s.resource) === undefined) problems.push(`${at}: needs resource (here or on the scenario)`);
        break;
      case 'snapshot':
        snapshots.add(st.as ?? 'start');
        break;
      case 'press_key': {
        const given = [st.key !== undefined, st.control !== undefined, st.command !== undefined].filter(Boolean).length;
        if (given !== 1) problems.push(`${at}: give exactly one of key, control, command`);
        break;
      }
      case 'look_at':
        try {
          buildAim(st, true);
        } catch (e) {
          problems.push(`${at}: ${(e as Error).message}`);
        }
        break;
      case 'target':
        try {
          buildAim(st, false);
        } catch (e) {
          problems.push(`${at}: ${(e as Error).message}`);
        }
        break;
      case 'nui_click':
        if (st.selector === undefined && st.text === undefined && (st.x === undefined || st.y === undefined)) problems.push(`${at}: give selector, text, or x and y`);
        break;
      case 'teleport':
        if ((st.to ?? 'coords') === 'coords') checkPoint(problems, at, st, false);
        break;
      case 'wait_log':
        if (st.regex === true) checkRegex(problems, at, st.pattern);
        break;
      case 'wait_coords':
        checkPoint(problems, at, st);
        break;
      case 'world_list':
        checkPoint(problems, at, st);
        break;
      case 'run_test':
        if ((st.resource ?? s.resource) === undefined) problems.push(`${at}: needs resource (here or on the scenario)`);
        break;
      case 'expect':
        if (st.blocking !== undefined && (st.withinMs ?? 0) === 0) problems.push(`${at}: blocking only matters with withinMs above 0`);
        st.all.forEach((a, j) => {
          const aat = `${at} all[${j}] (${a.kind})`;
          if (a.kind === 'log' && a.regex === true) checkRegex(problems, aat, a.pattern);
          if (a.kind === 'world') checkPoint(problems, aat, a);
          if (a.kind === 'coords') checkPoint(problems, aat, a);
          if (a.kind === 'player') {
            const parts = [a.accounts, a.items, a.job, a.gang, a.unchanged === true ? true : undefined].filter((x) => x !== undefined).length;
            if (parts === 0) problems.push(`${aat}: give accounts, items, job, gang or unchanged`);
            if (a.unchanged === true && parts > 1) problems.push(`${aat}: unchanged cannot be combined with accounts, items, job or gang`);
            const since = a.since ?? 'start';
            if (!snapshots.has(since)) problems.push(`${aat}: no snapshot step named "${since}" comes before it`);
          }
          if (a.kind === 'world' && a.min !== undefined && a.max !== undefined && a.max < a.min) problems.push(`${aat}: max is below min`);
          if (a.kind === 'world' && a.min === 0 && a.max === undefined) problems.push(`${aat}: min 0 without max can never fail. Give max (max 0 means none there)`);
        });
        break;
      default:
        break;
    }
    if (st.do === 'world_list' && st.min !== undefined && st.max !== undefined && st.max < st.min) problems.push(`${at}: max is below min`);
    if (st.do === 'world_list' && st.min === 0 && st.max === undefined) problems.push(`${at}: min 0 without max can never fail. Give max (max 0 means none there)`);
    if (st.do === 'press_key' || st.do === 'teleport' || st.do === 'target' || st.do === 'nui_click' || st.do === 'nui_type') {
      if (st.expectRegex !== undefined && st.expect === undefined) problems.push(`${at}: expectRegex needs expect`);
      else if (st.expectRegex === true && st.expect !== undefined) checkRegex(problems, `${at}.expect`, st.expect);
    }
  });
  return problems;
}

export type ParseResult = { ok: true; scenario: Scenario } | { ok: false; errors: string[] };

/** Validates a scenario given as data (never code). All problems are listed, banned things first, with their paths. */
export function parseScenario(raw: unknown): ParseResult {
  const banned = bannedProblems(raw);
  if (banned.length > 0) return { ok: false, errors: banned };
  const r = scenarioSchema.safeParse(raw);
  if (!r.success) {
    const seen = new Set<string>();
    const errors: string[] = [];
    for (const i of r.error.issues) {
      const line = `${pathOf(i.path) || '(scenario)'}: ${i.message}`;
      if (!seen.has(line)) {
        seen.add(line);
        errors.push(line);
      }
      if (errors.length >= 12) break;
    }
    return { ok: false, errors };
  }
  const problems = semanticProblems(r.data);
  if (problems.length > 0) return { ok: false, errors: problems.slice(0, 12) };
  return { ok: true, scenario: r.data };
}

/** Like parseScenario, but throws a ScenarioError (a tool error with the list of problems). */
export function requireScenario(raw: unknown): Scenario {
  const r = parseScenario(raw);
  if (!r.ok) {
    throw new ScenarioError(
      `the scenario is not valid:\n- ${r.errors.join('\n- ')}\nStep kinds: ${STEP_KINDS.join(', ')}. Check the field names and values.`,
    );
  }
  return r.scenario;
}
