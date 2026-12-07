// Fixed JavaScript templates that run inside NUI pages through Runtime.evaluate. There is no way to pass your own
// code: callers pick a template by name and give it a JSON value. Each template is a function source in a string
// (this project has no DOM typings), built as `(${fn})(${JSON.stringify(args)})`.
//
// Rules for every template: read-only except where the name says otherwise (DOM_CLICK, FOCUS_FIELD,
// ROOT_FOCUS_IFRAME), never throw (errors come back as { error }), never touch the network, storage or cookies.

const HELPERS = String.raw`
var clip = function (s, n) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n); };
var tg = function (el) { return String(el && el.tagName || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 30); };
var box = function (el) { var r = el.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; };
var vis = function (el) {
  var r = el.getBoundingClientRect();
  if (r.width < 4 || r.height < 4) return false;
  var s = getComputedStyle(el);
  if (s.display === 'none' || s.visibility !== 'visible' || !(parseFloat(s.opacity) > 0)) return false;
  // opacity is not inherited: a page hidden with opacity 0 on a parent keeps opacity 1 on its children.
  return !faded(el.parentElement, 0);
};
var fadeCache = new Map();
var faded = function (p, depth) {
  if (!p || depth > 40) return false;
  if (fadeCache.has(p)) return fadeCache.get(p);
  var f = !(parseFloat(getComputedStyle(p).opacity) > 0) || faded(p.parentElement, depth + 1);
  fadeCache.set(p, f);
  return f;
};
/** Visible and at least partly inside the viewport. */
var onScreen = function (el) {
  if (!vis(el)) return false;
  var r = el.getBoundingClientRect();
  return r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight;
};
var NON_TEXT = { button: 1, checkbox: 1, radio: 1, submit: 1, reset: 1, file: 1, image: 1, range: 1, color: 1, hidden: 1 };
var isField = function (el) {
  if (!el || !el.tagName) return false;
  var t = el.tagName.toLowerCase();
  if (t === 'textarea') return true;
  if (t === 'input') return !NON_TEXT[(el.type || '').toLowerCase()];
  return el.isContentEditable === true;
};
var textOf = function (el) {
  return clip(el.innerText || el.textContent || el.value || el.getAttribute('aria-label') || el.title || '', 400).toLowerCase();
};
var hostOf = function (f) { try { return new URL(f.src).hostname; } catch (e) { return ''; } };
var iframes = function () {
  var list = Array.prototype.slice.call(document.querySelectorAll('iframe')); var seen = {};
  return list.map(function (f) { var h = hostOf(f); var i = seen[h] || 0; seen[h] = i + 1; return { el: f, host: h, index: i }; });
};
var labelOf = function (el) {
  var parts = [el.getAttribute('placeholder'), el.getAttribute('aria-label'), el.getAttribute('name'), el.getAttribute('title')];
  if (el.id) { var l = document.querySelector('label[for="' + String(el.id).replace(/["\\]/g, '') + '"]'); if (l) parts.push(l.textContent); }
  var p = el.closest ? el.closest('label') : null; if (p) parts.push(p.textContent);
  return clip(parts.join(' '), 400).toLowerCase();
};
`;

// find(a): a = { mode: 'click' | 'field', selector?, text?, label?, limit } -> { list: Element[], total, error? }
const FINDER = String.raw`
var find = function (a) {
  var out = [];
  var needle = a.text ? String(a.text).toLowerCase() : '';
  var lab = a.label ? String(a.label).toLowerCase() : '';
  var all;
  try {
    if (a.selector) all = Array.prototype.slice.call(document.querySelectorAll(a.selector));
    else if (a.mode === 'field') all = Array.prototype.slice.call(document.querySelectorAll('input, textarea, [contenteditable]'));
    else all = Array.prototype.slice.call(document.querySelectorAll('body *')).slice(0, 5000);
  } catch (e) { return { list: [], total: 0, error: 'bad_selector' }; }
  if (a.mode === 'field') all = all.filter(isField);
  if (lab) all = all.filter(function (el) { return labelOf(el).indexOf(lab) >= 0; });
  if (needle) {
    var hits = all.filter(function (el) { return textOf(el).indexOf(needle) >= 0; });
    if (!a.selector) {
      // Deepest element only: a parent whose child also matches would give a huge box.
      hits = hits.filter(function (el) {
        for (var i = 0; i < el.children.length; i++) if (textOf(el.children[i]).indexOf(needle) >= 0) return false;
        return true;
      });
    }
    all = hits;
  }
  return { list: all, total: all.length };
};
var describe = function (el, i) {
  var b = box(el); var cx = b.x + b.w / 2; var cy = b.y + b.h / 2;
  var inside = cx >= 0 && cy >= 0 && cx < innerWidth && cy < innerHeight;
  var hit = inside ? document.elementFromPoint(cx, cy) : null;
  return {
    i: i, tag: tg(el), id: clip(el.id, 60), cls: clip(el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className, 60),
    text: clip(el.innerText || el.textContent || el.value || '', 100), type: clip(el.type, 20), rect: b, visible: vis(el), inView: inside,
    disabled: el.disabled === true, onTop: !!hit && (hit === el || el.contains(hit)),
    hit: hit && hit !== el ? { tag: tg(hit), id: clip(hit.id, 60), text: clip(hit.innerText || hit.textContent || '', 60) } : null
  };
};
`;

function fn(body: string, withFinder = false): string {
  return `(a) => { try {${HELPERS}${withFinder ? FINDER : ''}${body} } catch (e) { return { error: clip(e && e.message, 200) }; } }`;
}

export const SCRIPTS = {
  /** Root page: size, pixel ratio and every iframe with its box. */
  ROOT_INFO: fn(String.raw`
    return { iw: innerWidth, ih: innerHeight, dpr: devicePixelRatio, href: clip(location.href, 200),
      iframes: iframes().slice(0, 100).map(function (f) { return { host: f.host, index: f.index, id: clip(f.el.id, 60), rect: box(f.el), visible: vis(f.el) }; }) };`),

  /** Root page: which element (or iframe) sits at each point. */
  HIT_ROOT: fn(String.raw`
    var list = iframes();
    return { hits: (a.points || []).slice(0, 60).map(function (p) {
      var el = document.elementFromPoint(p.x, p.y);
      if (!el) return null;
      if (el.tagName === 'IFRAME') { for (var i = 0; i < list.length; i++) if (list[i].el === el) return { iframe: true, host: list[i].host, index: list[i].index }; }
      return { iframe: false, tag: tg(el), id: clip(el.id, 60) };
    }) };`),

  /** Root page: give keyboard focus to one iframe, so key events reach its page. */
  ROOT_FOCUS_IFRAME: fn(String.raw`
    var list = iframes();
    for (var i = 0; i < list.length; i++) if (list[i].host === a.host && list[i].index === a.index) { list[i].el.focus(); return { ok: true }; }
    return { ok: false };`),

  /** One frame: visibility, focus, the focused element and optionally visible text. */
  FRAME_SUMMARY: fn(String.raw`
    // A frame is visible when an element on screen draws something: its own text, a picture or field, a background
    // or a border. Most resource pages keep an empty full-screen container, which alone does not count.
    var els = document.body ? document.body.querySelectorAll('*') : [];
    var n = Math.min(els.length, 2000); var visible = false; var parts = []; var len = 0; var max = a.textMax || 1500;
    var MEDIA = { img: 1, svg: 1, canvas: 1, video: 1, input: 1, button: 1, select: 1, textarea: 1 };
    var clear = function (c) { return !c || c === 'transparent' || /rgba\([^)]*,\s*0(\.0+)?\)$/.test(c); };
    var ownText = function (el) {
      var t = '';
      for (var c = el.firstChild; c; c = c.nextSibling) if (c.nodeType === 3) t += c.nodeValue;
      return t.replace(/\s+/g, ' ').trim();
    };
    var paints = function (el, text) {
      if (text || MEDIA[tg(el)]) return true;
      var s = getComputedStyle(el);
      if (s.backgroundImage && s.backgroundImage !== 'none') return true;
      if (!clear(s.backgroundColor)) return true;
      if (s.borderTopStyle !== 'none' && parseFloat(s.borderTopWidth) > 0 && !clear(s.borderTopColor)) return true;
      return s.boxShadow && s.boxShadow !== 'none';
    };
    // With a.hash, a 32-bit hash of the on-screen text: a menu that redraws its items inside the same frame changes it.
    var h = 0; var hashed = 0;
    for (var i = 0; i < n; i++) {
      var el = els[i];
      if (tg(el) === 'script' || tg(el) === 'style' || !onScreen(el)) continue;
      var t = ownText(el);
      if (!visible && paints(el, t)) visible = true;
      if (a.hash && t && hashed < 20000) {
        for (var k = 0; k < t.length && hashed < 20000; k++, hashed++) h = (Math.imul(h, 31) + t.charCodeAt(k)) | 0;
        h = (Math.imul(h, 31) + 10) | 0;
      }
      if (!a.includeText) { if (visible && !a.hash) break; continue; }
      if (t && len < max) { parts.push(t); len += t.length + 1; }
    }
    var ae = document.activeElement; var active = null;
    if (ae && ae !== document.body && ae !== document.documentElement) {
      active = { tag: tg(ae), id: clip(ae.id, 60), type: clip(ae.type, 20), name: clip(ae.name, 60), editable: isField(ae) };
    }
    var out = { href: clip(location.href, 300), title: clip(document.title, 100), iw: innerWidth, ih: innerHeight, visible: visible, hasFocus: document.hasFocus(), active: active };
    // Only text of elements that are on screen: innerText would also return pages hidden with opacity or moved away.
    if (a.includeText) out.text = clip(parts.join(' '), max);
    if (a.hash) out.textHash = h;
    return out;`),

  /** One frame: elements that match a selector and/or text, with boxes in CSS pixels of the frame. */
  FIND: fn(String.raw`
    var r = find(a);
    if (r.error) return { error: r.error };
    return { total: r.total, iw: innerWidth, ih: innerHeight, matches: r.list.slice(0, a.limit || 20).map(describe) };`, true),

  /** One frame: what sits at a point (CSS pixels of the frame). */
  FRAME_POINT: fn(String.raw`
    var el = document.elementFromPoint(a.x, a.y);
    if (!el) return { found: false };
    return { found: true, tag: tg(el), id: clip(el.id, 60), cls: clip(el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className, 60), text: clip(el.innerText || el.textContent || el.value || '', 80) };`),

  /** One frame: element.click() on the index-th match. The page sees isTrusted false. */
  DOM_CLICK: fn(String.raw`
    var r = find(a);
    if (r.error) return { error: r.error };
    var el = r.list[a.index || 0];
    if (!el) return { clicked: false, reason: 'not_found' };
    if (el.disabled === true) return { clicked: false, reason: 'disabled' };
    el.click();
    return { clicked: true, tag: tg(el), id: clip(el.id, 60), text: clip(el.innerText || el.textContent || '', 80) };`, true),

  /** One frame: focus a text field (the index-th match, or the already focused one) and optionally select its content. */
  FOCUS_FIELD: fn(String.raw`
    var el;
    if (a.useActive) { el = document.activeElement; if (!isField(el)) return { ok: false, reason: 'no_focused_field' }; }
    else {
      var r = find({ mode: 'field', selector: a.selector, label: a.label });
      if (r.error) return { ok: false, reason: r.error };
      el = r.list[a.index || 0];
      if (!el) return { ok: false, reason: 'not_found', total: r.total };
    }
    if (el.disabled === true || el.readOnly === true) return { ok: false, reason: 'not_editable' };
    el.focus();
    if (a.clear) {
      if (el.isContentEditable && el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA') {
        var range = document.createRange(); range.selectNodeContents(el);
        var sel = getSelection(); sel.removeAllRanges(); sel.addRange(range);
      } else { try { el.select(); } catch (e) { try { el.setSelectionRange(0, String(el.value).length); } catch (e2) {} } }
    }
    var v = el.isContentEditable && el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA' ? el.textContent : el.value;
    return { ok: true, tag: tg(el), type: clip(el.type, 20), len: String(v || '').length, head: clip(v, 200), focused: document.activeElement === el };`, true),

  /** One frame: length and start of the focused field's value. */
  FIELD_READ: fn(String.raw`
    var el = document.activeElement;
    if (!isField(el)) return { ok: false };
    var v = el.isContentEditable && el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA' ? el.textContent : el.value;
    return { ok: true, len: String(v || '').length, head: clip(v, 200) };`),
} as const;

export type ScriptName = keyof typeof SCRIPTS;

/** `(${fn})(${JSON.stringify(args)})`, with a marker comment so tests and logs can tell templates apart. */
export function buildExpression(name: ScriptName, args: unknown): string {
  if (!Object.hasOwn(SCRIPTS, name)) throw new Error(`unknown NUI script template "${String(name).slice(0, 40)}"`);
  return `/*nui:${name}*/(${SCRIPTS[name]})(${JSON.stringify(args ?? {})})`;
}
