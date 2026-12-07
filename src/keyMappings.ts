// Finds RegisterKeyMapping calls in a resource's scripts, so a key press through injected controls can say when the
// script listens through a key mapping instead. Injected controls never reach a RegisterKeyMapping command: live,
// press_key F6 returned OK with no error while the F6 handler of the test resource never ran.
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

export interface KeyMapping {
  /** The command the mapping runs, for example "+openmenu". */
  command: string;
  /** Default key as written in the script, upper case. */
  key: string;
  /** Resource-relative file. */
  file: string;
}

const MAX_FILES = 400;
const MAX_FILE_BYTES = 512 * 1024;
const SKIP = new Set(['node_modules', '.git', 'stream', '.vscode']);
const CACHE_MS = 30_000;

/**
 * RegisterKeyMapping('cmd', 'description', 'keyboard', 'F6'), also with double quotes, a description that is a call or
 * a variable, and the mouse_button device. The description part is bounded so a match cannot run into the next call.
 */
const MAPPING_RE = /RegisterKeyMapping\s*\(\s*['"`]([^'"`\r\n]{1,64})['"`]\s*,[^;\r\n]{0,200}?,\s*['"`](keyboard|mouse_button)['"`]\s*,\s*['"`]([A-Za-z0-9_]{1,24})['"`]/gi;

/** press_key key names against the names FiveM's key mapper uses for the same key. */
const ALIASES: Readonly<Record<string, readonly string[]>> = {
  ENTER: ['RETURN', 'ENTER'],
  ESC: ['ESCAPE', 'ESC'],
  BACKSPACE: ['BACK', 'BACKSPACE'],
  LCTRL: ['LCONTROL', 'LCTRL'],
  LSHIFT: ['LSHIFT'],
  SPACE: ['SPACE'],
  TAB: ['TAB'],
  UP: ['UP'],
  DOWN: ['DOWN'],
  LEFT: ['LEFT'],
  RIGHT: ['RIGHT'],
  MOUSE1: ['MOUSE_LEFT'],
  MOUSE2: ['MOUSE_RIGHT'],
};

export function mapperNames(key: string): string[] {
  const k = key.toUpperCase();
  return [...(ALIASES[k] ?? [k])];
}

/** Every key mapping written in `text`. */
export function parseKeyMappings(text: string, file: string): KeyMapping[] {
  const out: KeyMapping[] = [];
  for (const m of text.matchAll(MAPPING_RE)) out.push({ command: m[1]!, key: m[3]!.toUpperCase(), file });
  return out;
}

async function scriptFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string): Promise<void> => {
    let ents: import('node:fs').Dirent[];
    try {
      ents = await readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      if (out.length >= MAX_FILES) return;
      const p = join(d, e.name);
      if (e.isDirectory()) {
        if (!SKIP.has(e.name)) await walk(p);
      } else if (e.isFile() && /\.(lua|js)$/i.test(e.name)) out.push(p);
    }
  };
  await walk(dir);
  return out;
}

const cache = new Map<string, { at: number; list: KeyMapping[] }>();

/** All key mappings in the scripts under `dir` (cached for 30 s). */
export async function keyMappingsIn(dir: string, now = Date.now()): Promise<KeyMapping[]> {
  const hit = cache.get(dir);
  if (hit && now - hit.at < CACHE_MS) return hit.list;
  const list: KeyMapping[] = [];
  for (const f of await scriptFiles(dir)) {
    try {
      if ((await stat(f)).size > MAX_FILE_BYTES) continue;
      const text = await readFile(f, 'utf8');
      if (!text.includes('RegisterKeyMapping')) continue;
      list.push(...parseKeyMappings(text, f.slice(dir.length + 1).replace(/\\/g, '/')));
    } catch {
      // unreadable file: skip
    }
  }
  cache.set(dir, { at: now, list });
  if (cache.size > 64) cache.delete(cache.keys().next().value as string);
  return list;
}

/** The mappings in `dir` whose default key is the press_key key `key`. */
export async function mappingsForKey(dir: string, key: string): Promise<KeyMapping[]> {
  const names = new Set(mapperNames(key));
  return (await keyMappingsIn(dir)).filter((m) => names.has(m.key));
}
