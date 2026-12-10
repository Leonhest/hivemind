/** The plan: goal, task, contract, decision, question. The notebook: note (status, observations, findings). */
export type Kind = 'goal' | 'task' | 'contract' | 'decision' | 'question' | 'note';
export const KINDS: Kind[] = ['goal', 'task', 'contract', 'decision', 'question', 'note'];

/** One line in a member's ops.jsonl. Append-only. */
export interface Op {
  id: string;
  member: string;
  /** Agent session that wrote it, when known. */
  agent?: string;
  lamport: number;
  ts: number;
  type: 'upsert' | 'close';
  kind: Kind;
  key: string;
  data: Record<string, unknown>;
  source: 'explicit' | 'inferred';
  evidence?: string;
}

/** An op as seen by this clone, with a local, monotonic sequence number. */
export interface StoredOp extends Op {
  seq: number;
}

export interface Entry {
  kind: Kind;
  key: string;
  data: Record<string, unknown>;
  status: 'open' | 'closed';
  createdBy: string;
  updatedBy: string;
  updatedAt: number;
  revisions: number;
}

export interface State {
  /** Highest seq assigned so far. */
  seq: number;
  ops: StoredOp[];
  /** refname -> commit sha, used to skip rebuilds when nothing changed. */
  refs: Record<string, string>;
  /** Log file blobs already read (per-write files never change, so each is read once). */
  blobs?: string[];
  /** Highest lamport ever seen, kept when compaction drops ops, so new writes still order after everything. */
  lamport?: number;
  /** Ids of ops compaction dropped: never re-added when a teammate's log is re-read. */
  dropped?: string[];
  /** When this cache was last compacted. */
  compactedAt?: number;
}
