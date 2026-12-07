// Key tables: GTA control ids (engine path), set 1 scancodes (OS path) and DOM key data (NUI path).
// Never in any table: ALT (LMENU, RMENU), the Windows keys, APPS, F4, F12, DELETE, PRINTSCREEN.
import { FivemMcpError } from './errors.js';

export interface CdpKey {
  key: string;
  code: string;
  keyCode: number;
  /** Text a char event carries, when the key types one. */
  text?: string;
}

export interface KeyDef {
  /** GTA control ids a real press of this key sets (max 4). Empty: the key has no game control. */
  controls: number[];
  /** Set 1 scancode for the OS path. Missing: the OS path cannot press this key. */
  scan?: number;
  extended?: boolean;
  cdp?: CdpKey;
}

function letter(c: string, controls: number[], scan: number): KeyDef {
  return { controls, scan, cdp: { key: c.toLowerCase(), code: `Key${c}`, keyCode: c.charCodeAt(0), text: c.toLowerCase() } };
}

function digit(n: number, control: number): KeyDef {
  return { controls: [control], scan: 0x01 + n, cdp: { key: String(n), code: `Digit${n}`, keyCode: 0x30 + n, text: String(n) } };
}

function fkey(n: number, controls: number[], scan: number | undefined): KeyDef {
  return { controls, ...(scan !== undefined ? { scan } : {}), cdp: { key: `F${n}`, code: `F${n}`, keyCode: 0x6f + n } };
}

export const KEY_TABLE: Readonly<Record<string, KeyDef>> = Object.freeze({
  E: letter('E', [38, 46, 51], 0x12),
  F: letter('F', [23, 75], 0x21),
  G: letter('G', [47, 58], 0x22),
  H: letter('H', [74], 0x23),
  X: letter('X', [73], 0x2d),
  Z: letter('Z', [20], 0x2c),
  B: letter('B', [29], 0x30),
  ENTER: { controls: [176, 191, 201], scan: 0x1c, cdp: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' } },
  BACKSPACE: { controls: [177, 194, 202], scan: 0x0e, cdp: { key: 'Backspace', code: 'Backspace', keyCode: 8 } },
  ESC: { controls: [200], scan: 0x01, cdp: { key: 'Escape', code: 'Escape', keyCode: 27 } },
  TAB: { controls: [37], scan: 0x0f, cdp: { key: 'Tab', code: 'Tab', keyCode: 9 } },
  SPACE: { controls: [22], scan: 0x39, cdp: { key: ' ', code: 'Space', keyCode: 32, text: ' ' } },
  LSHIFT: { controls: [21], scan: 0x2a, cdp: { key: 'Shift', code: 'ShiftLeft', keyCode: 16 } },
  LCTRL: { controls: [36], scan: 0x1d, cdp: { key: 'Control', code: 'ControlLeft', keyCode: 17 } },
  UP: { controls: [172, 188], scan: 0x48, extended: true, cdp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 } },
  DOWN: { controls: [173, 187], scan: 0x50, extended: true, cdp: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 } },
  LEFT: { controls: [174, 189], scan: 0x4b, extended: true, cdp: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 } },
  RIGHT: { controls: [175, 190], scan: 0x4d, extended: true, cdp: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 } },
  '1': digit(1, 157),
  '2': digit(2, 158),
  '3': digit(3, 160),
  '4': digit(4, 164),
  '5': digit(5, 165),
  '6': digit(6, 159),
  '7': digit(7, 161),
  '8': digit(8, 162),
  '9': digit(9, 163),
  F1: fkey(1, [288], 0x3b),
  F2: fkey(2, [289], 0x3c),
  F3: fkey(3, [170], 0x3d),
  F5: fkey(5, [166], 0x3f),
  F6: fkey(6, [167], 0x40),
  F7: fkey(7, [168], 0x41),
  F8: fkey(8, [169], 0x42),
  F9: fkey(9, [56], 0x43),
  F10: fkey(10, [57], 0x44),
  F11: fkey(11, [], 0x57),
  // Mouse buttons have a game control but no key scancode: engine path only.
  MOUSE1: { controls: [24] },
  MOUSE2: { controls: [25] },
});

export const KEY_NAMES = Object.keys(KEY_TABLE) as [string, ...string[]];

/** Keys the NUI path can press: page navigation and typing keys. */
export const NUI_KEYS: ReadonlySet<string> = new Set(
  Object.entries(KEY_TABLE)
    .filter(([name, def]) => def.cdp !== undefined && name !== 'LSHIFT' && name !== 'LCTRL' && !/^F\d+$/.test(name))
    .map(([name]) => name),
);

export interface ModifierDef {
  control: number;
  scan: number;
  cdp: CdpKey;
}

export const MODIFIERS: Readonly<Record<'SHIFT' | 'CTRL', ModifierDef>> = Object.freeze({
  SHIFT: { control: 21, scan: 0x2a, cdp: { key: 'Shift', code: 'ShiftLeft', keyCode: 16 } },
  CTRL: { control: 36, scan: 0x1d, cdp: { key: 'Control', code: 'ControlLeft', keyCode: 17 } },
});

export type ModifierName = keyof typeof MODIFIERS;

/** Names that must never be pressable: reported by name so the refusal is clear. */
const SYSTEM_NAMES = /^(L?R?ALT|L?R?MENU|[LR]?WIN|WINDOWS|SUPER|META|CMD|APPS|F4|F12|DELETE|DEL|PRINTSCREEN|PRTSC|SYSRQ)$/i;

/**
 * Throws KEY_REFUSED for a key name outside the allowlist and for system shortcuts (CTRL+ESC, CTRL+SHIFT+ESC).
 * Alt, Windows keys, F4, F12, DELETE and PRINTSCREEN are not in any table, so they fail the allowlist as well.
 */
export function refuseShortcut(keys: readonly string[], modifiers: readonly string[] = []): void {
  const names = keys.map((k) => k.toUpperCase());
  for (const raw of keys) {
    const k = raw.toUpperCase();
    if (SYSTEM_NAMES.test(k)) {
      throw new FivemMcpError('KEY_REFUSED', `key "${raw.slice(0, 20)}" is a system key (Alt, Windows, F4, F12, Delete, PrintScreen): it is never sent`);
    }
    if (!Object.hasOwn(KEY_TABLE, k)) {
      throw new FivemMcpError('KEY_REFUSED', `key "${raw.slice(0, 20)}" is not in the allowed key list (${KEY_NAMES.join(' ')})`);
    }
  }
  const mods = modifiers.map((m) => m.toUpperCase());
  for (const m of mods) {
    if (SYSTEM_NAMES.test(m) || !Object.hasOwn(MODIFIERS, m)) {
      throw new FivemMcpError('KEY_REFUSED', `modifier "${m.slice(0, 20)}" is not allowed: use SHIFT or CTRL`);
    }
  }
  const ctrl = mods.includes('CTRL') || names.includes('LCTRL');
  if (ctrl && names.includes('ESC')) {
    throw new FivemMcpError('KEY_REFUSED', 'CTRL+ESC and CTRL+SHIFT+ESC open the Windows Start menu and Task Manager: refused');
  }
}

/** Looks a name up after refuseShortcut passed. */
export function keyDef(name: string): KeyDef {
  const def = KEY_TABLE[name.toUpperCase()];
  if (!def) throw new FivemMcpError('KEY_REFUSED', `key "${name.slice(0, 20)}" is not in the allowed key list`);
  return def;
}
