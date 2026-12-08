// EventHub: one stream over fxserver.log, the F8 console (devcon, else the client log file) and the bridge.
import type { BridgeClient } from './bridge.js';
import { isCanary } from './canary.js';
import { isFlushMark } from './flushMark.js';
import { createHash } from 'node:crypto';
import { toLogEvent } from './bridge.js';
import type { BridgeEventsResponse } from './types.js';
import type { ClientLogTail } from './clientLog.js';
import type { DevconClient } from './devcon.js';
import { classifyLine } from './logParse.js';
import type { ServerLogTail } from './serverLog.js';
import type { Cursor, CursorToken, LogEvent, LogSource, ReadOptions } from './types.js';
import { clampLimit, decodeCursor, encodeCursor, matchesFilter } from './util.js';

export const ORDERING_NOTE =
  'fxserver.log lines carry no timestamps and txAdmin flushes them every ~5 s, so cross-source order is by read time only. ' +
  'Events are grouped per source (server, bridge, client), each group in its own order.';

/** Where an event came from in more detail than LogEvent.source. */
export type EventVia = 'fxserver.log' | 'bridge' | 'devcon' | 'client.log' | 'rcon';
export type HubEvent = LogEvent & { via: EventVia };

export interface ChannelState {
  /** fxserver.log readable. */
  server: boolean;
  /** Live F8 console, client log file, or nothing. */
  client: 'devcon' | 'file' | 'none';
  /** Bridge answered. */
  bridge: boolean;
}

export interface HubReadOptions extends ReadOptions {
  /** Default: all sources. */
  sources?: LogSource[];
  /**
   * Bridge console lines duplicate fxserver.log (but arrive instantly). 'auto' includes them only when the
   * server log file is unreadable. Default 'auto'.
   */
  bridgeConsole?: 'auto' | 'include' | 'exclude';
  /** Drop events already delivered by the twin source (devcon vs client log, bridge vs fxserver.log). Default true. */
  dedup?: boolean;
  /** Server/bridge lifecycle dedup only. Default: same as dedup. */
  dedupServer?: boolean;
  /** Keep the bridge's canary lines. Only the canary check sets this: every other reader never sees them. */
  keepCanary?: boolean;
  /** Keep the lines of flush marks (the server JS flush barrier of a restart). Every other reader never sees them. */
  keepFlush?: boolean;
  /**
   * Also deliver the bridge's console lines of resources (channel script:<name>) when fxserver.log is readable, so a print
   * shows at once instead of after the file flush. The value is the name of the bridge resource: its own lines (exec_lua,
   * run_test and input echoes, tracebacks) never count. The later file copy of a delivered line is dropped, a real second
   * identical print still counts (the cursor carries the pending counts).
   */
  ringConsole?: string;
}

export interface HubReadResult {
  events: HubEvent[];
  next: CursorToken;
  cursor: Cursor;
  hasMore: boolean;
  skipped: number;
  /**
   * Bridge events lost because the bridge's ring buffer (5000 events) was overwritten before they were read. Part of
   * `skipped`. Lines in that gap, errors included, were never seen.
   */
  bridgeDropped?: number;
  notes: string[];
  channels: ChannelState;
}

export interface HubDeps {
  serverLog: ServerLogTail;
  clientLog?: ClientLogTail;
  devcon?: DevconClient;
  bridge?: BridgeClient;
  /** How long an unmatched event waits for its twin. Default 120 s. */
  dedupTtlMs?: number;
}

/** Order-agnostic multiset matcher: an event from side A cancels one pending equal event from side B and vice versa. */
class TwinMatcher {
  private readonly pending: [Map<string, number[]>, Map<string, number[]>] = [new Map(), new Map()];
  constructor(private readonly ttlMs: number) {}

  /** True when `key` was already seen on the other side (so this one is a duplicate). */
  seen(side: 0 | 1, key: string, now = Date.now()): boolean {
    const other = this.pending[side === 0 ? 1 : 0];
    const list = other.get(key);
    while (list && list.length > 0 && now - list[0]! > this.ttlMs) list.shift();
    if (list && list.length > 0) {
      list.shift();
      if (list.length === 0) other.delete(key);
      return true;
    }
    const own = this.pending[side];
    const mine = own.get(key) ?? [];
    mine.push(now);
    own.set(key, mine);
    if (own.size > 5000) this.prune(now);
    return false;
  }

  private prune(now: number): void {
    for (const m of this.pending) {
      for (const [k, list] of m) {
        while (list.length > 0 && now - list[0]! > this.ttlMs) list.shift();
        if (list.length === 0) m.delete(k);
      }
    }
  }
}

/** Normalized identity of a console line, shared by twin sources. */
export function eventKey(e: LogEvent): string {
  const t = e.text.replace(/\s+/g, ' ').trim().toLowerCase();
  const life = /^(started|starting|stopping|stopped) resource (\S+?)\.?(?: .*)?$/.exec(t);
  if (life) return `life:${life[1]!.startsWith('stop') ? 'stop' : life[1]}:${life[2]}`;
  if (e.file && e.line !== undefined) {
    const loc = `${e.file}:${e.line}:`.toLowerCase();
    const i = t.indexOf(loc);
    return `err:${loc}${i >= 0 ? t.slice(i + loc.length).trim() : t}`;
  }
  return `txt:${e.level}:${t}`;
}

const ALL_SOURCES: LogSource[] = ['server', 'bridge', 'client'];

/** At most this many pending ring lines are kept in a cursor. */
const MAX_RING_SEEN = 200;

/** Short hash of a console line without its level, so the ring copy and the file copy of one print have the same key. */
function ringKey(text: string): string {
  return createHash('sha1').update(text.replace(/\s+/g, ' ').trim().toLowerCase()).digest('base64url').slice(0, 12);
}

export class EventHub {
  private readonly server: TwinMatcher;
  private readonly client: TwinMatcher;

  constructor(private readonly deps: HubDeps) {
    const ttl = deps.dedupTtlMs ?? 120_000;
    this.server = new TwinMatcher(ttl);
    this.client = new TwinMatcher(ttl);
  }

  devconConnected(): boolean {
    return this.deps.devcon?.status().state === 'connected';
  }

  /** Cursor at "now" for every source. */
  async mark(): Promise<Cursor> {
    const c: Cursor = { v: 1 };
    c.server = await this.deps.serverLog.head();
    const ch = await this.deps.clientLog?.head().catch(() => null);
    if (ch) c.client = ch;
    if (this.deps.devcon) c.devcon = this.deps.devcon.status().nextSeq;
    if (this.deps.bridge) {
      const at = Date.now();
      for (let attempt = 0; attempt < 2 && c.bridge === undefined; attempt++) {
        try {
          c.bridge = (await this.deps.bridge.events(undefined, 1)).next;
        } catch {
          // Bridge busy (429), slow or down.
        }
      }
      // Without a seq, a later read gets the bridge's last N events: keep only those from now on.
      if (c.bridge === undefined) c.bridgeAfter = at;
    }
    return c;
  }

  async markToken(): Promise<CursorToken> {
    return encodeCursor(await this.mark());
  }

  async read(token: CursorToken | Cursor | undefined, opts: HubReadOptions = {}): Promise<HubReadResult> {
    const cursor: Cursor = typeof token === 'object' ? { ...token } : decodeCursor(token);
    const sources = opts.sources ?? ALL_SOURCES;
    const dedup = opts.dedup ?? true;
    const dedupServer = opts.dedupServer ?? dedup;
    const active = sources.length;
    // Split the budget so one call stays within the tool output limit.
    const per = Math.max(1, Math.ceil(clampLimit(opts.limit) / active));
    const sub: ReadOptions = { ...opts, limit: per };
    const notes: string[] = [];
    const channels: ChannelState = { server: false, client: 'none', bridge: false };
    let hasMore = false;
    let skipped = 0;
    let bridgeDropped = 0;
    const groups: HubEvent[][] = [];

    // The file read, the bridge fetch and the client read are independent I/O: they start together and are processed in
    // the old order below (server, bridge, client), so twin matching behaves as before. The bridge is read once per call.
    const wantServerRead = sources.includes('server') || sources.includes('bridge');
    const serverP = wantServerRead ? this.deps.serverLog.readSince(cursor.server, sub).then((v) => ({ v }), (e: unknown) => ({ e })) : undefined;
    const wantBridgeFetch = !!this.deps.bridge && (sources.includes('bridge') || (sources.includes('server') && (opts.bridgeConsole === 'include' || opts.ringConsole !== undefined)));
    const bridgeP = wantBridgeFetch ? this.fetchBridge(cursor, per).then((v) => ({ v }), (e: unknown) => ({ e })) : undefined;
    const clientP = sources.includes('client') ? this.readClient(cursor, sub, dedup).then((v) => ({ v }), (e: unknown) => ({ e })) : undefined;

    // --- server (fxserver.log)
    let serverReadable = false;
    let serverEvs: HubEvent[] | undefined;
    if (serverP) {
      const sr = await serverP;
      if ('e' in sr) throw sr.e;
      const r = sr.v;
      serverReadable = !r.note?.startsWith('file not found');
      channels.server = serverReadable;
      if (sources.includes('server')) {
        cursor.server = r.next;
        hasMore ||= r.hasMore;
        skipped += r.skipped ?? 0;
        if (r.note) notes.push(`server: ${r.note}`);
        const evs = r.events
          .filter((e) => {
            // Only lifecycle lines have a bridge twin (bridge console lines are excluded in this mode).
            const k = eventKey(e);
            return !dedupServer || !k.startsWith('life:') || !this.server.seen(0, k);
          })
          .map((e) => ({ ...e, via: 'fxserver.log' as const }));
        groups.push(evs);
        serverEvs = evs;
      }
    }

    // --- bridge
    const wantConsole = opts.bridgeConsole === 'include' || (opts.bridgeConsole !== 'exclude' && !serverReadable);
    const ring = opts.ringConsole !== undefined && sources.includes('server') && !wantConsole ? { name: opts.ringConsole, only: !sources.includes('bridge'), keys: [] as string[] } : undefined;
    if (this.deps.bridge && (sources.includes('bridge') || (sources.includes('server') && (wantConsole || ring)))) {
      try {
        // With bridgeConsole 'auto' the fetch started above only when it could be needed: start it now if it did not.
        const fetched = bridgeP ? await bridgeP : await this.fetchBridge(cursor, per).then((v) => ({ v }), (e: unknown) => ({ e }));
        if ('e' in fetched) throw fetched.e;
        const evs = this.processBridge(cursor, per, opts, wantConsole, dedupServer && serverReadable, fetched.v, ring);
        channels.bridge = true;
        hasMore ||= evs.hasMore;
        skipped += evs.skipped;
        bridgeDropped += evs.skipped;
        groups.push(evs.events);
      } catch (e) {
        if (sources.includes('bridge')) notes.push(`bridge: ${(e as Error).message}`);
      }
    }

    // --- client (devcon preferred, client log file as fallback)
    if (clientP) {
      const cr = await clientP;
      if ('e' in cr) throw cr.e;
      const r = cr.v;
      channels.client = r.channel;
      hasMore ||= r.hasMore;
      skipped += r.skipped;
      notes.push(...r.notes);
      groups.push(r.events);
    }

    if (ring) this.settleRing(cursor, ring.keys, serverEvs);

    const all = groups.flat().filter((e) => (opts.keepCanary || !isCanary(e)) && (opts.keepFlush || !isFlushMark(e)));
    return { events: all, next: encodeCursor(cursor), cursor, hasMore, skipped, ...(bridgeDropped > 0 ? { bridgeDropped } : {}), notes, channels };
  }

  /**
   * Ring lines count once: each delivered ring line adds one pending copy to the cursor, and a copy of the same text in
   * fxserver.log (this read or a later one) uses one up instead of being delivered again.
   */
  private settleRing(cursor: Cursor, keys: string[], serverEvs: HubEvent[] | undefined): void {
    const seen: Record<string, number> = { ...(cursor.ringSeen ?? {}) };
    for (const k of keys) seen[k] = (seen[k] ?? 0) + 1;
    if (serverEvs) {
      for (let i = serverEvs.length - 1; i >= 0; i--) {
        const k = ringKey(serverEvs[i]!.text);
        if ((seen[k] ?? 0) > 0) {
          seen[k]!--;
          serverEvs.splice(i, 1);
        }
      }
    }
    let left = Object.keys(seen);
    for (const k of left) if (seen[k] === 0) delete seen[k];
    left = Object.keys(seen);
    for (let i = 0; i < left.length - MAX_RING_SEEN; i++) delete seen[left[i]!];
    if (Object.keys(seen).length > 0) cursor.ringSeen = seen;
    else delete cursor.ringSeen;
  }

  /** The network part of a bridge read: the events from the cursor, with the restart detection of the bridge counter. */
  private async fetchBridge(cursor: Cursor, limit: number): Promise<{ since: number | undefined; res: BridgeEventsResponse }> {
    const bridge = this.deps.bridge!;
    let since = cursor.bridge;
    let res = await bridge.events(since, limit);
    if (since !== undefined && since > 1 && res.events.length === 0) {
      // The bridge restarted (its seq starts at 1 again): our cursor would wait forever.
      const head = await bridge.events(undefined, 1);
      if (head.next < since) {
        since = 1;
        res = await bridge.events(1, limit);
      }
    }
    return { since, res };
  }

  private processBridge(
    cursor: Cursor,
    limit: number,
    opts: ReadOptions,
    includeConsole: boolean,
    dedupAgainstServer: boolean,
    fetched: { since: number | undefined; res: BridgeEventsResponse },
    ring?: { name: string; only: boolean; keys: string[] },
  ): { events: HubEvent[]; hasMore: boolean; skipped: number } {
    const { since, res } = fetched;
    cursor.bridge = res.next;
    // Bridge timestamps have 1 s resolution (os.time()).
    const after = since === undefined && cursor.bridgeAfter !== undefined ? Math.floor(cursor.bridgeAfter / 1000) * 1000 : undefined;
    delete cursor.bridgeAfter;
    const out: HubEvent[] = [];
    for (const raw of res.events) {
      if (after !== undefined && raw.ts < after) continue;
      let ringLine = false;
      if (raw.kind === 'console' && !includeConsole) {
        // Only prints of resources other than the bridge itself, never its exec_lua or test echoes.
        const owner = (raw.resource ?? raw.channel?.slice(7) ?? '').toLowerCase();
        if (!ring || !raw.channel?.startsWith('script:') || owner === ring.name.toLowerCase()) continue;
        ringLine = true;
      } else if (ring?.only && raw.kind !== 'console') continue;
      const ev = toLogEvent(raw);
      const cls = classifyLine(ev.channel, ev.text);
      if (cls.file !== undefined) ev.file = cls.file;
      if (cls.line !== undefined) ev.line = cls.line;
      if (ev.resource === undefined && cls.resource !== undefined) ev.resource = cls.resource;
      if (!matchesFilter(ev, opts)) continue;
      // Lifecycle events ("Started resource x") are also printed to fxserver.log.
      if (dedupAgainstServer && raw.kind === 'resource') {
        const k = eventKey(ev);
        if (k.startsWith('life:') && this.server.seen(1, k)) continue;
      }
      if (ringLine) ring!.keys.push(ringKey(ev.text));
      out.push({ ...ev, via: 'bridge' });
    }
    return { events: out, hasMore: since !== undefined && since > 0 && res.events.length >= limit, skipped: res.dropped };
  }

  private async readClient(
    cursor: Cursor,
    opts: ReadOptions,
    dedup: boolean,
  ): Promise<{ events: HubEvent[]; hasMore: boolean; skipped: number; notes: string[]; channel: ChannelState['client'] }> {
    const out: HubEvent[] = [];
    const notes: string[] = [];
    let hasMore = false;
    let skipped = 0;
    const live = this.devconConnected();
    const devcon = this.deps.devcon;

    if (devcon) {
      const r = devcon.readSince(cursor.devcon, opts);
      cursor.devcon = r.next;
      if (live) {
        hasMore ||= r.hasMore;
        skipped += r.skipped ?? 0;
        // Only warn/error lines can have a twin from the file (see below).
        for (const e of r.events) if (!dedup || e.level === 'info' || !this.client.seen(0, eventKey(e))) out.push({ ...e, via: 'devcon' });
      }
    }

    let fileOk = false;
    if (this.deps.clientLog) {
      // With devcon live the file only fills gaps: keep its warnings/errors that devcon did not deliver.
      const fileOpts: ReadOptions = live ? { ...opts, minLevel: opts.minLevel === 'error' ? 'error' : 'warn' } : opts;
      const r = await this.deps.clientLog.readSince(cursor.client, fileOpts);
      fileOk = r.note !== 'no client log';
      cursor.client = r.next;
      hasMore ||= r.hasMore;
      if (!live) {
        skipped += r.skipped ?? 0;
        if (r.note && fileOk) notes.push(`client: ${r.note}`);
      }
      for (const e of r.events) if (!dedup || e.level === 'info' || !this.client.seen(1, eventKey(e))) out.push({ ...e, via: 'client.log' });
    }

    let channel: ChannelState['client'] = 'none';
    if (live) channel = 'devcon';
    else if (fileOk) {
      channel = 'file';
      notes.push('client: F8 console (devcon) not connected, using the client log file (game closed, or Enhanced client)');
    } else notes.push('client: no F8 console and no client log: the game is not running');
    return { events: out, hasMore, skipped, notes, channel };
  }
}
