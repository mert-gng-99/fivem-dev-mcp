// One NUI debugger session per tool call (and per scenario run). Without a scope every user opens and closes its own
// client, as before. Inside withNuiScope the first user connects, later users in the same call reuse the socket, and the
// scope closes it at the end. A socket that is older than SESSION_MAX_AGE_MS or idle longer than SESSION_IDLE_MS is
// replaced, so a long settle wait or a scenario step that sleeps never holds a socket open or runs into the 10 s limit.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { AppContext } from './context.js';
import type { NuiDevtools } from './nui.js';

export const SESSION_MAX_AGE_MS = 4000;
export const SESSION_IDLE_MS = 2500;
/**
 * A bridge probe taken just before an action is reused by the action for this long, once. Short on purpose: a panel
 * that opens between the probe and the press would send the key down the wrong path, so an older probe is asked again.
 */
export const PROBE_REUSE_MS = 400;

interface StashedProbe {
  player: number | undefined;
  at: number;
  value: unknown;
}

/** One socket of a scope. `users` counts leases that are not released yet: a socket in use is never closed under them. */
interface Session {
  conn: Promise<NuiDevtools>;
  nui?: NuiDevtools | undefined;
  connectedAt: number;
  lastUse: number;
  users: number;
  retired: boolean;
}

interface Scope {
  current?: Session | undefined;
  /** Every socket the scope opened that is not closed yet (the current one and retired ones still in use). */
  live: Set<Session>;
  probe?: StashedProbe | undefined;
  /** Sessions opened in this scope (tests and the bench read it). */
  opened: number;
}

const store = new AsyncLocalStorage<Scope>();

function closeSession(scope: Scope, s: Session): void {
  scope.live.delete(s);
  s.nui?.close();
}

/** Runs `fn` with one shared NUI session. Nested calls join the outer scope. */
export async function withNuiScope<T>(fn: () => Promise<T>): Promise<T> {
  if (store.getStore()) return fn();
  const scope: Scope = { live: new Set(), opened: 0 };
  try {
    return await store.run(scope, fn);
  } finally {
    scope.current = undefined;
    scope.probe = undefined;
    for (const s of [...scope.live]) {
      closeSession(scope, s);
      // A connect still in flight closes its client when it lands.
      s.conn.then((n) => n.close(), () => undefined);
    }
  }
}

/** Number of sessions the current scope opened, or undefined outside a scope. */
export function scopeSessionCount(): number | undefined {
  return store.getStore()?.opened;
}

export interface NuiLease {
  nui: NuiDevtools;
  /** Closes the client unless the scope owns it. Always call it. */
  release: () => void;
}

function stale(s: Session, now: number): boolean {
  if (!s.nui) return false; // still connecting: join it
  return s.nui.usable === false || now - s.connectedAt > SESSION_MAX_AGE_MS || now - s.lastUse > SESSION_IDLE_MS;
}

/** A connected client: the shared one inside a scope, else a new one that release() closes. Throws what connect() throws. */
export async function leaseNui(ctx: AppContext): Promise<NuiLease> {
  const scope = store.getStore();
  if (!scope) {
    const nui = ctx.nuiFactory();
    try {
      await nui.connect();
    } catch (e) {
      nui.close();
      throw e;
    }
    return { nui, release: () => nui.close() };
  }
  const now = Date.now();
  const old = scope.current;
  if (old && stale(old, now)) {
    // Retire it. It is closed now when nobody uses it, else when its last user releases it.
    old.retired = true;
    scope.current = undefined;
    if (old.users === 0) closeSession(scope, old);
  }
  let s = scope.current;
  if (!s) {
    const nui = ctx.nuiFactory();
    const fresh: Session = { conn: Promise.resolve(nui), connectedAt: 0, lastUse: now, users: 0, retired: false };
    fresh.conn = nui.connect().then(
      () => {
        fresh.nui = nui;
        fresh.connectedAt = Date.now();
        scope.opened++;
        return nui;
      },
      (e: unknown) => {
        nui.close();
        if (scope.current === fresh) scope.current = undefined;
        scope.live.delete(fresh);
        throw e;
      },
    );
    scope.current = fresh;
    scope.live.add(fresh);
    s = fresh;
  }
  const session = s;
  session.users++;
  let nui: NuiDevtools;
  try {
    nui = await session.conn;
  } catch (e) {
    session.users--;
    throw e;
  }
  session.lastUse = Date.now();
  let released = false;
  return {
    nui,
    release: () => {
      if (released) return;
      released = true;
      session.users--;
      session.lastUse = Date.now();
      if (session.retired && session.users === 0 && scope.live.has(session)) closeSession(scope, session);
    },
  };
}

/** Runs `fn` on a leased client. */
export async function withLeasedNui<T>(ctx: AppContext, fn: (n: NuiDevtools) => Promise<T>): Promise<T> {
  const lease = await leaseNui(ctx);
  try {
    return await fn(lease.nui);
  } finally {
    lease.release();
  }
}

/** Remembers the bridge probe taken before an action, so the action's own path decision does not ask again. */
export function stashProbe(player: number | undefined, value: unknown): void {
  const scope = store.getStore();
  if (scope) scope.probe = { player, at: Date.now(), value };
}

/** The stashed probe when it is fresh and for the same player. It can be taken once. */
export function takeProbe<T>(player: number | undefined): T | undefined {
  const scope = store.getStore();
  const p = scope?.probe;
  if (!scope || !p) return undefined;
  scope.probe = undefined;
  if (p.player !== player || Date.now() - p.at > PROBE_REUSE_MS) return undefined;
  return p.value as T;
}

/** Drops a stashed probe: every verified action starts without one from an earlier step. */
export function clearProbe(): void {
  const scope = store.getStore();
  if (scope) scope.probe = undefined;
}
