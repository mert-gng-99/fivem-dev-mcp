// Which log lines keep a quiet window open. Shared by the restart wait loop and the input settle loop.
// A line extends the window when it concerns the resource under test, when it is a warning or error that no resource
// owns, or when it is an error of a resource that depends on it or that it depends on. Plain lines of other resources
// never extend it. Everything is still collected by the callers, this only decides about the timer.
import type { HubEvent } from './events.js';
import { continuesTrace } from './logParse.js';
import type { LogEvent } from './types.js';

export type ExtendKind = 'own' | 'unattributed' | 'related' | 'other-first';

export interface QuietCounts {
  own: number;
  unattributed: number;
  related: number;
  /** First error of an other resource, counted once per resource when no dependency list was available. */
  otherFirst: number;
  /** Lines that did not extend the window. */
  ignored: number;
}

export function emptyCounts(): QuietCounts {
  return { own: 0, unattributed: 0, related: 0, otherFirst: 0, ignored: 0 };
}

export class QuietRule {
  readonly counts: QuietCounts = emptyCounts();
  private readonly otherSeen = new Set<string>();
  private open: LogEvent | undefined;

  /**
   * `related`: lower case names of the resources the resource depends on and of those that depend on it. Undefined when
   * the manifests could not be read, then the first error of each other resource extends the window once.
   */
  constructor(
    private readonly isMine: (e: HubEvent) => boolean,
    private readonly related?: ReadonlySet<string>,
  ) {}

  /** The reason this line keeps the window open, or undefined when it does not. */
  judge(e: HubEvent): ExtendKind | undefined {
    const kind = this.kindOf(e);
    if (kind === undefined) {
      this.counts.ignored++;
      return undefined;
    }
    if (kind === 'own') this.counts.own++;
    else if (kind === 'unattributed') this.counts.unattributed++;
    else if (kind === 'related') this.counts.related++;
    else this.counts.otherFirst++;
    this.open = e;
    return kind;
  }

  private kindOf(e: HubEvent): ExtendKind | undefined {
    if (this.isMine(e)) return 'own';
    // Traceback lines that arrive as their own events belong to the relevant error before them.
    const o = this.open;
    if (o && e.level !== 'error' && e.channel === o.channel && continuesTrace(o, e.text, o.trace?.at(-1))) return 'own';
    const owner = e.resource?.trim().toLowerCase();
    if (!owner) return e.level === 'info' ? undefined : 'unattributed';
    if (e.level !== 'error') return undefined;
    if (this.related) return this.related.has(owner) ? 'related' : undefined;
    if (this.otherSeen.has(owner)) return undefined;
    this.otherSeen.add(owner);
    return 'other-first';
  }
}

export function describeCounts(c: QuietCounts): string {
  const parts: string[] = [];
  if (c.own > 0) parts.push(`${c.own} of the resource`);
  if (c.unattributed > 0) parts.push(`${c.unattributed} warning or error line(s) of no resource`);
  if (c.related > 0) parts.push(`${c.related} error(s) of related resources`);
  if (c.otherFirst > 0) parts.push(`${c.otherFirst} first error(s) of other resources`);
  return parts.length > 0 ? parts.join(', ') : 'none';
}
