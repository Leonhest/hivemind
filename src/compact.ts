import fs from 'node:fs';
import path from 'node:path';
import { NOTE_TTL_MS } from './core/format.js';
import { compareOps, entryId } from './core/plan.js';
import type { State, StoredOp } from './core/types.js';
import type { Repo } from './git.js';
import { log } from './log.js';
import { readState, withLock, writeState } from './store.js';

/**
 * Compaction of the local plan cache (.git/hivemind/state.json), which otherwise keeps every op
 * ever written by anyone. Only this clone's cache changes: members' logs in git (their refs) are
 * never touched, so sync, pushes and teammates are unaffected, and deleting state.json still
 * rebuilds everything from git.
 *
 * For entries finished more than `days` ago:
 * - closed entries keep only their final close op (a tombstone, without evidence). An older op
 *   that reaches this clone late still sorts before the tombstone, so the entry stays closed; a
 *   newer op reopens it, exactly as before.
 * - done tasks collapse to one op carrying their final data, with the last op's id, member,
 *   lamport and seq, so ordering against any later op is unchanged.
 * - notes past their 7-day expiry are dropped (an expired note is hidden everywhere already).
 * - every op older than `days` loses its evidence quote, which nothing reads after the write.
 * Dropped op ids are remembered, so re-reading a teammate's rewritten log doesn't bring them back,
 * and the highest lamport is kept, so new writes still order after everything seen.
 */

const DAY = 24 * 60 * 60_000;
export const COMPACT_DAYS = Number(process.env.HIVEMIND_COMPACT_DAYS) || 14;

export interface CompactResult {
  state: State;
  before: number;
  after: number;
  dropped: number;
}

export function compactState(state: State, now = Date.now(), days = COMPACT_DAYS): CompactResult {
  const cutoff = now - days * DAY;
  const byEntry = new Map<string, StoredOp[]>();
  for (const op of state.ops) {
    const id = entryId(op);
    const list = byEntry.get(id);
    if (list) list.push(op);
    else byEntry.set(id, [op]);
  }
  const keep: StoredOp[] = [];
  const dropped: string[] = [];
  for (const ops of byEntry.values()) {
    ops.sort(compareOps);
    const last = ops[ops.length - 1];
    const drop = (kept: StoredOp[]) => {
      const ids = new Set(kept.map((o) => o.id));
      for (const o of ops) if (!ids.has(o.id)) dropped.push(o.id);
      keep.push(...kept);
    };
    if (last.ts > cutoff) {
      keep.push(...ops);
      continue;
    }
    // A close with no upsert before it never created an entry; keep such ops as they are.
    const opened = ops.some((o) => o.type === 'upsert');
    if (last.type === 'close' && opened) {
      const { evidence: _e, ...tomb } = last;
      const data = typeof last.data.superseded_by === 'string' ? { superseded_by: last.data.superseded_by } : {};
      drop([{ ...tomb, data }]);
    } else if (last.type === 'upsert' && last.kind === 'note' && now - last.ts > NOTE_TTL_MS + days * DAY) {
      drop([]);
    } else if (last.type === 'upsert' && last.kind === 'task' && ops.length > 1 && !ops.some((o) => o.type === 'close')) {
      let data: Record<string, unknown> = {};
      for (const o of ops) data = { ...data, ...o.data };
      if (data.status !== 'done') {
        keep.push(...ops);
        continue;
      }
      const { evidence: _e, ...snap } = last;
      drop([{ ...snap, data }]);
    } else {
      keep.push(...ops);
    }
  }
  const slim = keep.map((o) => {
    if (o.ts > cutoff || o.evidence === undefined) return o;
    const { evidence: _e, ...rest } = o;
    return rest;
  });
  slim.sort((a, b) => a.seq - b.seq);
  const lamport = state.ops.reduce((m, o) => Math.max(m, o.lamport), state.lamport ?? 0);
  const next: State = { ...state, ops: slim, lamport, dropped: [...(state.dropped ?? []), ...dropped], compactedAt: now };
  return { state: next, before: state.ops.length, after: slim.length, dropped: dropped.length };
}

const statePath = (repo: Repo) => path.join(repo.stateDir, 'state.json');
const size = (repo: Repo) => {
  try {
    return fs.statSync(statePath(repo)).size;
  } catch {
    return 0;
  }
};

/** Compact this clone's cache under the store lock. Returns sizes before and after, in bytes. */
export function compactRepo(repo: Repo, opts: { days?: number; dryRun?: boolean; now?: number } = {}): CompactResult & { bytesBefore: number; bytesAfter: number } {
  return withLock(repo, () => {
    const bytesBefore = size(repo);
    const result = compactState(readState(repo), opts.now ?? Date.now(), opts.days ?? COMPACT_DAYS);
    if (opts.dryRun) return { ...result, bytesBefore, bytesAfter: JSON.stringify(result.state).length };
    writeState(repo, result.state);
    return { ...result, bytesBefore, bytesAfter: size(repo) };
  });
}

/** Daemon: at most once a day, and only when the cache has grown enough to be worth it. */
export function maybeCompact(repo: Repo): void {
  try {
    const state = readState(repo);
    if (Date.now() - (state.compactedAt ?? 0) < DAY) return;
    if (state.ops.length < 2_000 && size(repo) < 1_000_000) return;
    const r = compactRepo(repo);
    log(repo, `compacted plan cache: ${r.before} → ${r.after} ops, ${Math.round(r.bytesBefore / 1024)} → ${Math.round(r.bytesAfter / 1024)} KB`);
  } catch (err) {
    log(repo, `compaction failed: ${(err as Error).message}`);
  }
}
