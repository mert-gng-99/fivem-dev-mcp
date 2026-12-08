import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Cursor, CursorToken, LogEvent, LogLevel, ReadOptions } from './types.js';

/** Logs go to stderr only: stdout belongs to the stdio MCP transport. */
export function logErr(...args: unknown[]): void {
  process.stderr.write(`[fivem-dev-mcp] ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}\n`);
}

/** Removes FiveM color codes (^0-^9) and trailing CR/LF. */
export function stripColorCodes(s: string): string {
  return s.replace(/\^[0-9]/g, '').replace(/[\r\n]+$/, '');
}

let cursorKey: Buffer = randomBytes(32);

/** Test hook: replaces the per-process HMAC key used for cursor tokens. */
export function setCursorKeyForTests(key: Buffer | string): void {
  cursorKey = typeof key === 'string' ? Buffer.from(key, 'utf8') : key;
}

function cursorMac(payload: string): string {
  return createHmac('sha256', cursorKey).update(payload).digest('base64url');
}

/** Cursor tokens are HMAC-signed with a per-process key: a hand-made token (e.g. with a foreign file path) is rejected. */
export function encodeCursor(c: Cursor): CursorToken {
  const payload = Buffer.from(JSON.stringify(internPaths(c)), 'utf8').toString('base64url');
  return `${payload}.${cursorMac(payload)}`;
}

// Log paths are long and repeat in every token. The token is only valid in this process (its signing key is), so the
// path is replaced by a short number from a table of this process. Only encodeCursor adds entries to the table.
const pathTable: string[] = [];
const PATH_REF = /^#(\d{1,4})$/;

function internPath(p: string): string {
  let i = pathTable.indexOf(p);
  if (i < 0) {
    if (pathTable.length >= 1000) return p;
    i = pathTable.push(p) - 1;
  }
  return `#${i}`;
}

function internPaths(c: Cursor): Cursor {
  const out: Cursor = { ...c };
  if (c.server) out.server = { ...c.server, path: internPath(c.server.path) };
  if (c.client) out.client = { ...c.client, path: internPath(c.client.path) };
  return out;
}

/** The inverse of internPaths. A reference that this process never issued makes the token invalid. */
function resolvePaths(c: Cursor): Cursor | undefined {
  const out: Cursor = { ...c };
  for (const k of ['server', 'client'] as const) {
    const f = c[k];
    if (!f) continue;
    const m = typeof f.path === 'string' ? PATH_REF.exec(f.path) : null;
    if (!m) continue;
    const path = pathTable[Number(m[1])];
    if (path === undefined) return undefined;
    out[k] = { ...f, path };
  }
  return out;
}

/** Returns a fresh empty cursor for undefined/empty input; throws on garbage or a bad signature. */
export function decodeCursor(token: CursorToken | undefined | null): Cursor {
  if (!token) return { v: 1 };
  const bad = () => new Error('Invalid cursor token');
  const dot = token.indexOf('.');
  if (dot <= 0 || token.length > 16384) throw bad();
  const payload = token.slice(0, dot);
  const mac = Buffer.from(token.slice(dot + 1), 'utf8');
  const want = Buffer.from(cursorMac(payload), 'utf8');
  if (mac.length !== want.length || !timingSafeEqual(mac, want)) throw bad();
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    throw bad();
  }
  if (typeof parsed !== 'object' || parsed === null || (parsed as { v?: unknown }).v !== 1) throw bad();
  const resolved = resolvePaths(parsed as Cursor);
  if (!resolved) throw bad();
  return resolved;
}

/**
 * Characters that render as nothing and can hide text from a human reader: every format character (\p{Cf}: soft
 * hyphen, zero-width, bidi, tag characters, U+180E, U+FFF9-FFFB...), the combining grapheme joiner, variation selectors
 * (used to smuggle data after an emoji), Mongolian free variation selectors, Khmer inherent vowels and the Hangul
 * fillers.
 */
const INVISIBLE_RE =
  /^(?:\p{Cf}|[͏ᅟᅠ឴឵᠋-᠏ㅤ︀-️ﾠ]|[\u{e0000}-\u{e0fff}])$/u;

/**
 * Makes text from logs, players or the game safe to show to an agent: control characters, ESC sequences,
 * zero-width, bidi, tag and other invisible characters become visible escapes (\xNN, \u{NNNN}); length is capped.
 * Newlines become the two characters \n so one event stays one line.
 */
export function sanitizeUntrusted(s: unknown, max = 1000): string {
  let str = typeof s === 'string' ? s : String(s ?? '');
  const over = str.length > max;
  if (over) str = str.slice(0, max);
  let out = '';
  for (const ch of str) {
    const cp = ch.codePointAt(0) as number;
    if (cp === 0x09) out += ch;
    else if (cp === 0x0a) out += '\\n';
    else if (cp === 0x0d) out += '\\r';
    else if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) out += `\\x${cp.toString(16).padStart(2, '0')}`;
    else if (INVISIBLE_RE.test(ch) || cp === 0x2028 || cp === 0x2029) {
      out += `\\u{${cp.toString(16)}}`;
    } else out += ch;
  }
  return over ? `${out}...` : out;
}

const SECRET_KEY_LINE =
  /\b((?:set|sets|setr|seta)\s+)?(rcon_password|mcp_bridge_token|sv_licenseKey|steam_webApiKey|mysql_connection_string|sv_tebexSecret)(\s+)("(?!<)[^"\r\n]+"|[^\s"<][^\s"]{7,})/gi;
/** "password=..." / "pwd=..." inside connection strings (ADO style, used by oxmysql and mysql-async). */
const CONN_PASSWORD = /\b(password|pwd)(\s*=\s*)(?!\[redacted\])[^;"'\s]+/gi;

/** Replaces secrets in text that is about to be shown to the agent. */
export function redactSecrets(text: string, config?: { rconPassword?: string | undefined; bridgeToken?: string | undefined }): string {
  let t = text;
  for (const secret of [config?.rconPassword, config?.bridgeToken]) {
    if (secret && secret.length >= 8) t = t.split(secret).join('[redacted]');
  }
  t = t.replace(/cfxk_[A-Za-z0-9_]+/g, '[redacted]');
  t = t.replace(/(mysql2?:\/\/[^:@\s/]*:)([^@\s]+)@/gi, '$1[redacted]@');
  t = t.replace(CONN_PASSWORD, '$1$2[redacted]');
  t = t.replace(SECRET_KEY_LINE, (_m, setv: string | undefined, key: string, ws: string) => `${setv ?? ''}${key}${ws}[redacted]`);
  return t;
}

/** Accepts 127.0.0.1, ::1, ::ffff:127.0.0.1, optionally with :port or [..]:port. */
export function isLoopbackAddress(addr: string): boolean {
  let a = addr.trim();
  const bracket = /^\[([^\]]+)\](?::\d+)?$/.exec(a);
  if (bracket?.[1]) a = bracket[1];
  else if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(a)) a = a.slice(0, a.lastIndexOf(':'));
  else if (/^::ffff:\d+\.\d+\.\d+\.\d+:\d+$/i.test(a)) a = a.slice(0, a.lastIndexOf(':'));
  a = a.toLowerCase();
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1' || a === 'localhost';
}

/**
 * Cfx HashString: lowercase Jenkins one-at-a-time over UTF-8 bytes, with C++ signed char
 * semantics (bytes >= 0x80 are sign extended). HashString("rcon") === 2313349815.
 */
export function hashString(s: string, lowercase = true): number {
  let hash = 0;
  for (const byte of Buffer.from(s, 'utf8')) {
    let c = byte;
    if (lowercase && c >= 0x41 && c <= 0x5a) c += 0x20;
    const signed = c >= 0x80 ? c - 0x100 : c;
    hash = (hash + signed) >>> 0;
    hash = (hash + (hash << 10)) >>> 0;
    hash = (hash ^ (hash >>> 6)) >>> 0;
  }
  hash = (hash + (hash << 3)) >>> 0;
  hash = (hash ^ (hash >>> 11)) >>> 0;
  hash = (hash + (hash << 15)) >>> 0;
  return hash;
}

export const DEFAULT_LIMIT = 200;
export const MAX_LIMIT = 1000;

const LEVEL_RANK: Record<LogLevel, number> = { info: 0, warn: 1, error: 2 };

export function levelRank(l: LogLevel): number {
  return LEVEL_RANK[l];
}

export function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIMIT;
  return Math.max(1, Math.min(MAX_LIMIT, Math.floor(limit)));
}

/** Shared filter for ReadOptions (minLevel, resource, grep). */
export function matchesFilter(e: LogEvent, opts: ReadOptions | undefined): boolean {
  if (!opts) return true;
  if (opts.minLevel && levelRank(e.level) < levelRank(opts.minLevel)) return false;
  if (opts.resource && (e.resource ?? '').toLowerCase() !== opts.resource.toLowerCase()) return false;
  if (opts.grep) {
    const g = opts.grep.toLowerCase();
    const hay = (e.text + '\n' + (e.trace ?? []).join('\n')).toLowerCase();
    if (!hay.includes(g)) return false;
  }
  return true;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
