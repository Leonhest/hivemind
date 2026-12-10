import fs from 'node:fs';
import path from 'node:path';
import { describeEntry } from './core/format.js';
import { entryId, reduce } from './core/plan.js';
import type { Entry, Kind, Op } from './core/types.js';
import { askAnyModel, pickBackend } from './extract.js';
import { tryGit, type Repo } from './git.js';
import { buildGuidanceIndex, guidanceFor, type GuidanceMatch } from './guidance.js';
import { log } from './log.js';
import { reachContext, teamReach, type Reach } from './reach.js';
import { splitStatus, statusNoteKey } from './status.js';
import { readState, writeOps, type NewOp } from './store.js';

/**
 * Keeps the plan small enough that agents read it. A model pass over the open plan proposes
 * closing what is superseded, duplicated, no longer true, only one person's own business, or
 * already said by the repo's own guidance (AGENTS.md, skills, READMEs); marking tasks done that
 * commits show finished; moving state-like decisions and contract status to the notebook. When
 * contracts or decisions are still over budget, a second pass merges and closes the most stale
 * until they fit. It never invents content: it closes, completes, merges or moves, with the
 * reason recorded on each change.
 */

export type TidyAction =
  | 'close_obsolete'
  | 'close_duplicate'
  | 'close_solo'
  | 'close_guidance'
  | 'over_budget'
  | 'mark_done'
  | 'to_note'
  | 'merge'
  | 'strip_status';

export interface Proposal {
  ref: string;
  action: TidyAction;
  reason: string;
  superseded_by?: string | null;
  evidence?: string | null;
  merged_text?: string | null;
  /** strip_status: what was taken out of the spec, for the notebook. */
  status_text?: string | null;
}

/** Open contracts and decisions a repo's plan aims to stay under, each. */
export const DEFAULT_BUDGET = 15;
export const planBudget = () => Math.max(1, Number(process.env.HIVEMIND_PLAN_BUDGET) || DEFAULT_BUDGET);

const SYSTEM = `You keep a coding team's shared plan small and current. Agents read the plan at the start of every session, so every entry that nobody else will act on costs everyone attention. Contracts and decisions are only for what crosses between people: interfaces other members build against, and rules other members must follow. You get the open plan entries (kind:key, author, age, text, and for contracts and decisions who else they reach and any repo guidance that may already say the same) and the repo's recent commits. Propose changes:
- mark_done: an open task (todo/doing/blocked) that the commits or later entries show is finished. evidence: the commit hash and subject, or the entry that shows it.
- close_duplicate: an entry that says the same thing as another open entry. superseded_by: the one to keep (usually the newer or more complete one).
- close_obsolete: an entry that a later entry or commit replaced or made untrue (an old image/deployment after a newer rollout, a plan that was abandoned, a contract for something that was removed). superseded_by: the replacing entry if there is one.
- close_obsolete also for contracts that are not real cross-team interfaces: a component's props, an internal function signature, i18n strings, CSS details, test setup. Real contracts are APIs, schemas, env vars, CLI flags, message formats and types shared between separately built parts.
- close_solo: a contract or decision that only concerns its author's own work: flags of their own research or experiment scripts, their experiment protocol or acceptance bar, how they evaluate their own results, their working preferences, rules for their own agent. "reach: none" means no other member works in its areas or has mentioned it; that is strong evidence, but never close_solo an interface between separately built or deployed parts (a route a device and a kiosk share), nor a rule that protects something other people use (production devices, a shared machine or network link, shared datasets, label sets or held-out splits, the release process).
- close_guidance: a decision (or contract) that the repo's own guidance already says; candidate excerpts are listed under the entry as "guidance". evidence: that file path, exactly as listed. Only when the file says the same thing, not merely the same topic.
- strip_status: a contract whose spec mixes the interface with where the work stands (PR numbers, commit hashes, merged, pending rollout, not deployed, live in v1.2). merged_text: the spec with only the shape (names, fields, types, defaults, meaning), nothing invented. status_text: what you removed. Not needed when you merge the contract anyway: then leave status out of merged_text.
- merge: several entries of the same kind that are about the same thing (e.g. five decisions about one feature). Propose one merge per entry to remove, with superseded_by = the entry to keep, and merged_text = the kept entry's new text combining what still holds from all of them (concise, nothing invented, no status). Use the same merged_text on every proposal for that kept entry.
- close_obsolete also for questions that are really an agent waiting for its own user's go-ahead, or that later work answered.
- to_note: a decision that is really a fact about state or a finding (what is running or deployed where, measurements, results, what was built) rather than a choice the team must keep following. It moves to the team notebook.
Be conservative with everything except contracts and decisions that fail the tests above: when unsure, leave the entry alone. Never propose anything for an entry younger than a day unless it is a duplicate or clearly finished. reason: one short sentence a teammate would accept.`;

const BUDGET_SYSTEM = `A coding team's shared plan has more open entries of one kind than its budget. Agents read every one at every session start, so the plan must shrink to the budget. Propose merges and closures until the count is at or under the budget, starting with the most stale (longest since last change) and least shared ("reach: none") entries.
- merge: entries about the same subject. One proposal per entry to remove, superseded_by = the entry to keep, merged_text = the kept entry's new text combining what still holds (concise, nothing invented, no PR numbers, commits or rollout status). Same merged_text on every proposal for one kept entry.
- close_obsolete: no longer true or no longer followed, or superseded by a later entry.
- close_solo: only its author's own work (their experiment protocol, research tools, preferences).
Keep, unless merging them: interfaces between separately built or deployed parts that others use, and rules that protect things other people use (production devices, shared machines and network links, shared datasets, label sets and held-out splits, the release process). reason: one short sentence a teammate would accept.`;

const PROPOSALS_SCHEMA = (actions: TidyAction[]) => ({
  type: 'object',
  additionalProperties: false,
  required: ['proposals'],
  properties: {
    proposals: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['ref', 'action', 'reason', 'superseded_by', 'evidence', 'merged_text', 'status_text'],
        properties: {
          ref: { type: 'string' },
          action: { type: 'string', enum: actions },
          merged_text: { type: ['string', 'null'] },
          status_text: { type: ['string', 'null'] },
          reason: { type: 'string' },
          superseded_by: { type: ['string', 'null'] },
          evidence: { type: ['string', 'null'] },
        },
      },
    },
  },
});
const REVIEW_ACTIONS: TidyAction[] = ['close_obsolete', 'close_duplicate', 'close_solo', 'close_guidance', 'mark_done', 'to_note', 'merge', 'strip_status'];
const BUDGET_ACTIONS: TidyAction[] = ['merge', 'close_obsolete', 'close_solo'];

const DAY = 24 * 60 * 60_000;
const age = (e: Entry, now: number) => `${Math.max(0, Math.round((now - e.updatedAt) / DAY))}d`;

/** Open entries the tidy looks at: the plan, without notes and without tasks that are already done. */
function candidates(repo: Repo): Entry[] {
  return [...reduce(readState(repo).ops).values()].filter((e) => e.status === 'open' && e.kind !== 'note' && !(e.kind === 'task' && e.data.status === 'done'));
}

const BATCH = 60;
const STALE_QUESTION_MS = 7 * DAY;

/** Questions and unfinished tasks nobody has touched for a week: closed without asking a model. */
export function staleEntries(entries: Entry[], now: number): Proposal[] {
  return entries
    .filter((e) => (e.kind === 'question' || (e.kind === 'task' && e.data.status !== 'done')) && now - e.updatedAt > STALE_QUESTION_MS)
    .map((e) => ({
      ref: entryId(e),
      action: 'close_obsolete' as const,
      reason: e.kind === 'task' ? `abandoned: no update for ${Math.round((now - e.updatedAt) / DAY)} days` : `unanswered and untouched for ${Math.round((now - e.updatedAt) / DAY)} days`,
    }));
}
const isStale = (e: Entry, now: number) => staleEntries([e], now).length > 0;
const PARALLEL = 3;

/** Actions after which the entry is no longer open. */
const REMOVES = (a: TidyAction) => a !== 'mark_done' && a !== 'strip_status';
const TEAM_KINDS: Kind[] = ['contract', 'decision'];

/** Entries someone published on purpose (MCP tool, CLI, dashboard), not only inferred from a transcript. */
function explicitIds(ops: Op[]): Set<string> {
  return new Set(ops.filter((o) => o.type === 'upsert' && o.source === 'explicit' && o.agent !== 'tidy').map((o) => entryId(o)));
}

const reachLine = (r: Reach, author: string) => (r.passes ? `reach: ${r.reasons.slice(0, 3).join('; ')}` : `reach: none (no member but ${author} works in its areas or mentions it)`);

export interface TidyContext {
  now: number;
  open: Map<string, Entry>;
  reach: Map<string, Reach>;
  guidance: Map<string, GuidanceMatch[]>;
  explicit: Set<string>;
}

/** Validates proposals against the open plan: entries that exist, once, with an action that fits. */
export function acceptProposals(ctx: TidyContext, proposals: Proposal[], already: Proposal[] = []): Proposal[] {
  const all = [...already, ...proposals];
  // Entries another proposal keeps (merge or duplicate target) must stay open.
  const kept = new Set(all.filter((p) => p.superseded_by && (p.action === 'merge' || p.action === 'close_duplicate')).map((p) => p.superseded_by!));
  // A status strip never blocks a later closure or merge of the same entry.
  const seen = new Set(already.filter((p) => p.action !== 'strip_status').map((p) => p.ref));
  const removed = new Set(already.filter((p) => REMOVES(p.action)).map((p) => p.ref));
  return proposals.filter((p) => {
    if (p.superseded_by && (p.action === 'merge' || p.action === 'close_duplicate') && removed.has(p.superseded_by)) return false;
    if (kept.has(p.ref) && REMOVES(p.action)) return false;
    const e = ctx.open.get(p.ref);
    if (!e || seen.has(p.ref)) return false;
    seen.add(p.ref);
    switch (p.action) {
      case 'mark_done':
        return e.kind === 'task';
      case 'to_note':
        return e.kind === 'decision';
      case 'close_solo':
      case 'over_budget':
        return TEAM_KINDS.includes(e.kind);
      case 'close_guidance':
        // Only a file that was offered for this entry: no invented citations.
        return TEAM_KINDS.includes(e.kind) && !!p.evidence && (ctx.guidance.get(p.ref) ?? []).some((g) => g.file === p.evidence);
      case 'strip_status':
        return e.kind === 'contract' && !!p.merged_text && p.merged_text.trim().length > 0 && p.merged_text !== e.data.spec;
      case 'merge':
        // A merge needs a kept entry of the same kind that stays open.
        return !!p.superseded_by && p.superseded_by !== p.ref && ctx.open.get(p.superseded_by)?.kind === e.kind && !!p.merged_text;
      default:
        return true;
    }
  });
}

/** Open count of `kind` once `proposals` are applied. */
function projected(ctx: TidyContext, kind: Kind, proposals: Proposal[]): number {
  const gone = new Set(proposals.filter((p) => REMOVES(p.action)).map((p) => p.ref));
  return [...ctx.open.values()].filter((e) => e.kind === kind && !gone.has(entryId(e))).length;
}

/** How much the team needs an entry: shared beats solo, published-on-purpose beats inferred, recent beats old. */
function keepRank(ctx: TidyContext, e: Entry): number {
  const id = entryId(e);
  return (ctx.reach.get(id)?.passes ? 2 : 0) + (ctx.explicit.has(id) ? 1 : 0);
}

/**
 * Long lists make a model stop early, so the plan is reviewed in batches of one kind at a time
 * (sorted by key, so related entries sit together). Each batch also sees a one-line index of the
 * whole plan, so it can point at the entry that replaces one.
 */
export async function proposeTidy(repo: Repo, now = Date.now()): Promise<Proposal[]> {
  const entries = candidates(repo);
  if (entries.length < 5) return [];
  if (!pickBackend('claude')) throw new Error('hivemind tidy needs the claude or codex CLI');
  const ops = readState(repo).ops;
  const all = reduce(ops);
  const ctx: TidyContext = { now, open: new Map(entries.map((e) => [entryId(e), e])), reach: new Map(), guidance: new Map(), explicit: explicitIds(ops) };
  const team = entries.filter((e) => TEAM_KINDS.includes(e.kind));
  if (team.length) {
    const rc = reachContext(repo, ops, all, now);
    const index = buildGuidanceIndex(repo);
    for (const e of team) {
      ctx.reach.set(entryId(e), teamReach(rc, { kind: e.kind, key: e.key, data: e.data, author: e.createdBy }));
      const g = guidanceFor(index, describeEntry(e));
      if (g.length) ctx.guidance.set(entryId(e), g);
    }
  }
  const details = (e: Entry) => {
    const id = entryId(e);
    const lines: string[] = [];
    const r = ctx.reach.get(id);
    if (r) lines.push(`    ${reachLine(r, e.createdBy)}${ctx.explicit.has(id) ? '; published on purpose' : '; inferred from a transcript'}`);
    for (const g of ctx.guidance.get(id) ?? []) lines.push(`    guidance ${g.file}: ${g.excerpt.replace(/\s*\n\s*/g, ' ').slice(0, 400)}`);
    return lines.length ? `\n${lines.join('\n')}` : '';
  };
  const listingOf = (batch: Entry[]) =>
    batch
      .map((e) => `- ${e.kind}:${e.key} (by ${e.createdBy}, ${age(e, now)} since last change${e.kind === 'task' ? `, status ${e.data.status ?? 'todo'}` : ''}): ${describeEntry(e).slice(0, 700)}${details(e)}`)
      .join('\n');

  const commits = tryGit(repo.root, ['log', '--all', '--no-merges', '--since=14 days ago', '-n200', '--date=format:%m-%d', '--format=%h %ad %s'])?.slice(0, 12_000) ?? '';
  const index = entries.map((e) => `${e.kind}:${e.key}: ${describeEntry(e).slice(0, 90)}`).join('\n');
  const batches: Entry[][] = [];
  for (const kind of ['task', 'question', 'decision', 'contract', 'goal'] as Kind[]) {
    const ofKind = entries.filter((e) => e.kind === kind && !isStale(e, now)).sort((a, b) => a.key.localeCompare(b.key));
    for (let i = 0; i < ofKind.length; i += BATCH) batches.push(ofKind.slice(i, i + BATCH));
  }
  const review = async (batch: Entry[]): Promise<Proposal[]> => {
    const prompt = `Review EVERY entry in this batch (${batch.length} ${batch[0].kind}s) and propose changes only for these:\n${listingOf(batch)}\n\nThe whole plan, for reference (one line each):\n${index}\n\nRecent commits (newest first):\n${commits || '(none)'}`;
    const { result } = await askAnyModel('claude', SYSTEM, PROPOSALS_SCHEMA(REVIEW_ACTIONS), prompt, { model: process.env.HIVEMIND_TIDY_MODEL ?? 'sonnet', thinking: false });
    const inBatch = new Set(batch.map((e) => entryId(e)));
    return (Array.isArray(result.proposals) ? result.proposals : []).filter((p: Proposal) => inBatch.has(p.ref));
  };
  const results: Proposal[] = [];
  for (let i = 0; i < batches.length; i += PARALLEL) {
    for (const r of await Promise.all(batches.slice(i, i + PARALLEL).map(review))) results.push(...r);
  }
  let accepted = acceptProposals(ctx, [...staleEntries(entries, now), ...results]);

  // Still over budget: a model pass per kind merges and closes, most stale first ...
  const budget = planBudget();
  for (const kind of TEAM_KINDS) {
    const count = projected(ctx, kind, accepted);
    if (count <= budget) continue;
    const gone = new Set(accepted.filter((p) => REMOVES(p.action)).map((p) => p.ref));
    const left = entries.filter((e) => e.kind === kind && !gone.has(entryId(e))).sort((a, b) => a.updatedAt - b.updatedAt);
    const prompt = `The plan has ${count} open ${kind}s; the budget is ${budget}. Propose at least ${count - budget} removals (merges count). Oldest first:\n${listingOf(left)}`;
    try {
      const { result } = await askAnyModel('claude', BUDGET_SYSTEM, PROPOSALS_SCHEMA(BUDGET_ACTIONS), prompt, { model: process.env.HIVEMIND_TIDY_MODEL ?? 'sonnet', thinking: false });
      const ofKind = (Array.isArray(result.proposals) ? result.proposals : []).filter((p: Proposal) => ctx.open.get(p.ref)?.kind === kind);
      accepted = [...accepted, ...acceptProposals(ctx, ofKind.map((p: Proposal) => ({ ...p, reason: `over budget: ${p.reason}` })), accepted)];
    } catch (err) {
      log(repo, `tidy budget pass for ${kind}s failed: ${(err as Error).message}`);
    }
    accepted = [...accepted, ...acceptProposals(ctx, trimToBudget(ctx, kind, accepted, budget), accepted)];
  }

  // Strips only for contracts that stay as they are: not removed, not rewritten by a merge.
  const removed = new Set(accepted.filter((p) => REMOVES(p.action)).map((p) => p.ref));
  const rewritten = new Set(accepted.filter((p) => p.action === 'merge').map((p) => p.superseded_by!));
  accepted = accepted.filter((p) => p.action !== 'strip_status' || (!removed.has(p.ref) && !rewritten.has(p.ref)));
  // Status left in contract specs the model didn't touch: strip it without a model.
  const touched = new Set(accepted.map((p) => p.ref));
  const stripped: Proposal[] = [];
  for (const e of entries) {
    const id = entryId(e);
    if (e.kind !== 'contract' || touched.has(id) || removed.has(id) || rewritten.has(id)) continue;
    const { shape, status } = splitStatus(String(e.data.spec ?? ''));
    if (status) stripped.push({ ref: id, action: 'strip_status', reason: 'status belongs in the notebook, not in the contract', merged_text: shape, status_text: status });
  }
  return [...accepted, ...acceptProposals(ctx, stripped, accepted)];
}

/** ... and if that wasn't enough, the least needed and most stale close until the kind fits. */
export function trimToBudget(ctx: TidyContext, kind: Kind, proposals: Proposal[], budget: number): Proposal[] {
  const over = projected(ctx, kind, proposals) - budget;
  if (over <= 0) return [];
  const gone = new Set(proposals.filter((p) => REMOVES(p.action)).map((p) => p.ref));
  const kept = new Set(proposals.filter((p) => p.superseded_by && (p.action === 'merge' || p.action === 'close_duplicate')).map((p) => p.superseded_by!));
  return [...ctx.open.values()]
    .filter((e) => e.kind === kind && !gone.has(entryId(e)) && !kept.has(entryId(e)))
    .sort((a, b) => keepRank(ctx, a) - keepRank(ctx, b) || a.updatedAt - b.updatedAt)
    .slice(0, over)
    .map((e) => {
      const r = ctx.reach.get(entryId(e));
      const who = r && !r.passes ? `only ${e.createdBy}'s work` : 'shared';
      return { ref: entryId(e), action: 'over_budget' as const, reason: `over the budget of ${budget} open ${kind}s: ${who}, unchanged for ${age(e, ctx.now)}` };
    });
}

/** Test helper: a tidy context without a repo. */
export function tidyContext(entries: Entry[], now = Date.now(), reach: Map<string, Reach> = new Map(), explicit: Set<string> = new Set()): TidyContext {
  return { now, open: new Map(entries.map((e) => [entryId(e), e])), reach, guidance: new Map(), explicit };
}

const statusNote = (key: string, text: string, why: string, base: Pick<NewOp, 'source' | 'agent'>): NewOp => ({
  ...base,
  kind: 'note',
  key: statusNoteKey(key),
  data: { text: `${key}: ${text}`.slice(0, 600) },
  evidence: why,
});

export function proposalOps(repo: Repo, proposals: Proposal[], now = Date.now()): NewOp[] {
  const entries = reduce(readState(repo).ops);
  const ops: NewOp[] = [];
  const mergedTargets = new Set<string>();
  const base = { source: 'inferred' as const, agent: 'tidy' };
  for (const p of proposals) {
    const [kind, ...rest] = p.ref.split(':');
    const key = rest.join(':');
    const e = entries.get(p.ref);
    if (!e) continue;
    const why = `tidy: ${p.reason}${p.evidence ? ` (${p.evidence})` : ''}`.slice(0, 300);
    switch (p.action) {
      case 'mark_done':
        ops.push({ ...base, kind: 'task', key, data: { status: 'done', note: why }, evidence: why });
        break;
      case 'to_note': {
        const when = new Date(e.updatedAt).toISOString().slice(0, 16).replace('T', ' ');
        ops.push({ ...base, kind: 'note', key, data: { text: `(${when}Z) ${String(e.data.text ?? '')}` }, evidence: why });
        ops.push({ ...base, type: 'close', kind: kind as Kind, key, data: { superseded_by: `note:${key}` }, evidence: why });
        break;
      }
      case 'strip_status': {
        // Whatever status the model left in, the deterministic split still moves.
        const { shape, status } = splitStatus(p.merged_text!);
        ops.push({ ...base, kind: 'contract', key, data: { spec: shape }, evidence: why });
        const moved = [p.status_text, status].filter((t) => t && t.trim()).join(' ');
        if (moved) ops.push(statusNote(key, moved, why, base));
        break;
      }
      case 'merge': {
        const target = p.superseded_by!;
        const [tkind, ...trest] = target.split(':');
        const tkey = trest.join(':');
        const field = tkind === 'contract' ? 'spec' : tkind === 'task' ? 'note' : 'text';
        if (!mergedTargets.has(target)) {
          mergedTargets.add(target);
          let text = p.merged_text!;
          if (tkind === 'contract') {
            const { shape, status } = splitStatus(text);
            text = shape;
            if (status) ops.push(statusNote(tkey, status, why, base));
          }
          ops.push({ ...base, kind: tkind as Kind, key: tkey, data: { [field]: text }, evidence: why });
        }
        ops.push({ ...base, type: 'close', kind: kind as Kind, key, data: { superseded_by: target }, evidence: why });
        break;
      }
      case 'close_guidance':
        ops.push({ ...base, type: 'close', kind: kind as Kind, key, data: { superseded_by: `file:${p.evidence}` }, evidence: why });
        break;
      default:
        ops.push({ ...base, type: 'close', kind: kind as Kind, key, data: p.superseded_by ? { superseded_by: p.superseded_by } : {}, evidence: why });
    }
  }
  if (ops.length) {
    const count = (a: TidyAction | TidyAction[]) => proposals.filter((p) => [a].flat().includes(p.action)).length;
    const parts = [
      `${count('mark_done')} tasks marked done`,
      `${count(['close_obsolete', 'close_duplicate'])} entries closed as obsolete or duplicate`,
      `${count('merge')} merged into related entries`,
      `${count('close_solo')} closed as one person's own work`,
      `${count('close_guidance')} closed as already in the repo's guidance`,
      `${count('over_budget')} closed to stay within the budget`,
      `${count('strip_status')} contracts had status moved to the notebook`,
      `${count('to_note')} decisions moved to the notebook`,
    ];
    ops.push({
      ...base,
      kind: 'note',
      key: 'hivemind-tidy',
      data: { text: `Plan tidied by ${repo.memberId} on ${new Date(now).toISOString().slice(0, 10)}: ${parts.filter((p) => !p.startsWith('0 ')).join(', ')}. Each change records its reason.` },
    });
  }
  return ops;
}

const LABEL: Record<TidyAction, string> = {
  mark_done: 'done',
  close_duplicate: 'duplicate',
  close_obsolete: 'obsolete',
  close_solo: 'one person only',
  close_guidance: 'in repo guidance',
  over_budget: 'over budget',
  to_note: '→ notebook',
  merge: 'merged',
  strip_status: 'status → notebook',
};

export function formatProposals(proposals: Proposal[]): string {
  if (!proposals.length) return 'Nothing to tidy: the plan looks current.';
  return proposals
    .map((p) => {
      const kept = p.superseded_by ? ` (kept: ${p.superseded_by})` : '';
      const extra = p.action === 'strip_status' && p.status_text ? ` [moved: ${p.status_text.slice(0, 160)}]` : p.evidence ? ` [${p.evidence}]` : '';
      return `- [${LABEL[p.action]}] ${p.ref}${kept}: ${p.reason}${extra}`;
    })
    .join('\n');
}

/** "contracts 46 → 15, decisions 67 → 15 (budget 15 each)". */
export function budgetSummary(repo: Repo, proposals: Proposal[]): string {
  const ctx = tidyContext(candidates(repo));
  const parts = TEAM_KINDS.map((k) => `${k}s ${[...ctx.open.values()].filter((e) => e.kind === k).length} → ${projected(ctx, k, proposals)}`);
  return `Open ${parts.join(', ')} (budget ${planBudget()} each).`;
}

// --- automatic tidy: at most once a day per repo, once the plan is big or over budget ---

const AUTO_MIN_ENTRIES = 40;
const lockFile = (repo: Repo) => path.join(repo.stateDir, 'tidy.lock');

/** When anyone on the team last tidied this repo's plan (the marker note syncs to everyone). */
function lastTidy(repo: Repo): number {
  return reduce(readState(repo).ops).get('note:hivemind-tidy')?.updatedAt ?? 0;
}

export async function maybeAutoTidy(repo: Repo): Promise<void> {
  if (process.env.HIVEMIND_NO_TIDY) return;
  if (Date.now() - lastTidy(repo) < DAY) return;
  try {
    fs.mkdirSync(lockFile(repo));
  } catch {
    if (Date.now() - fs.statSync(lockFile(repo)).mtimeMs < 10 * 60_000) return;
  }
  try {
    // Every plan: close abandoned tasks and dead questions (no model needed).
    // Large plans, or contracts/decisions over budget: also the model passes.
    const entries = candidates(repo);
    const over = TEAM_KINDS.some((k) => entries.filter((e) => e.kind === k).length > planBudget());
    const proposals = (entries.length >= AUTO_MIN_ENTRIES || over ? await proposeTidy(repo) : staleEntries(entries, Date.now())).slice(0, 150);
    const ops = proposalOps(repo, proposals);
    if (ops.length) writeOps(repo, ops);
    else writeOps(repo, [{ kind: 'note', key: 'hivemind-tidy', data: { text: `Plan checked by ${repo.memberId} on ${new Date().toISOString().slice(0, 10)}: nothing to tidy.` }, source: 'inferred', agent: 'tidy' }]);
    log(repo, `auto-tidy: ${proposals.length} changes`);
  } finally {
    fs.rmSync(lockFile(repo), { recursive: true, force: true });
  }
}
