// Which resource does a log event belong to.
import type { LogEvent } from './types.js';

/** FXServer cuts console channel tags to 20 characters ("script:" + 13, "resources:" + 10). */
const CHANNEL_TAG_MAX = 20;

function esc(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** True when the event belongs to `res` or names it in its text or call chain. */
export function concerns(e: LogEvent, res: string): boolean {
  const r = res.toLowerCase();
  if (e.resource?.toLowerCase() === r) return true;
  // Long names are cut in the channel tag: "[resources:demo_dead_]" belongs to demo_dead_track.
  const ch = e.channel?.toLowerCase();
  if (ch && ch.length >= CHANNEL_TAG_MAX) {
    // "rcon/script:mcp_trap" is a line the resource printed while the ensure command ran.
    const m = /^(?:rcon\/)?(?:script|resources):(.+)$/.exec(ch);
    if (m?.[1] && r.startsWith(m[1])) return true;
  }
  const at = `@${r}/`;
  if (e.file?.toLowerCase().startsWith(at)) return true;
  if (e.text.toLowerCase().includes(at)) return true;
  if (new RegExp(`\\bresource [\`'"]?${esc(r)}(?![\\w-])`, 'i').test(e.text)) return true;
  return (e.trace ?? []).some((t) => t.toLowerCase().includes(at));
}

