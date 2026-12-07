// Lua syntax check for FiveM (CfxLua) sources, built on luaparse (Lua 5.3 grammar).
import { readFile, stat } from 'node:fs/promises';
import luaparse from 'luaparse';
import type { LuaCheckResult, LuaDiagnostic } from './types.js';

const MAX_FILE_BYTES = 1024 * 1024;
/** Longer lines skip the per-line rewrites (minified code; keeps worst-case regex time bounded). */
const MAX_REWRITE_LINE = 4000;

const COMPOUND_RE = /([\w.:[\]'"]{1,200})\s*(\/\/|<<|>>|\.\.|[-+*/%^&|])=(?!=)\s*/g;
const RESIDUAL_RE = /(\/\/|<<|>>|\.\.|[-+*/%^&|])=(?!=)|`|\?\.|\?\[|<(?:const|close)>/;
const LOCAL_IN_RE = /\blocal\s+([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s+in\s+([A-Za-z_][\w.]*)/g;

/** Replaces every non-newline character of `s` with a space. */
function blank(s: string): string {
  return s.replace(/[^\r\n]/g, ' ');
}

/**
 * Rewrites CfxLua extensions into plain Lua 5.3 so luaparse accepts them.
 * Line count is preserved; column positions are kept where the rewrite is same-length.
 * Lines whose text changed are reported in touchedLines (1-based).
 */
export function preprocessCfxLua(source: string): { code: string; touchedLines: Set<number> } {
  let code = source
    // /* block comments */ -> spaces (newlines kept)
    .replace(/\/\*[\s\S]*?\*\//g, (m) => blank(m))
    // `hash` -> 0 followed by spaces
    .replace(/`[^`\r\n]*`/g, (m) => '0'.padEnd(m.length));

  code = code
    // local x <const> / <close> attributes -> spaces
    .replace(/<(?:const|close)>/g, (m) => ' '.repeat(m.length))
    // a?.b and a?[k] -> a .b and a [k]
    .replace(/\?(?=[.[])/g, ' ')
    // lhs OP= rhs -> lhs = lhs OP rhs (per match; same line only)
    .split(/\r?\n/)
    .map((line) =>
      line.length > MAX_REWRITE_LINE
        ? line
        : line
        .replace(COMPOUND_RE, (_m, lhs: string, op: string) => `${lhs} = ${lhs} ${op} `)
        .replace(LOCAL_IN_RE, (_m, names: string, table: string) => {
          const list = names.split(/\s*,\s*/);
          return `local ${list.join(', ')} = ${list.map((n) => `${table}.${n}`).join(', ')}`;
        }),
    )
    .join('\n');

  // Line breaks are normalized to LF; line numbers are unchanged.
  const srcLines = source.split(/\r?\n/);
  const outLines = code.split('\n');
  const touchedLines = new Set<number>();
  outLines.forEach((line, i) => {
    if (line !== srcLines[i]) touchedLines.add(i + 1);
  });
  return { code: outLines.join('\n'), touchedLines };
}

/** Lines that still carry a CfxLua construct after preprocessing (1-based). */
function unneutralizedLines(code: string): Set<number> {
  const out = new Set<number>();
  code.split('\n').forEach((line, i) => {
    if (RESIDUAL_RE.test(line)) out.add(i + 1);
  });
  return out;
}

interface SyntaxLike {
  message: string;
  line: number;
  column: number;
}

function isSyntaxLike(e: unknown): e is SyntaxLike {
  return typeof e === 'object' && e !== null && typeof (e as SyntaxLike).line === 'number' && typeof (e as SyntaxLike).column === 'number';
}

/** Checks Lua source text. `file` is only used for the diagnostics. */
export function checkLuaSource(source: string, file: string): LuaCheckResult {
  const { code, touchedLines } = preprocessCfxLua(source);
  const unsupported = unneutralizedLines(code);
  const diagnostics: LuaDiagnostic[] = [];
  try {
    luaparse.parse(code, { luaVersion: '5.3', locations: true, comments: false });
  } catch (err) {
    if (isSyntaxLike(err)) {
      const line = err.line;
      // A syntax error on a line we rewrote (or one still holding an unsupported CfxLua
      // construct) may be a false positive of the rewrite: downgrade it to a warning.
      const uncertain = touchedLines.has(line) || unsupported.has(line);
      diagnostics.push({
        file,
        line,
        column: err.column + 1,
        severity: uncertain ? 'warning' : 'error',
        code: uncertain ? 'cfxlua-unsupported' : 'syntax',
        message: err.message.replace(/^\[\d+:\d+\]\s*/, ''),
      });
    } else {
      diagnostics.push({
        file,
        line: 1,
        column: 1,
        severity: 'error',
        code: 'syntax',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { file, ok: !diagnostics.some((d) => d.severity === 'error'), diagnostics };
}

/** Reads and checks one Lua file. A read failure yields a single 'read-error' diagnostic. */
export async function checkLuaFile(path: string): Promise<LuaCheckResult> {
  let source: string;
  try {
    const st = await stat(path);
    if (st.size > MAX_FILE_BYTES) {
      return {
        file: path,
        ok: true,
        diagnostics: [{ file: path, line: 1, column: 1, severity: 'warning', code: 'skipped', message: `file is larger than ${MAX_FILE_BYTES} bytes: not checked` }],
      };
    }
    source = await readFile(path, 'utf8');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      file: path,
      ok: false,
      diagnostics: [{ file: path, line: 1, column: 1, severity: 'error', code: 'read-error', message }],
    };
  }
  return checkLuaSource(source, path);
}

export async function checkLuaFiles(paths: string[]): Promise<LuaCheckResult[]> {
  return Promise.all(paths.map((p) => checkLuaFile(p)));
}
