// Canary proof cache: a proof of the bridge channel that one MCP process made is reused by the next process.
//
// Every MCP process asks the bridge for its own canary, and the bridge prints at most 30 per hour, so a setup with many
// processes fell back to the full log window. The proof is kept in the local state directory (never in the repository),
// keyed by the bridge boot id and the fxserver.log path. It holds no token and no nonce: only ids and numbers.
// A new process may reuse it when the boot id is equal, the event counter did not go back, the log path is equal, it is
// younger than 30 minutes and no gap or overflow was recorded. A gap replaces the proof with a gap record (a tombstone)
// for that boot id, so a process that confirms an older canary later cannot write the proof back.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { AppContext } from './context.js';
import type { BridgePingResponse } from './types.js';

export const PROOF_FILE = 'canary-proof.json';
/** A cached proof is trusted for this long after the canary that made it was confirmed. */
export const PROOF_LIFETIME_MS = 30 * 60_000;

export interface ProofRecord {
  schema: 1;
  bootId: string;
  /** fxserver.log path as configured. */
  logPath: string;
  /** The bridge event counter when the proof was confirmed. */
  eventSeq: number;
  /** When the canary was confirmed (ms since epoch). */
  provenAt: number;
  /** A gap was recorded for this bridge boot: no proof may be reused or saved for it until the record expires. */
  gap: boolean;
}

export function proofPath(ctx: Pick<AppContext, 'config'>): string {
  return join(ctx.config.devconStateDir, PROOF_FILE);
}

const norm = (p: string): string => resolve(p).replace(/\\/g, '/').toLowerCase();

function readRecord(ctx: Pick<AppContext, 'config'>): Partial<ProofRecord> | undefined {
  try {
    const rec = JSON.parse(readFileSync(proofPath(ctx), 'utf8')) as Partial<ProofRecord>;
    return typeof rec === 'object' && rec !== null ? rec : undefined;
  } catch {
    return undefined;
  }
}

/**
 * True when a gap record for this bridge boot and log file is on disk and not expired: another process saw the bridge
 * channel miss lines. No proof of this boot may be used or saved then.
 */
export function gapRecorded(ctx: Pick<AppContext, 'config'>, bootId: string | undefined, now = Date.now()): boolean {
  if (bootId === undefined) return false;
  const r = readRecord(ctx);
  return (
    r?.gap === true &&
    r.bootId === bootId &&
    typeof r.logPath === 'string' &&
    norm(r.logPath) === norm(ctx.config.fxserverLogPath) &&
    typeof r.provenAt === 'number' &&
    now - r.provenAt <= PROOF_LIFETIME_MS
  );
}

function writeRecord(ctx: Pick<AppContext, 'config'>, record: ProofRecord): void {
  try {
    const p = proofPath(ctx);
    mkdirSync(join(p, '..'), { recursive: true });
    const tmp = `${p}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(record));
    renameSync(tmp, p);
  } catch {
    // no cache
  }
}

/**
 * Writes the proof. Best effort: a state directory that cannot be written only means no reuse. A gap record of the same
 * bridge boot is never overwritten: returns false then, and the caller must not trust its own proof either.
 */
export function saveProof(ctx: Pick<AppContext, 'config'>, rec: { bootId: string | undefined; eventSeq: number | undefined }, now = Date.now()): boolean {
  if (gapRecorded(ctx, rec.bootId, now)) return false;
  if (rec.bootId === undefined || rec.eventSeq === undefined) return true;
  writeRecord(ctx, { schema: 1, bootId: rec.bootId, logPath: ctx.config.fxserverLogPath, eventSeq: rec.eventSeq, provenAt: now, gap: false });
  return true;
}

/**
 * Records a gap: with a known boot id the proof file becomes a gap record for that boot (kept up to 30 minutes), else
 * the file is deleted.
 */
export function recordGap(ctx: Pick<AppContext, 'config'>, bootId: string | undefined, now = Date.now()): void {
  if (bootId === undefined) {
    dropProof(ctx);
    return;
  }
  writeRecord(ctx, { schema: 1, bootId, logPath: ctx.config.fxserverLogPath, eventSeq: 0, provenAt: now, gap: true });
}

/** Deletes the cached proof. Called for a gap, an overflow, a changed boot id and an expired or unusable file. */
export function dropProof(ctx: Pick<AppContext, 'config'>): void {
  try {
    rmSync(proofPath(ctx), { force: true });
  } catch {
    // nothing to do
  }
}

export interface ProofLookup {
  record?: ProofRecord;
  /** Why a file was ignored (and deleted when it could never be valid again). */
  ignored?: string;
}

/**
 * The cached proof when it may be reused with this ping, else why not. A file that is corrupt, expired, of another bridge
 * boot or recorded with a gap is deleted. A file for another log path or a counter that is ahead of the bridge is left
 * alone (another setup may use it) and only ignored.
 */
export function loadProof(ctx: Pick<AppContext, 'config'>, ping: Pick<BridgePingResponse, 'bootId' | 'eventSeq'> | undefined, now = Date.now()): ProofLookup {
  let raw: string;
  try {
    raw = readFileSync(proofPath(ctx), 'utf8');
  } catch {
    return {};
  }
  let rec: Partial<ProofRecord>;
  try {
    rec = JSON.parse(raw) as Partial<ProofRecord>;
  } catch {
    dropProof(ctx);
    return { ignored: 'the cached proof file was not readable' };
  }
  if (typeof rec !== 'object' || rec === null || rec.schema !== 1 || typeof rec.bootId !== 'string' || typeof rec.logPath !== 'string' || typeof rec.eventSeq !== 'number' || typeof rec.provenAt !== 'number' || typeof rec.gap !== 'boolean') {
    dropProof(ctx);
    return { ignored: 'the cached proof file has an unknown format' };
  }
  const r = rec as ProofRecord;
  if (r.gap) {
    // The gap record stays while it can still matter (same boot, not expired), so a late writer cannot replace it.
    const live = now - r.provenAt <= PROOF_LIFETIME_MS && r.provenAt <= now + 60_000 && (ping?.bootId === undefined || ping.bootId === r.bootId);
    if (!live) dropProof(ctx);
    return { ignored: 'a gap was recorded for this bridge boot, so no cached proof is used' };
  }
  if (now - r.provenAt > PROOF_LIFETIME_MS || r.provenAt > now + 60_000) {
    dropProof(ctx);
    return { ignored: 'the cached proof is older than 30 minutes' };
  }
  if (ping?.bootId === undefined || ping.eventSeq === undefined) return { ignored: 'the bridge reports no boot id or event counter, so a cached proof cannot be checked' };
  if (r.bootId !== ping.bootId) {
    dropProof(ctx);
    return { ignored: 'the bridge restarted since the cached proof (its boot id changed)' };
  }
  if (norm(r.logPath) !== norm(ctx.config.fxserverLogPath)) return { ignored: 'the cached proof is for another fxserver.log' };
  if (ping.eventSeq < r.eventSeq) {
    dropProof(ctx);
    return { ignored: 'the bridge event counter went back since the cached proof' };
  }
  return { record: r };
}
