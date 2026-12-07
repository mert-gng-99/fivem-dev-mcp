// teleport, set_waypoint, look_at, world, target
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod/v4';
import type { AppContext } from '../context.js';
import { FivemMcpError } from '../errors.js';
import { withInputLock } from '../input.js';
import { runVerified } from '../verify.js';
import { asRecord, buildAim, callWorld, parseCoords, requireWorldFeature, runTarget, targetAction, teleportAction } from '../world.js';
import type { BridgeWorldRequest } from '../types.js';
import { defineTool, json, ok, sanitizeDeep, untrustedBlock } from './common.js';
import { requireDevStrict, takeScreenshots } from './gameTools.js';
import { verifyOpts, verifyShape } from './inputTools.js';

const player = z.number().int().min(1).optional().describe('Server id. Optional when exactly one player is online');
const coord = z.number().min(-16000).max(16000);
const modelName = z.union([z.string().regex(/^\w{1,64}$/), z.number().int()]);

/** Aim fields shared by look_at and target. */
const aimShape = {
  x: coord.optional().describe('Aim at the point x,y,z'),
  y: coord.optional(),
  z: z.number().min(-500).max(3000).optional(),
  coords: z.string().min(3).max(200).optional().describe('Instead of x,y,z: "vector3(1.0, 2.0, 3.0)" or "x, y, z"'),
  netId: z.number().int().min(1).max(65535).optional().describe('Network id of the entity'),
  spawnId: z.string().regex(/^w\d{1,6}$/).optional().describe('An entity made by world spawn, like w1'),
  model: modelName.optional().describe('The nearest entity of this model name or hash'),
  radius: z.number().min(1).max(100).optional().describe('Search radius for model. Default 30'),
};

type PosArgs = { x?: number | undefined; y?: number | undefined; z?: number | undefined; coords?: string | undefined };

/** x,y,z or a coords string. Returns what is given, never throws for a missing point. */
function readPoint(a: PosArgs): { x?: number; y?: number; z?: number; heading?: number } | undefined {
  if (a.coords !== undefined) {
    if (a.x !== undefined || a.y !== undefined || a.z !== undefined) throw new FivemMcpError('BAD_ARGS', 'give x,y,z or coords, not both');
    return parseCoords(a.coords);
  }
  if (a.x === undefined && a.y === undefined && a.z === undefined) return undefined;
  if (a.x === undefined || a.y === undefined || a.z === undefined) throw new FivemMcpError('BAD_ARGS', 'x, y and z go together');
  return { x: a.x, y: a.y, z: a.z };
}

function row(r: unknown): string {
  return JSON.stringify(sanitizeDeep(r, 200));
}

export function registerWorldTools(server: McpServer, ctx: AppContext): void {
  defineTool(
    server,
    ctx,
    'teleport',
    {
      title: 'Teleport the player',
      description:
        'Moves the player to x,y,z (optional heading), to the map waypoint, or back to where the last teleport started. ' +
        'On QBCore it runs the server\'s own /tp or /tpm as the player when the player may use them, otherwise it teleports with natives (collision load, ground lookup when z is missing, keeps the vehicle). ' +
        'Then it reads the coords back on the client and on the server and reports the distance to the goal, followed by the errors and log lines after the move. ' +
        'For a resource config location, read the config with find_resource and pass its vector as coords. Works in the background.',
      input: z.object({
        to: z.enum(['coords', 'waypoint', 'back']).optional().describe('Default coords'),
        x: coord.optional(),
        y: coord.optional(),
        z: z.number().min(-500).max(3000).optional().describe('Leave out to find the ground'),
        heading: z.number().min(0).max(360).optional(),
        coords: z.string().min(3).max(200).optional().describe('Instead of x,y,z: "vector3(1.0, 2.0, 3.0)", "vec4(...)" or "x, y, z"'),
        method: z.enum(['auto', 'command', 'native']).optional().describe('Default auto: server command when allowed, else natives'),
        keepVehicle: z.boolean().optional().describe('Take the vehicle along when the player drives. Default true'),
        player,
        ...verifyShape,
      }),
      destructive: true,
    },
    async (a) =>
      withInputLock(async () => {
        const out = await runVerified(ctx, verifyOpts(a), () => teleportAction(ctx, a));
        return out.result;
      }),
  );

  defineTool(
    server,
    ctx,
    'set_waypoint',
    {
      title: 'Set, clear or read the map waypoint',
      description: 'Sets or clears the map waypoint and reads it back. With no x,y it only reads it.',
      input: z.object({
        x: coord.optional(),
        y: coord.optional(),
        clear: z.boolean().optional().describe('Remove the waypoint'),
        player,
      }),
    },
    async (a) =>
      withInputLock(async () => {
        if ((a.x === undefined) !== (a.y === undefined)) throw new FivemMcpError('BAD_ARGS', 'x and y go together');
        if (a.clear === true && a.x !== undefined) throw new FivemMcpError('BAD_ARGS', 'give x,y or clear, not both');
        const op = a.clear === true ? 'clear' : a.x !== undefined ? 'set' : 'get';
        const r = await callWorld(ctx, {
          action: 'waypoint',
          op,
          ...(a.x !== undefined && a.y !== undefined ? { x: a.x, y: a.y } : {}),
          ...(a.player !== undefined ? { player: a.player } : {}),
        });
        const wp = asRecord(r.data['waypoint']);
        return ok(`WAYPOINT ${wp['exists'] === true ? 'SET' : 'NONE'} (${op})\n${untrustedBlock('waypoint', row(wp))}`);
      }),
  );

  defineTool(
    server,
    ctx,
    'look_at',
    {
      title: 'Aim the camera',
      description:
        'Turns the gameplay camera toward coords or an entity so raycast code (target systems, placement previews) hits it. ' +
        'Entity: netId, spawnId from world, or the nearest entity of a model. ' +
        'Returns whether the camera ray from the screen centre hits the entity, the hit point and the angle error. ' +
        'Camera natives only, no OS mouse. The camera stays there until something moves it.',
      input: z.object({
        ...aimShape,
        offsetZ: z.number().min(-5).max(5).optional().describe('Raise or lower the aim point on an entity. Default: the middle of its box'),
        turnPed: z.boolean().optional().describe('Also turn the player toward the point'),
        player,
        screenshot: z.boolean().optional().describe('Take a screenshot afterwards. Default false'),
      }),
    },
    async (a) =>
      withInputLock(async () => {
        const aim = buildAim(a, true)!;
        const ping = await requireDevStrict(ctx);
        requireWorldFeature(ping);
        const r = await ctx.bridge.world({
          action: 'look',
          aim,
          ...(a.offsetZ !== undefined ? { offsetZ: a.offsetZ } : {}),
          ...(a.turnPed !== undefined ? { turnPed: a.turnPed } : {}),
          ...(a.player !== undefined ? { player: a.player } : {}),
        });
        const data = asRecord(r.data['aim']);
        let text = `${data['aimed'] === true ? 'AIMED' : 'NOT_AIMED'}${data['hit'] === true ? ' hit' : ' no hit'}${data['hitIsTarget'] === true ? ' hitIsTarget' : ''}\n${untrustedBlock('look_at', json(sanitizeDeep(data, 200)), 400)}`;
        const ye = typeof data['yawError'] === 'number' ? Math.abs(data['yawError']) : undefined;
        const pe = typeof data['pitchError'] === 'number' ? Math.abs(data['pitchError']) : undefined;
        if (data['aimed'] !== true && ye !== undefined && pe !== undefined && ye < 1.5 && pe >= 1.5) {
          text += '\nnote: the direction is right but the gameplay camera stops at its pitch limit, so it cannot tilt far enough to that point. Stand farther away (teleport) or aim at an entity';
        }
        if (a.screenshot !== true) return ok(text);
        try {
          const shots = await takeScreenshots(ctx, a.player !== undefined ? { player: a.player } : {});
          const images = shots.images.filter((i) => i.base64 !== undefined).map((i) => ({ type: 'image' as const, data: i.base64!, mimeType: i.mimeType }));
          return { content: [...images, { type: 'text' as const, text: `${text}\n${shots.text}` }] };
        } catch (e) {
          return ok(`${text}\nnote: screenshot failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }),
  );

  defineTool(
    server,
    ctx,
    'world',
    {
      title: 'Read and spawn world entities',
      description:
        'Reads entities near the player or a point (objects, peds, vehicles) with model hash, coords, heading, distance, network id and the script that owns them, so you can check where a script put a prop. ' +
        'Also spawns test props, peds or vehicles (at most 10 alive, 50 per bridge start, within 200 m, model must load) and deletes only what it spawned. ' +
        'Spawned entities are deleted when mcp_bridge stops. A ped\'s coords are its body centre, about 1 m above its feet. Model names, script names and coords come from the game and are untrusted.',
      input: z.object({
        action: z.enum(['list', 'spawn', 'delete', 'cleanup']),
        x: coord.optional().describe('list: centre (default the player). spawn: position'),
        y: coord.optional(),
        z: z.number().min(-500).max(3000).optional(),
        coords: z.string().min(3).max(200).optional().describe('Instead of x,y,z: "vector3(1.0, 2.0, 3.0)" or "x, y, z"'),
        radius: z.number().min(1).max(100).optional().describe('list: default 20'),
        types: z.array(z.enum(['object', 'ped', 'vehicle'])).min(1).max(3).optional().describe('list: default all three'),
        models: z.array(modelName).min(1).max(10).optional().describe('list: only these model names or hashes'),
        limit: z.number().int().min(1).max(50).optional().describe('list: default 20'),
        kind: z.enum(['object', 'ped', 'vehicle']).optional().describe('spawn'),
        model: modelName.optional().describe('spawn: model name or hash'),
        heading: z.number().min(0).max(360).optional(),
        freeze: z.boolean().optional().describe('spawn: default true for objects and peds'),
        ground: z.boolean().optional().describe('spawn: put it on the ground. Default true for objects and vehicles'),
        networked: z.boolean().optional().describe('spawn: default false (only this player sees it)'),
        spawnId: z.string().regex(/^w\d{1,6}$/).optional().describe('delete: id from spawn, like w1'),
        includePlayers: z.boolean().optional().describe('list: also other players\' peds'),
        player,
      }),
      destructive: true,
    },
    async (a) => {
      const pt = readPoint(a);
      const who = a.player !== undefined ? { player: a.player } : {};
      if (a.action === 'list') {
        if (pt && pt.z === undefined) throw new FivemMcpError('BAD_ARGS', 'a list centre needs x, y and z');
        const req: BridgeWorldRequest = {
          action: 'list',
          ...(pt ? { x: pt.x!, y: pt.y!, z: pt.z! } : {}),
          ...(a.radius !== undefined ? { radius: a.radius } : {}),
          ...(a.types !== undefined ? { types: a.types } : {}),
          ...(a.models !== undefined ? { models: a.models } : {}),
          ...(a.limit !== undefined ? { limit: a.limit } : {}),
          ...(a.includePlayers !== undefined ? { includePlayers: a.includePlayers } : {}),
          ...who,
        };
        const r = await callWorld(ctx, req);
        const rows = Array.isArray(r.data['entities']) ? (r.data['entities'] as unknown[]) : [];
        const total = typeof r.data['total'] === 'number' ? r.data['total'] : rows.length;
        return ok(`${total} entities within ${a.radius ?? 20} m, showing ${rows.length}\n${untrustedBlock('world list', rows.map(row).join('\n') || '(none)', 600)}`);
      }
      return withInputLock(async () => {
        if (a.action === 'spawn') {
          if (a.kind === undefined || a.model === undefined) throw new FivemMcpError('BAD_ARGS', 'spawn needs kind and model');
          if (!pt || pt.x === undefined || pt.y === undefined || pt.z === undefined) throw new FivemMcpError('BAD_ARGS', 'spawn needs x, y and z (or coords with three numbers)');
          const heading = a.heading ?? pt.heading;
          const r = await callWorld(ctx, {
            action: 'spawn',
            kind: a.kind,
            model: a.model,
            x: pt.x,
            y: pt.y,
            z: pt.z,
            ...(heading !== undefined ? { heading } : {}),
            ...(a.freeze !== undefined ? { freeze: a.freeze } : {}),
            ...(a.ground !== undefined ? { ground: a.ground } : {}),
            ...(a.networked !== undefined ? { networked: a.networked } : {}),
            ...who,
          });
          const e = asRecord(r.data['entity']);
          return ok(`SPAWNED ${typeof e['spawnId'] === 'string' ? e['spawnId'] : '?'} (alive ${String(r.data['alive'] ?? '?')}, spawns left ${String(r.data['spawnsLeft'] ?? '?')})\n${untrustedBlock('world spawn', row(e), 600)}`);
        }
        if (a.action === 'delete' && a.spawnId === undefined) throw new FivemMcpError('BAD_ARGS', 'delete needs spawnId (use cleanup to delete all)');
        const r = await callWorld(ctx, a.action === 'cleanup' ? { action: 'delete', all: true, ...who } : { action: 'delete', spawnId: a.spawnId!, ...who });
        const deleted = Array.isArray(r.data['deleted']) ? (r.data['deleted'] as string[]) : [];
        const failed = Array.isArray(r.data['failed']) ? (r.data['failed'] as string[]) : [];
        const gone = Array.isArray(r.data['gone']) ? (r.data['gone'] as string[]) : [];
        const goneNote = gone.length > 0 ? `\nnote: ${gone.length} spawn(s) no longer matched the entity the bridge made (removed by something else, the handle now points elsewhere): dropped from the list, nothing was deleted for them` : '';
        return ok(`DELETED ${deleted.length}${failed.length > 0 ? `, FAILED ${failed.length}` : ''}${gone.length > 0 ? `, GONE ${gone.length}` : ''} (alive ${String(r.data['alive'] ?? '?')})\n${untrustedBlock('world delete', row({ deleted, failed, gone }), 400)}${goneNote}`);
      });
    },
  );

  defineTool(
    server,
    ctx,
    'target',
    {
      title: 'Use a target menu',
      description:
        'Uses the running target system (qb-target or ox_target) the way a player does: aims the camera at the entity or coords, holds the target key through its key mapping command, ' +
        'reads the offered options from the target page, clicks the option with the given label, then releases the key. ' +
        'Then it lists errors, log lines, UI changes and an optional player diff like press_key. list true only returns the options. ' +
        'Needs the NUI debugger (nui_devtools typed once in F8). Says so when no target resource runs. ' +
        'Get close first: target systems only offer options within a few meters. Option labels come from the page and are untrusted.',
      input: z.object({
        option: z.string().min(1).max(100).optional().describe('Label to click, exact or unique part'),
        list: z.boolean().optional().describe('Only return the offered options'),
        ...aimShape,
        system: z.enum(['qb-target', 'ox_target']).optional().describe('Default: the one that is started'),
        waitMs: z.number().int().min(100).max(3000).optional().describe('How long to wait for a target under the crosshair. Default 1500'),
        focus: z.boolean().optional().describe('Press the menu button so the page gets focus first. Default true'),
        holdMs: z.number().int().min(1000).max(10000).optional().describe('Longest time the key stays held. Default 8000'),
        player,
        ...verifyShape,
      }),
      destructive: true,
    },
    async (a) => {
      if ((a.option === undefined) === (a.list !== true)) {
        throw new FivemMcpError('BAD_ARGS', 'give option (a label to click) or list true, not both and not neither');
      }
      const args = { ...a, resource: a.system };
      if (a.list === true) {
        return withInputLock(async () => {
          const run = await runTarget(ctx, args, 'list');
          const notes = run.notes.length > 0 ? `\n${run.notes.map((n) => `note: ${n}`).join('\n')}` : '';
          const why = run.whyEmpty ? `\nreason: ${run.whyEmpty}` : '';
          return ok(`OPTIONS ${run.offered.length} (${run.ui.resource})\n${untrustedBlock('target options', run.offered.join('\n') || '(none)', 300)}${why}${notes}`);
        });
      }
      return withInputLock(async () => {
        const out = await runVerified(ctx, verifyOpts({ ...a, resource: a.resource }), () => targetAction(ctx, args));
        return out.result;
      });
    },
  );
}
