// What the nui_* tools do on top of the DevTools client: read the open pages, click, type, press keys inside a page.
// Everything that comes out of a page is untrusted and leaves through the callers' untrustedBlock.
import { guardCommand, tokenizeConsole } from './console.js';
import type { AppContext } from './context.js';
import { FivemMcpError } from './errors.js';
import { OS_INPUT_HOWTO, probeBridge, requireOs } from './inputBridge.js';
import type { Probe } from './inputBridge.js';
import { guardClientCommand } from './tools/gameTools.js';
import type { KeyDef } from './keys.js';
import { checkScale, cssToImage, imageToCss, resourceOfHost } from './nui.js';
import { leaseNui, withLeasedNui } from './nuiSession.js';
import type { NuiDevtools, NuiFrame, Viewport } from './nui.js';
import { countDrawn, decodePng, downscale, encodePng, flattenPixels, MIN_DRAWN_PIXELS } from './png.js';
import { assertOsText, assertUsableWindow, mapImagePoint, normalizeToVirtual } from './osInput.js';
import { lastScreenshotSize, screenshotSizesDiffer } from './screenState.js';
import type { ScreenLayer } from './screenState.js';
import { sleep } from './util.js';
import type { ActionReport, UiFrame } from './verify.js';

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface RootIframe {
  host: string;
  index: number;
  id: string;
  rect: Rect;
  visible: boolean;
}

interface RootInfo extends Viewport {
  dpr: number;
  iframes: RootIframe[];
}

export interface FrameSummary {
  href: string;
  title: string;
  iw: number;
  ih: number;
  visible: boolean;
  hasFocus: boolean;
  active: { tag: string; id: string; type: string; name: string; editable: boolean } | null;
  text?: string;
  /** 32-bit hash of the on-screen text, only when asked for. */
  textHash?: number;
  /** Set by scan when the page did not answer (a reload between the frame list and the read): its state is unknown. */
  unread?: true;
}

interface Entry {
  frame: NuiFrame;
  iframe?: RootIframe;
  summary: FrameSummary;
  /** The iframe is shown and the page has something visible in it. */
  visible: boolean;
}

interface Scan {
  rootFrame: NuiFrame;
  rootInfo: RootInfo;
  entries: Entry[];
}

interface Match {
  i: number;
  tag: string;
  id: string;
  cls: string;
  text: string;
  type: string;
  rect: Rect;
  visible: boolean;
  inView: boolean;
  disabled: boolean;
  onTop: boolean;
  hit: { tag: string; id: string; text: string } | null;
}

interface FindResult {
  total: number;
  iw: number;
  ih: number;
  matches: Match[];
}

/** Reads the root page and every allowed frame (their iframe boxes, visibility, focus). */
async function scan(nui: NuiDevtools, opts: { includeText?: boolean; only?: string; hash?: boolean } = {}): Promise<Scan> {
  const frames = await nui.frames();
  const rootFrame = frames.find((f) => f.isRoot);
  if (!rootFrame) throw new FivemMcpError('NUI_NOT_FIVEM', 'no root page');
  const rootInfo = await nui.evaluate<RootInfo>(rootFrame, 'ROOT_INFO');
  const seen = new Map<string, number>();
  const picked: { frame: NuiFrame; iframe: RootIframe | undefined }[] = [];
  for (const frame of frames) {
    if (frame.isRoot) continue;
    const n = seen.get(frame.resource) ?? 0;
    seen.set(frame.resource, n + 1);
    if (opts.only !== undefined && frame.resource !== opts.only) continue;
    picked.push({ frame, iframe: rootInfo.iframes.find((f) => resourceOfHost(f.host) === frame.resource && f.index === n) });
  }
  // One request per frame, all sent at once: the debugger answers them in parallel, so a server with 60 pages costs
  // about one round trip instead of 60.
  const args = { includeText: opts.includeText === true, textMax: 1500, ...(opts.hash === true ? { hash: true } : {}) };
  const summaries = await Promise.all(
    picked.map((p) =>
      nui.evaluate<FrameSummary>(p.frame, 'FRAME_SUMMARY', args).catch((): FrameSummary => ({ href: '', title: '', iw: 0, ih: 0, visible: false, hasFocus: false, active: null, unread: true })),
    ),
  );
  const entries: Entry[] = picked.map((p, i) => ({
    frame: p.frame,
    ...(p.iframe ? { iframe: p.iframe } : {}),
    summary: summaries[i]!,
    visible: (p.iframe?.visible ?? true) && summaries[i]!.visible,
  }));
  return { rootFrame, rootInfo, entries };
}

/** Frame names and whether each is visible or focused. Used by runVerified for the before/after UI diff. */
export async function uiFrames(ctx: AppContext): Promise<UiFrame[]> {
  return withLeasedNui(ctx, async (nui) => {
    const s = await scan(nui, { hash: true });
    // A frame keeps DOM focus after its panel hides: only a visible frame counts as focused.
    return s.entries.map((e) => ({
      name: e.frame.resource,
      visible: e.visible,
      focused: e.visible && e.summary.hasFocus,
      ...(typeof e.summary.textHash === 'number' ? { textHash: e.summary.textHash } : {}),
      // Not read is not hidden: a diff or a closed check must not count it as closed.
      ...(e.summary.unread === true ? { unread: true as const } : {}),
    }));
  });
}

function nameList(entries: Entry[]): string {
  const names = [...new Set(entries.filter((e) => e.visible).map((e) => e.frame.resource))];
  return names.length > 0 ? names.join(', ') : '(no visible frame)';
}

/**
 * The image size that x,y (or the returned boxes) are measured in. With `pick` "strict" (clicks), a screenshot that
 * returned a game image and a UI image of different sizes is refused unless imageLayer or imageWidth/imageHeight says
 * which one the pixels come from: guessing would click the wrong place.
 */
function imageSizeOf(
  a: { imageWidth?: number | undefined; imageHeight?: number | undefined; imageLayer?: ScreenLayer | undefined },
  pick: 'strict' | 'newest' = 'newest',
): { width: number; height: number } | undefined {
  if (a.imageWidth !== undefined && a.imageHeight !== undefined) return { width: a.imageWidth, height: a.imageHeight };
  if (a.imageWidth !== undefined || a.imageHeight !== undefined) throw new FivemMcpError('BAD_ARGS', 'pass imageWidth and imageHeight together');
  if (pick === 'strict' && a.imageLayer === undefined && screenshotSizesDiffer()) {
    throw new FivemMcpError(
      'SCALE_UNKNOWN',
      'the newest screenshot returned a game image and a UI image of different sizes: pass imageLayer "ui" or "game" for the image x,y were read from (or imageWidth and imageHeight)',
    );
  }
  const last = lastScreenshotSize(a.imageLayer);
  return last ? { width: last.width, height: last.height } : undefined;
}

// ---------------------------------------------------------------------------
// nui_state
// ---------------------------------------------------------------------------

export interface NuiStateArgs {
  frame?: string | undefined;
  selector?: string | undefined;
  text?: string | undefined;
  includeText?: boolean | undefined;
  limit?: number | undefined;
  imageWidth?: number | undefined;
  imageHeight?: number | undefined;
  imageLayer?: ScreenLayer | undefined;
  /** List hidden frames in full too (default: only their names under hiddenFrames). */
  allFrames?: boolean | undefined;
  player?: number | undefined;
  /** Internal (target tool): do not ask the bridge for the NUI focus flag. */
  skipProbe?: boolean | undefined;
}

export async function nuiState(ctx: AppContext, a: NuiStateArgs): Promise<{ data: Record<string, unknown>; notes: string[] }> {
  const notes: string[] = [];
  const image = imageSizeOf(a);
  if (image && a.imageLayer === undefined && a.imageWidth === undefined && screenshotSizesDiffer()) {
    notes.push(`the newest screenshot returned two images of different sizes: boxes are in pixels of the ${lastScreenshotSize()?.layer ?? 'ui'} image (${image.width}x${image.height}). Pass imageLayer to pick the other one`);
  }
  const probe: Probe = a.skipProbe === true ? { ok: false, error: 'skipped' } : await probeBridge(ctx, a.player);
  if (!probe.ok && a.skipProbe !== true) notes.push(`the bridge probe failed (${probe.error}): nuiFocused and pauseMenu are unknown`);
  return withLeasedNui(ctx, async (nui) => {
    const s = await scan(nui, { includeText: a.includeText === true, ...(a.frame !== undefined ? { only: a.frame } : {}) });
    if (a.frame !== undefined && s.entries.length === 0) {
      throw new FivemMcpError('NUI_FRAME_NOT_FOUND', `no frame for resource "${a.frame}" is open (the frame tree is only read from the root page; open frames: none matched)`);
    }
    const vp = s.rootInfo;
    const toImg = (r: Rect): Rect => {
      if (!image) return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) };
      const p = cssToImage(r.x, r.y, image, vp);
      return { x: p.x, y: p.y, w: Math.round((r.w * image.width) / vp.iw), h: Math.round((r.h * image.height) / vp.ih) };
    };
    if (!image && (a.selector !== undefined || a.text !== undefined)) {
      notes.push('no screenshot has been taken yet and no imageWidth/imageHeight was given: boxes are in CSS pixels. Take a screenshot to get screenshot pixels');
    }
    const wantMatches = a.selector !== undefined || a.text !== undefined;
    const frames: Record<string, unknown>[] = [];
    const hiddenFrames: string[] = [];
    // focused means: the frame shows something, holds DOM focus, and the game gives NUI the keys (when known).
    // A hidden frame keeps DOM focus after its panel closes, so DOM focus alone is not enough.
    const gameFocus = probe.ok ? probe.probe.nuiFocused === true : true;
    for (const e of s.entries) {
      if (!e.visible && a.frame === undefined && !a.allFrames) {
        hiddenFrames.push(e.frame.resource);
        continue;
      }
      const row: Record<string, unknown> = {
        frame: e.frame.resource,
        visible: e.visible,
        focused: e.visible && e.summary.hasFocus && gameFocus,
        url: e.summary.href,
        title: e.summary.title,
        size: { w: e.summary.iw, h: e.summary.ih },
        ...(e.summary.active ? { activeElement: e.summary.active } : {}),
        // Text of a hidden frame is not on screen: it is left out so it cannot be mistaken for what the player sees.
        ...(e.summary.text !== undefined && e.visible ? { text: e.summary.text } : {}),
      };
      if (wantMatches && (e.visible || a.frame !== undefined)) {
        const found = await nui.evaluate<FindResult>(e.frame, 'FIND', {
          mode: 'click',
          ...(a.selector !== undefined ? { selector: a.selector } : {}),
          ...(a.text !== undefined ? { text: a.text } : {}),
          limit: a.limit ?? 20,
        });
        const points = found.matches.map((m) => ({ x: (e.iframe?.rect.x ?? 0) + m.rect.x + m.rect.w / 2, y: (e.iframe?.rect.y ?? 0) + m.rect.y + m.rect.h / 2 }));
        const hits = points.length > 0 ? (await nui.evaluate<{ hits: (RootHit | null)[] }>(s.rootFrame, 'HIT_ROOT', { points })).hits : [];
        row['matchTotal'] = found.total;
        row['matches'] = found.matches.map((m, idx) => ({
          index: m.i,
          tag: safeTag(m.tag),
          id: m.id,
          class: m.cls,
          text: m.text,
          type: m.type,
          box: toImg(m.rect),
          visible: m.visible,
          disabled: m.disabled,
          onTop: m.onTop && hitIsFrame(hits[idx], e),
          ...(m.hit ? { coveredBy: { ...m.hit, tag: safeTag(m.hit.tag) } } : {}),
        }));
      }
      frames.push(row);
    }
    if (nui.skippedFrames > 0) notes.push(`${nui.skippedFrames} frame(s) from other origins were skipped`);
    const data: Record<string, unknown> = {
      ...(probe.ok ? { nuiFocused: probe.probe.nuiFocused, pauseMenu: probe.probe.pauseMenu, ...(probe.probe.screen ? { screen: probe.probe.screen } : {}) } : {}),
      viewport: { w: vp.iw, h: vp.ih, dpr: vp.dpr },
      units: image ? 'screenshot pixels' : 'css pixels',
      ...(image ? { imageSize: { w: image.width, h: image.height } } : {}),
      frames,
      ...(hiddenFrames.length > 0 ? { hiddenFrames } : {}),
    };
    return { data, notes };
  });
}

interface RootHit {
  iframe: boolean;
  host?: string;
  index?: number;
  tag?: string;
  id?: string;
}

function hitIsFrame(hit: RootHit | null | undefined, e: Entry): boolean {
  if (!hit || !hit.iframe || !e.iframe) return false;
  return hit.host === e.iframe.host && hit.index === e.iframe.index;
}

// ---------------------------------------------------------------------------
// Mouse and keys through CDP
// ---------------------------------------------------------------------------

async function cdpMouse(nui: NuiDevtools, x: number, y: number, button: 'left' | 'right', double: boolean): Promise<void> {
  const b = button === 'left' ? 'left' : 'right';
  const buttons = button === 'left' ? 1 : 2;
  await nui.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
  for (let n = 1; n <= (double ? 2 : 1); n++) {
    await nui.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: b, buttons, clickCount: n });
    await sleep(40);
    await nui.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: b, buttons: 0, clickCount: n });
    if (double && n === 1) await sleep(40);
  }
}

/**
 * A key into the page: into the frame that holds DOM focus, else the topmost visible frame. `progress.sent` turns true
 * right before the first key event goes out, so a caller can tell "certainly not pressed" from "maybe pressed".
 */
export async function nuiPressKey(
  ctx: AppContext,
  def: KeyDef,
  modifiers: { cdp: NonNullable<KeyDef['cdp']> }[],
  holdMs: number,
  progress: { sent: boolean } = { sent: false },
): Promise<{ frame: string }> {
  const cdp = def.cdp;
  if (!cdp) throw new FivemMcpError('KEY_REFUSED', 'this key has no NUI form');
  return withLeasedNui(ctx, async (nui) => {
    const s = await scan(nui);
    let target = s.entries.find((e) => e.summary.hasFocus && e.visible);
    if (!target) {
      const visible = s.entries.filter((e) => e.visible);
      target = visible[visible.length - 1];
      if (!target) throw new FivemMcpError('NUI_FRAME_NOT_FOUND', 'no visible NUI frame to press the key in');
      if (target.iframe) await nui.evaluate(s.rootFrame, 'ROOT_FOCUS_IFRAME', { host: target.iframe.host, index: target.iframe.index });
    }
    const mods = modifiers.map((m) => m.cdp);
    const flags = (mods.some((m) => m.key === 'Shift') ? 8 : 0) | (mods.some((m) => m.key === 'Control') ? 2 : 0);
    progress.sent = true;
    for (const m of mods) await nui.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: m.key, code: m.code, windowsVirtualKeyCode: m.keyCode, modifiers: flags });
    const base = { key: cdp.key, code: cdp.code, windowsVirtualKeyCode: cdp.keyCode, modifiers: flags };
    await nui.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
    if (cdp.text !== undefined && flags === 0) await nui.send('Input.dispatchKeyEvent', { type: 'char', ...base, text: cdp.text });
    if (holdMs > 0) await sleep(Math.min(holdMs, 2000));
    await nui.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    for (const m of [...mods].reverse()) await nui.send('Input.dispatchKeyEvent', { type: 'keyUp', key: m.key, code: m.code, windowsVirtualKeyCode: m.keyCode, modifiers: 0 });
    return { frame: target.frame.resource };
  });
}

// ---------------------------------------------------------------------------
// nui_click
// ---------------------------------------------------------------------------

export interface NuiClickArgs {
  frame?: string | undefined;
  selector?: string | undefined;
  text?: string | undefined;
  index?: number | undefined;
  x?: number | undefined;
  y?: number | undefined;
  imageWidth?: number | undefined;
  imageHeight?: number | undefined;
  imageLayer?: ScreenLayer | undefined;
  button?: 'left' | 'right' | undefined;
  double?: boolean | undefined;
  via?: 'auto' | 'cdp' | 'dom' | 'os' | undefined;
  /** Only with via "os": bring the game window to the front first. Default false. */
  bringToFront?: boolean | undefined;
  player?: number | undefined;
  /**
   * Internal (target tool): the element text read earlier. The click is refused with NUI_ELEMENT_CHANGED when the
   * element at index no longer has this text (spaces folded), so a page that re-rendered is never clicked blind.
   */
  expectText?: string | undefined;
}

/** Element text in the form the target tool compares: runs of white space folded to one space, trimmed. */
export function foldText(t: unknown): string {
  return String(t ?? '').replace(/\s+/g, ' ').trim();
}

/** A tag name from a page, made safe to show: lower case letters, digits and '-', at most 30 characters. */
export function safeTag(tag: unknown): string {
  const t = String(tag ?? '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 30);
  return t === '' ? '?' : t;
}

function describeTarget(m: Match): Record<string, unknown> {
  return { tag: safeTag(m.tag), id: m.id, text: m.text, box: m.rect };
}

/** Adds what the background path needs and how OS input is turned on to a "debugger not reachable" error. */
function backgroundUnavailable(e: unknown): unknown {
  if (e instanceof FivemMcpError && (e.code === 'NUI_UNAVAILABLE' || e.code === 'NUI_NOT_FIVEM')) {
    return new FivemMcpError(
      e.code,
      `${e.message}. The background path for NUI pages is the NUI debugger: type nui_devtools in the F8 console once. OS input is never used automatically. ${OS_INPUT_HOWTO}`,
    );
  }
  return e;
}

export async function nuiClick(ctx: AppContext, a: NuiClickArgs): Promise<ActionReport> {
  const coordinate = a.x !== undefined || a.y !== undefined;
  const element = a.selector !== undefined || a.text !== undefined;
  if (coordinate === element) throw new FivemMcpError('BAD_ARGS', 'give either selector/text (with optional frame, index) or x and y, not both and not neither');
  if (coordinate && (a.x === undefined || a.y === undefined)) throw new FivemMcpError('BAD_ARGS', 'x and y go together');
  const via = a.via ?? 'auto';
  // The flag check comes first, so every os call with the flag off gives the same OS_INPUT_OFF answer.
  if (via === 'os') requireOs(ctx);
  if (via === 'os' && !coordinate) throw new FivemMcpError('BAD_ARGS', 'via "os" needs x and y: it cannot look at the page');
  if (via === 'dom' && !element) throw new FivemMcpError('BAD_ARGS', 'via "dom" needs selector or text');
  if (a.bringToFront === true && via !== 'os') throw new FivemMcpError('BAD_ARGS', 'bringToFront only works with via "os" (the other paths run in the background)');
  const button = a.button ?? 'left';
  const double = a.double === true;

  if (via === 'os') return osClick(ctx, a, button, double);

  let lease: Awaited<ReturnType<typeof leaseNui>>;
  try {
    lease = await leaseNui(ctx);
  } catch (e) {
    throw backgroundUnavailable(e);
  }
  const nui = lease.nui;
  try {
    const s = await scan(nui);
    return element ? await clickElement(nui, s, a, via === 'dom', button, double) : await clickPoint(nui, s, a, button, double);
  } finally {
    lease.release();
  }
}

async function clickElement(nui: NuiDevtools, s: Scan, a: NuiClickArgs, dom: boolean, button: 'left' | 'right', double: boolean): Promise<ActionReport> {
  const candidates = a.frame !== undefined ? s.entries.filter((e) => e.frame.resource === a.frame) : s.entries.filter((e) => e.visible);
  if (a.frame !== undefined && candidates.length === 0) {
    throw new FivemMcpError('NUI_FRAME_NOT_FOUND', `no frame for resource "${a.frame}" is open. Visible frames: ${nameList(s.entries)}`);
  }
  // Without an index the first match that is visible and on screen wins: pages often keep a hidden copy of a button
  // (an earlier step, a template) ahead of the one the player sees.
  const shown = (x: Match): boolean => x.visible && x.inView;
  let hitEntry: Entry | undefined;
  let found: FindResult | undefined;
  let index = a.index ?? 0;
  let firstFound: { entry: Entry; result: FindResult } | undefined;
  for (const e of candidates) {
    const f = await nui.evaluate<FindResult>(e.frame, 'FIND', { mode: 'click', ...(a.selector !== undefined ? { selector: a.selector } : {}), ...(a.text !== undefined ? { text: a.text } : {}), limit: 50 });
    if (f.total === 0) continue;
    firstFound ??= { entry: e, result: f };
    if (a.index === undefined) {
      const pick = f.matches.findIndex(shown);
      if (pick >= 0) {
        hitEntry = e;
        found = f;
        index = pick;
        break;
      }
      continue;
    }
    if (a.frame !== undefined || f.matches[index]) {
      hitEntry = e;
      found = f;
      break;
    }
  }
  if (!hitEntry && a.index === undefined && firstFound) {
    // Every match is hidden: report the first one.
    hitEntry = firstFound.entry;
    found = firstFound.result;
  }
  const m = found?.matches[index];
  if (!hitEntry || !found || !m) {
    throw new FivemMcpError(
      'NUI_ELEMENT_NOT_FOUND',
      found && found.total > 0
        ? `only ${found.total} element(s) match, index ${index} does not exist`
        : `no element matches in ${a.frame !== undefined ? `frame "${a.frame}"` : `the visible frames (${nameList(s.entries)})`}. Use nui_state with the same selector or text to see what is on the page`,
    );
  }
  if (!shown(m)) {
    const others = found.matches.filter(shown).map((x) => x.i);
    const hint =
      a.index === undefined
        ? ` None of the ${found.total} match(es) is visible. Use nui_state with the same selector or text to see them`
        : others.length > 0
          ? ` Visible matches have index ${others.slice(0, 5).join(', ')}`
          : '';
    throw new FivemMcpError('NUI_ELEMENT_NOT_FOUND', `the element exists but is not visible${m.inView ? '' : ' (its center is outside the screen)'}: <${safeTag(m.tag)}>.${hint}`);
  }
  if (a.expectText !== undefined && foldText(m.text) !== a.expectText) {
    throw new FivemMcpError('NUI_ELEMENT_CHANGED', 'the page changed between reading and clicking: the element at that index has other text now, nothing was clicked');
  }
  if (dom) {
    const r = await nui.evaluate<{ clicked: boolean; reason?: string }>(hitEntry.frame, 'DOM_CLICK', { mode: 'click', ...(a.selector !== undefined ? { selector: a.selector } : {}), ...(a.text !== undefined ? { text: a.text } : {}), index });
    if (!r.clicked) throw new FivemMcpError('NUI_ELEMENT_NOT_FOUND', `the element could not be clicked (${r.reason ?? 'unknown'})`);
    return {
      delivered: true,
      via: 'dom',
      details: { frame: hitEntry.frame.resource, isTrusted: false, note: 'element.click() from the page: the page sees isTrusted false' },
      playerData: { clicked: describeTarget(m) },
      hintIfQuiet: 'the click was delivered but nothing changed; the page may ignore untrusted clicks, retry with via "cdp"',
    };
  }
  const rect = hitEntry.iframe?.rect ?? { x: 0, y: 0, w: 0, h: 0 };
  const cx = rect.x + m.rect.x + m.rect.w / 2;
  const cy = rect.y + m.rect.y + m.rect.h / 2;
  // Hit test twice: inside the frame (is the element on top?) and in the root page (is this frame on top at that point?).
  if (!m.onTop) {
    throw new FivemMcpError('NUI_COVERED', `another element covers the center of the target in frame "${hitEntry.frame.resource}": ${m.hit ? `<${safeTag(m.hit.tag)}> (close it, or use via "dom")` : 'unknown'}`);
  }
  const hits = (await nui.evaluate<{ hits: (RootHit | null)[] }>(s.rootFrame, 'HIT_ROOT', { points: [{ x: cx, y: cy }] })).hits;
  const top = hits[0];
  if (!hitIsFrame(top, hitEntry)) throw new FivemMcpError('NUI_COVERED', coveredText(s, top, hitEntry.frame.resource));
  await cdpMouse(nui, cx, cy, button, double);
  return {
    delivered: true,
    via: 'cdp',
    details: { frame: hitEntry.frame.resource, button, double, point: { cssX: Math.round(cx), cssY: Math.round(cy) } },
    playerData: { clicked: describeTarget(m) },
    hintIfQuiet: 'the click was delivered but nothing changed; check the element with nui_state, or try via "dom"',
  };
}

function coveredText(s: Scan, top: RootHit | null | undefined, wanted: string): string {
  if (!top) return `nothing is under the target point of frame "${wanted}"`;
  if (top.iframe) {
    const e = s.entries.find((x) => x.iframe && x.iframe.host === top.host && x.iframe.index === top.index);
    return `frame "${e?.frame.resource ?? '(other origin)'}" is on top of "${wanted}" at that point: close it, or click with via "dom" to skip the hit test`;
  }
  return `a page element <${safeTag(top.tag)}> of the NUI root is on top of frame "${wanted}" at that point`;
}

async function clickPoint(nui: NuiDevtools, s: Scan, a: NuiClickArgs, button: 'left' | 'right', double: boolean): Promise<ActionReport> {
  const image = imageSizeOf(a, 'strict');
  if (!image) throw new FivemMcpError('SCALE_UNKNOWN', 'no image size: take a screenshot first, or pass imageWidth and imageHeight with x and y');
  checkScale(image, s.rootInfo);
  const css = imageToCss(a.x!, a.y!, image, s.rootInfo);
  if (css.x < 0 || css.y < 0 || css.x >= s.rootInfo.iw || css.y >= s.rootInfo.ih) {
    throw new FivemMcpError('BAD_ARGS', `x,y is outside the ${image.width}x${image.height} image`);
  }
  const hit = (await nui.evaluate<{ hits: (RootHit | null)[] }>(s.rootFrame, 'HIT_ROOT', { points: [css] })).hits[0];
  let target: Record<string, unknown>;
  if (hit?.iframe) {
    const e = s.entries.find((x) => x.iframe && x.iframe.host === hit.host && x.iframe.index === hit.index);
    if (!e) throw new FivemMcpError('NUI_COVERED', 'a frame from another origin is at that point: refused');
    if (a.frame !== undefined && e.frame.resource !== a.frame) throw new FivemMcpError('NUI_COVERED', coveredText(s, hit, a.frame));
    const local = { x: css.x - e.iframe!.rect.x, y: css.y - e.iframe!.rect.y };
    const p = await nui.evaluate<Record<string, unknown>>(e.frame, 'FRAME_POINT', local);
    target = { frame: e.frame.resource, ...p };
  } else {
    if (a.frame !== undefined) throw new FivemMcpError('NUI_COVERED', coveredText(s, hit, a.frame));
    target = { frame: 'game', element: hit ? { tag: safeTag(hit.tag), id: hit.id } : null };
  }
  await cdpMouse(nui, css.x, css.y, button, double);
  return {
    delivered: true,
    via: 'cdp',
    details: { button, double, image: { x: a.x, y: a.y }, point: { cssX: Math.round(css.x), cssY: Math.round(css.y) } },
    playerData: { hitElement: target },
    hintIfQuiet: 'the click was delivered but nothing changed; take a screenshot and check the coordinates',
  };
}

async function osClick(ctx: AppContext, a: NuiClickArgs, button: 'left' | 'right', double: boolean): Promise<ActionReport> {
  requireOs(ctx);
  const image = imageSizeOf(a, 'strict');
  if (!image) throw new FivemMcpError('SCALE_UNKNOWN', 'no image size: take a screenshot first, or pass imageWidth and imageHeight with x and y');
  if (a.x! < 0 || a.y! < 0 || a.x! >= image.width || a.y! >= image.height) {
    throw new FivemMcpError('BAD_ARGS', `x,y is outside the ${image.width}x${image.height} image`);
  }
  const probe = await probeBridge(ctx, a.player);
  if (!probe.ok || !probe.probe.nuiFocused) {
    throw new FivemMcpError(
      'NUI_NOT_FOCUSED',
      `the game does not have NUI focus${probe.ok ? '' : ` (probe failed: ${probe.error})`}: a real click would turn the camera instead of clicking a button. Open the menu first`,
    );
  }
  const w = await ctx.osInput.prepare(a.bringToFront === true);
  checkScale(image, { iw: w.client.w, ih: w.client.h });
  const { sx, sy } = mapImagePoint(a.x!, a.y!, image, w.client);
  const { nx, ny } = normalizeToVirtual(sx, sy, w.virtual);
  await ctx.osInput.click({ nx, ny, sx, sy, button, double });
  return {
    delivered: true,
    via: 'os',
    details: { button, double, image: { x: a.x, y: a.y }, screen: { x: sx, y: sy }, broughtGameForward: w.broughtForward },
    hintIfQuiet: 'the real click was delivered but nothing changed; take a screenshot and check the coordinates',
  };
}

// ---------------------------------------------------------------------------
// nui_type
// ---------------------------------------------------------------------------

export interface NuiTypeArgs {
  text: string;
  frame?: string | undefined;
  selector?: string | undefined;
  label?: string | undefined;
  index?: number | undefined;
  clear?: boolean | undefined;
  submit?: boolean | undefined;
  via?: 'auto' | 'cdp' | 'os' | undefined;
  /** Only with via "os": bring the game window to the front first. Default false. */
  bringToFront?: boolean | undefined;
  player?: number | undefined;
}

function hasControlChar(text: string): boolean {
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f) || cp === 0x2028 || cp === 0x2029) return true;
  }
  return false;
}

/**
 * Text that a chat box would run as a console command: the chat resource runs a message that starts with "/" through
 * ExecuteCommand, and ";" chains commands. Such text passes the same guards as client_command, server_command and
 * press_key commands, whatever field it is typed into (the agent cannot know which field forwards to the console).
 */
export function guardTypedText(ctx: AppContext, text: string): void {
  const t = text.trimStart();
  if (!t.startsWith('/')) return;
  const command = t.slice(1);
  for (const tokens of tokenizeConsole(command)) {
    const verb = tokens[0] ?? '';
    if (/^mcp/i.test(verb)) throw new FivemMcpError('PROTECTED', `Refusing to type "/${verb.slice(0, 40)}": names starting with mcp belong to the bridge`);
  }
  try {
    guardClientCommand(ctx.config, command);
    guardCommand(ctx.config, command);
  } catch (e) {
    if (e instanceof FivemMcpError) {
      throw new FivemMcpError(e.code, `Refusing to type text that starts with "/": a chat box would run it as a console command. ${e.message}`);
    }
    throw e;
  }
}

export async function nuiType(ctx: AppContext, a: NuiTypeArgs): Promise<ActionReport> {
  if (a.text.length < 1 || a.text.length > 500) throw new FivemMcpError('BAD_ARGS', 'text must be 1 to 500 characters');
  if (hasControlChar(a.text)) throw new FivemMcpError('BAD_ARGS', 'text may not hold control characters or line breaks: use submit for Enter');
  guardTypedText(ctx, a.text);
  const via = a.via ?? 'auto';
  if (a.bringToFront === true && via !== 'os') throw new FivemMcpError('BAD_ARGS', 'bringToFront only works with via "os" (the other paths run in the background)');
  if (via === 'os') return osType(ctx, a);
  let lease: Awaited<ReturnType<typeof leaseNui>>;
  try {
    lease = await leaseNui(ctx);
  } catch (e) {
    throw backgroundUnavailable(e);
  }
  const nui = lease.nui;
  try {
    const s = await scan(nui);
    const named = a.selector !== undefined || a.label !== undefined;
    let entry: Entry | undefined;
    let focusArgs: Record<string, unknown>;
    if (named) {
      const pool = a.frame !== undefined ? s.entries.filter((e) => e.frame.resource === a.frame) : s.entries.filter((e) => e.visible);
      if (a.frame !== undefined && pool.length === 0) throw new FivemMcpError('NUI_FRAME_NOT_FOUND', `no frame for resource "${a.frame}" is open. Visible frames: ${nameList(s.entries)}`);
      for (const e of pool) {
        const f = await nui.evaluate<FindResult>(e.frame, 'FIND', { mode: 'field', ...(a.selector !== undefined ? { selector: a.selector } : {}), ...(a.label !== undefined ? { label: a.label } : {}), limit: 1 });
        if (f.total > (a.index ?? 0)) {
          entry = e;
          break;
        }
      }
      if (!entry) throw new FivemMcpError('NUI_ELEMENT_NOT_FOUND', `no text field matches in ${a.frame !== undefined ? `frame "${a.frame}"` : `the visible frames (${nameList(s.entries)})`}`);
      focusArgs = { ...(a.selector !== undefined ? { selector: a.selector } : {}), ...(a.label !== undefined ? { label: a.label } : {}), index: a.index ?? 0, clear: a.clear === true };
    } else {
      entry = s.entries.find((e) => e.summary.hasFocus && e.summary.active?.editable && (a.frame === undefined || e.frame.resource === a.frame));
      if (!entry) throw new FivemMcpError('NUI_NO_FOCUSED_FIELD', 'no text field has focus: pass selector or label, or click the field first');
      focusArgs = { useActive: true, clear: a.clear === true };
    }
    if (entry.iframe) await nui.evaluate(s.rootFrame, 'ROOT_FOCUS_IFRAME', { host: entry.iframe.host, index: entry.iframe.index });
    const focus = await nui.evaluate<{ ok: boolean; reason?: string; len?: number; head?: string }>(entry.frame, 'FOCUS_FIELD', focusArgs);
    if (!focus.ok) {
      throw new FivemMcpError(focus.reason === 'no_focused_field' ? 'NUI_NO_FOCUSED_FIELD' : 'NUI_ELEMENT_NOT_FOUND', `the field could not be focused (${focus.reason ?? 'unknown'})`);
    }
    await nui.send('Input.insertText', { text: a.text });
    if (a.submit) {
      await nui.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
      await nui.send('Input.dispatchKeyEvent', { type: 'char', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
      await nui.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    }
    const after = await nui.evaluate<{ ok: boolean; len?: number; head?: string }>(entry.frame, 'FIELD_READ');
    const notes: string[] = [];
    const unchanged = after.ok && focus.len === after.len && focus.head === after.head;
    if (unchanged && !a.submit) notes.push('FIELD_UNCHANGED: the field value is the same after typing; the page may block input or the field lost focus');
    return {
      delivered: true,
      via: 'cdp',
      details: { frame: entry.frame.resource, typedChars: a.text.length, cleared: a.clear === true, submitted: a.submit === true },
      playerData: { fieldLengthBefore: focus.len ?? null, fieldLengthAfter: after.ok ? (after.len ?? null) : null, fieldStart: after.ok ? (after.head ?? '') : '' },
      notes,
      hintIfQuiet: 'the text was typed but nothing else changed; some UIs need submit=true or a click on a confirm button',
    };
  } finally {
    lease.release();
  }
}

async function osType(ctx: AppContext, a: NuiTypeArgs): Promise<ActionReport> {
  requireOs(ctx);
  assertOsText(a.text);
  guardTypedText(ctx, a.text);
  if (a.clear) throw new FivemMcpError('BAD_ARGS', 'clear needs the cdp path (the OS path cannot select the field content); use via "cdp"');
  const probe = await probeBridge(ctx, a.player);
  if (!probe.ok || !probe.probe.nuiFocused) {
    throw new FivemMcpError('NUI_NOT_FOCUSED', `the game does not have NUI focus${probe.ok ? '' : ` (probe failed: ${probe.error})`}: typed characters would go to the game, not to a field`);
  }
  await ctx.osInput.prepare(a.bringToFront === true);
  const r = await ctx.osInput.text(a.text);
  if (a.submit) await ctx.osInput.key([{ scan: 0x1c }], 60);
  return {
    delivered: true,
    via: 'os',
    details: { typedChars: r.typed, submitted: a.submit === true, note: 'the field cannot be read back through the OS path: check with a screenshot' },
    hintIfQuiet: 'the characters were sent but nothing else changed; check with a screenshot that a field had focus',
  };
}

// ---------------------------------------------------------------------------
// UI layer of the screenshot tool
// ---------------------------------------------------------------------------

export interface UiShot {
  /** Opaque RGB PNG: the NUI page flattened onto gray. */
  png: Buffer;
  width: number;
  height: number;
  /** 1 when the picture has the size of the NUI viewport, 0.5 and 0.25 when it was made smaller to fit maxBytes. */
  scale: number;
  /** Pixels that are drawn (not transparent) at full size. */
  drawnPixels: number;
}

/** Shrink factors tried in order until the flattened PNG fits maxBytes (1 = full size, 2 = half, 4 = quarter). */
const UI_FACTORS = [1, 2, 4];

/**
 * Takes the picture of the whole NUI root page (every resource frame inside it) through the debugger. Returns null
 * when nothing is drawn (fully transparent), so the caller can say so instead of sending a blank image.
 * The page itself is not touched: no page script runs, no emulation override is set, and exactly one plain capture
 * (fromSurface true, no clip) is sent. A smaller picture is made here in Node, not by asking the debugger again.
 */
export async function captureUiLayer(ctx: AppContext, maxBytes: number): Promise<UiShot | null> {
  const raw = await withLeasedNui(ctx, async (nui) => {
    // frames() checks that the page really is the NUI root page before anything is captured.
    const frames = await nui.frames();
    if (!frames.some((f) => f.isRoot)) throw new FivemMcpError('NUI_NOT_FIVEM', 'no root page');
    return nui.captureScreenshot();
  });
  // The socket is closed before the slow part (decode and encode).
  let img;
  try {
    img = decodePng(raw);
  } catch (e) {
    throw new FivemMcpError('NUI_UNAVAILABLE', `the NUI picture could not be read: ${(e as Error).message}`);
  }
  const drawnPixels = countDrawn(img);
  if (drawnPixels < MIN_DRAWN_PIXELS) return null;
  const flat = flattenPixels(img);
  let last: UiShot | undefined;
  for (const factor of UI_FACTORS) {
    const small = downscale(flat, factor);
    const png = encodePng(small, { alpha: false });
    last = { png, width: small.width, height: small.height, scale: 1 / factor, drawnPixels };
    if (png.length <= maxBytes) break;
  }
  return last ?? null;
}
