import { describe, expect, it } from 'vitest';
import { KEY_NAMES, KEY_TABLE, MODIFIERS, NUI_KEYS, keyDef, refuseShortcut } from '../src/keys.js';
import { OS_ALLOWED, OS_REFUSED_SCANS, osScriptSource } from '../src/osInputScript.js';

describe('KEY_TABLE', () => {
  it('has the documented names', () => {
    const want = ['E', 'F', 'G', 'H', 'X', 'Z', 'B', 'ENTER', 'BACKSPACE', 'ESC', 'TAB', 'SPACE', 'LSHIFT', 'LCTRL', 'UP', 'DOWN', 'LEFT', 'RIGHT', 'F1', 'F2', 'F3', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'MOUSE1', 'MOUSE2', ...'123456789'.split('')];
    expect([...KEY_NAMES].sort()).toEqual(want.sort());
  });

  it('E sets the three controls a real press sets', () => {
    expect(KEY_TABLE['E']!.controls).toEqual(expect.arrayContaining([38, 46, 51]));
    expect(KEY_TABLE['E']!.controls).toHaveLength(3);
  });

  it('keeps every entry in shape: at most 4 distinct controls, 0..360', () => {
    for (const [name, d] of Object.entries(KEY_TABLE)) {
      expect(d.controls.length, name).toBeLessThanOrEqual(4);
      expect(new Set(d.controls).size, name).toBe(d.controls.length);
      for (const c of d.controls) expect(c >= 0 && c <= 360, `${name} ${c}`).toBe(true);
      if (d.scan !== undefined) expect(d.scan > 0 && d.scan < 0x80, name).toBe(true);
      if (d.cdp) expect(d.cdp.keyCode, name).toBeGreaterThan(0);
    }
  });

  it('arrows are extended keys, letters are not', () => {
    for (const k of ['UP', 'DOWN', 'LEFT', 'RIGHT']) expect(KEY_TABLE[k]!.extended, k).toBe(true);
    expect(KEY_TABLE['E']!.extended).toBeFalsy();
    expect(KEY_TABLE['E']!.scan).toBe(0x12);
    expect(KEY_TABLE['ENTER']!.scan).toBe(0x1c);
    expect(KEY_TABLE['ESC']!.scan).toBe(0x01);
  });

  it('never holds Alt, Windows, Apps, F4, F12, Delete or PrintScreen', () => {
    for (const bad of ['ALT', 'LALT', 'RALT', 'LMENU', 'RMENU', 'MENU', 'LWIN', 'RWIN', 'WIN', 'APPS', 'F4', 'F12', 'DELETE', 'DEL', 'PRINTSCREEN', 'PRTSC']) {
      expect(Object.hasOwn(KEY_TABLE, bad), bad).toBe(false);
    }
    const scans = Object.values(KEY_TABLE).map((d) => d.scan);
    for (const s of [0x38, 0x5b, 0x5c, 0x5d, 0x3e, 0x58, 0x53, 0x37]) expect(scans, `scan ${s}`).not.toContain(s);
    for (const s of OS_REFUSED_SCANS) expect(OS_ALLOWED.map((k) => k.scan)).not.toContain(s);
  });

  it('NUI keys are the page keys and exclude modifiers and function keys', () => {
    for (const k of ['ESC', 'ENTER', 'TAB', 'BACKSPACE', 'SPACE', 'UP', 'E', '5']) expect(NUI_KEYS.has(k), k).toBe(true);
    for (const k of ['LSHIFT', 'LCTRL', 'F5', 'MOUSE1']) expect(NUI_KEYS.has(k), k).toBe(false);
  });

  it('modifiers map to shift and ctrl', () => {
    expect(MODIFIERS.SHIFT).toMatchObject({ control: 21, scan: 0x2a });
    expect(MODIFIERS.CTRL).toMatchObject({ control: 36, scan: 0x1d });
  });
});

describe('refuseShortcut', () => {
  const refused = (keys: string[], mods: string[] = []) => () => refuseShortcut(keys, mods);

  it('lets allowed keys and modifiers through', () => {
    expect(refused(['E'])).not.toThrow();
    expect(refused(['e'], ['SHIFT'])).not.toThrow();
    expect(refused(['ESC'], ['SHIFT'])).not.toThrow();
    expect(refused(['F11'])).not.toThrow();
  });

  it('refuses system keys by name', () => {
    for (const k of ['ALT', 'lmenu', 'RMENU', 'LWIN', 'RWIN', 'APPS', 'F4', 'F12', 'DELETE', 'PRINTSCREEN']) {
      expect(refused([k]), k).toThrow(expect.objectContaining({ code: 'KEY_REFUSED' }));
    }
  });

  it('refuses names that are not in the table', () => {
    expect(refused(['Q'])).toThrow(expect.objectContaining({ code: 'KEY_REFUSED' }));
    expect(refused(['E; calc'])).toThrow(expect.objectContaining({ code: 'KEY_REFUSED' }));
    expect(refused(['E'], ['ALT'])).toThrow(expect.objectContaining({ code: 'KEY_REFUSED' }));
    expect(refused(['E'], ['WIN'])).toThrow(expect.objectContaining({ code: 'KEY_REFUSED' }));
  });

  it('refuses CTRL+ESC and CTRL+SHIFT+ESC', () => {
    expect(refused(['ESC'], ['CTRL'])).toThrow(/Task Manager/);
    expect(refused(['ESC'], ['CTRL', 'SHIFT'])).toThrow(/Task Manager/);
    expect(refused(['ESC'], ['shift', 'ctrl'])).toThrow(/Task Manager/);
  });

  it('keyDef is case-insensitive and refuses unknown names', () => {
    expect(keyDef('e').controls).toContain(38);
    expect(() => keyDef('LALT')).toThrow(/not in the allowed/);
  });
});

describe('the embedded helper script', () => {
  it('has its own refusal list and never mentions an Alt key press', () => {
    const src = osScriptSource();
    expect(src).toContain('$refusedScans = @(56,91,92,93,62,88)');
    expect(src).toContain("'ctrl+esc'");
    expect(src).not.toMatch(/VK_MENU|0x12\b.*keybd_event|\{ALT\}|%\{/);
    expect(src).toMatch(/GetForegroundWindow/);
  });

  it('sends through one guarded call and releases in finally', () => {
    const src = osScriptSource();
    expect(src).toMatch(/if \(check && !Fg\(h, pid\)\) return -1;/);
    expect(src).toMatch(/finally \{\s*for \(\$i = \$pressed\.Count - 1/);
    expect(src).toContain('^FiveM_(b\\d+_)?GTAProcess$');
  });
});
