import { entryId } from './core/plan.js';
import type { Entry, Op } from './core/types.js';
import { LOCAL_PREFIX, personOf, readRefs, REMOTE_PREFIX, tryGit, type Repo } from './git.js';

/**
 * The cross-member test: does a contract or decision plausibly affect someone other than the
 * person it came from? Only then is it a team entry. One person's research CLI flags, experiment
 * protocol or personal preferences fail it and stay out of the shared plan.
 *
 * Signals, any one of which passes:
 * - another member wrote to the entry (updated, merged into, or published it);
 * - another member committed to one of its specific areas recently (git authorship);
 * - another member has an open task in one of its specific areas;
 * - another member's recent plan entries or notes name one of its distinctive identifiers
 *   (an env var, a CLI flag, a device id, a backticked name).
 * Broad areas ("edge/", "src") say nothing about who is affected, so they never count.
 */

const DAY = 24 * 60 * 60_000;
export const REACH_DAYS = 60;
/** A directory with more tracked files than this is too broad to tie an entry to anyone. */
const MAX_AREA_FILES = 300;

/** Letters only, lower case: "anders03.vestrum", "andersvestrum" and "Anders Vestrum" all match. */
const norm = (s: string) => s.toLowerCase().replace(/[^a-z]/g, '');

/** Every person (not clone) that has a log in this repo's plan, or wrote an op to it. */
export function planPeople(repo: Repo, ops: Op[]): string[] {
  const ids = Object.keys(readRefs(repo)).map((r) => r.replace(REMOTE_PREFIX, '').replace(LOCAL_PREFIX, ''));
  return [...new Set([...ids, ...ops.map((o) => o.member), repo.memberId].map(personOf))];
}

/** The plan person a git author is, if any. */
export function personForAuthor(people: string[], email: string, name: string): string | null {
  const keys = [norm(email.split('@')[0] ?? ''), norm(name)].filter((k) => k.length >= 4);
  return people.find((p) => keys.includes(norm(p))) ?? null;
}

const cleanArea = (a: string) => a.trim().replace(/^\.\//, '').replace(/\/+$/, '');

/** Repo paths specific enough to say who an entry concerns: a file, or a small directory. */
export function specificAreas(repo: Repo, areas: unknown, cache = new Map<string, boolean>()): string[] {
  if (!Array.isArray(areas)) return [];
  const out: string[] = [];
  for (const raw of areas) {
    if (typeof raw !== 'string') continue;
    const a = cleanArea(raw.split(' ')[0]);
    if (isSpecific(repo, a, cache)) out.push(a);
  }
  return out;
}

function isSpecific(repo: Repo, a: string, cache: Map<string, boolean>): boolean {
  if (!a || a.startsWith('~') || a.startsWith('/') || a.includes('..') || !a.includes('/')) return false;
  let hit = cache.get(a);
  if (hit === undefined) {
    const files = tryGit(repo.root, ['ls-files', '--', a])?.split('\n').filter(Boolean).length ?? 0;
    hit = files > 0 && files <= MAX_AREA_FILES;
    cache.set(a, hit);
  }
  return hit;
}

/** People other than `author` who committed to any of `areas` in the last `days` days, on any branch. */
export function areaAuthors(repo: Repo, people: string[], areas: string[], author: string, days = REACH_DAYS): string[] {
  if (!areas.length) return [];
  const out = tryGit(repo.root, ['log', '--branches', '--remotes', `--since=${days} days ago`, '-n500', '--format=%ae%x09%an', '--', ...areas]) ?? '';
  const found = new Set<string>();
  for (const line of out.split('\n')) {
    const [email = '', name = ''] = line.split('\t');
    const p = personForAuthor(people, email, name);
    if (p && p !== personOf(author)) found.add(p);
  }
  return [...found];
}

const STOP = new Set(['TODO', 'NOTE', 'JSON', 'HTTP', 'HTTPS', 'API', 'URL', 'CLI', 'PR', 'GPU', 'CPU', 'RAM', 'UTC', 'ID', 'IDS', 'OK']);

/**
 * Identifiers distinctive enough that naming one means working with the same thing: env vars,
 * flags, snake_case names, ids with digits, backticked names. Not plain words, versions or dates.
 */
export function distinctiveTokens(text: string, key = ''): string[] {
  const out = new Set<string>();
  // Backticked names count only when they look like code, not prose ("`scanned`" is a word).
  for (const m of text.matchAll(/`([^`\s]{4,80})`/g)) if (/[_./:\d]|[a-z][A-Z]|^--/.test(m[1])) out.add(m[1].trim());
  for (const m of `${key} ${text}`.matchAll(/--?[a-z][\w-]{2,}|[A-Za-z0-9][\w./:-]*[\w]/g)) {
    const t = m[0].replace(/[.:]+$/, '');
    if (t.length < 3 || STOP.has(t.toUpperCase())) continue;
    if (/^v?\d+(\.\d+)+$/.test(t) || /^\d{1,4}$/.test(t) || /^(19|20)\d{2}-?\d{2}-?\d{2}/.test(t)) continue;
    if (/^[0-9a-f]{7,40}$/.test(t)) continue; // commit hashes: naming one is not working with it
    const flag = t.startsWith('--');
    const snake = /[a-z0-9]_[a-z0-9]/i.test(t);
    const caps = /^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(t);
    // "thor-dev-2", "RP2", "native3000_nov18": yes. "x86", "r28", "f-1": too short to mean anything.
    const mixedDigits = /\d/.test(t) && /[a-z]/i.test(t) && (t.length >= 5 || /^[A-Z]{2,}\d+$/.test(t));
    // Routes and repo paths ("/pos/bag-choice", "ml/fleet/jobs"), not "A/B", "on/off" or "CPU/GPU".
    const pathy = /[a-z]/.test(t) && t.split('/').filter((s) => s.length >= 3).length >= 2;
    const longNumber = /^\d{7,}$/.test(t);
    if (flag || snake || caps || mixedDigits || longNumber || pathy) out.add(t);
  }
  return [...out].filter((t) => t.length >= 3);
}

const textOf = (data: Record<string, unknown>) =>
  ['spec', 'text', 'title', 'note', 'description', 'rationale', 'answer'].map((f) => (typeof data[f] === 'string' ? data[f] : '')).join(' ');

export interface Reach {
  passes: boolean;
  /** Who else it affects and why, e.g. "anders03-vestrum committed to src/api". */
  reasons: string[];
}

export interface ReachInput {
  kind: string;
  key: string;
  data: Record<string, unknown>;
  /** Member id of whoever the entry came from. */
  author: string;
}

/** Precomputed per run: reach is asked for several entries at once. */
export interface ReachContext {
  repo: Repo;
  ops: Op[];
  entries: Map<string, Entry>;
  people: string[];
  now: number;
  /** Identifiers so common in this plan (model names, GPU types, hostnames) that naming one says nothing. */
  common: Set<string>;
  areaCache: Map<string, boolean>;
}

export function reachContext(repo: Repo, ops: Op[], entries: Map<string, Entry>, now = Date.now()): ReachContext {
  // Document frequency of each identifier across plan entries: in more than 2% of them (min 6), it's vocabulary.
  const df = new Map<string, number>();
  for (const e of entries.values()) for (const t of new Set(distinctiveTokens(textOf(e.data)))) df.set(t, (df.get(t) ?? 0) + 1);
  const limit = Math.max(6, entries.size * 0.02);
  const common = new Set([...df].filter(([, n]) => n > limit).map(([t]) => t));
  return { repo, ops, entries, people: planPeople(repo, ops), now, common, areaCache: new Map() };
}

/** Writes by hivemind itself (tidy, merged-PR closes) are housekeeping, not a member's work. */
const isHousekeeping = (o: Op) => o.agent === 'tidy' || (typeof o.evidence === 'string' && o.evidence.startsWith('tidy:'));

export function teamReach(ctx: ReachContext, e: ReachInput): Reach {
  const me = personOf(e.author);
  const others = ctx.people.filter((p) => p !== me);
  if (!others.length) return { passes: false, reasons: [] };
  const reasons: string[] = [];
  const id = entryId(e);
  const since = ctx.now - REACH_DAYS * DAY;

  // 1. Another member wrote to this entry.
  const writers = new Set(ctx.ops.filter((o) => entryId(o) === id && o.type === 'upsert' && personOf(o.member) !== me && !isHousekeeping(o)).map((o) => personOf(o.member)));
  for (const w of writers) reasons.push(`${w} wrote to it`);

  // 2. Another member committed to its specific areas.
  const areas = specificAreas(ctx.repo, e.data.areas, ctx.areaCache);
  for (const p of areaAuthors(ctx.repo, ctx.people, areas, e.author)) reasons.push(`${p} committed to ${areas.join(', ')}`);

  // 3. Another member has an open task there.
  for (const t of ctx.entries.values()) {
    if (t.kind !== 'task' || t.status !== 'open' || t.data.status === 'done') continue;
    const owner = typeof t.data.owner === 'string' ? personOf(t.data.owner) : personOf(t.createdBy);
    if (owner === me) continue;
    const theirs = Array.isArray(t.data.areas) ? (t.data.areas as unknown[]).filter((a): a is string => typeof a === 'string').map(cleanArea) : [];
    // Same path, their path inside ours, or ours inside a path of theirs that is itself specific.
    const inside = (a: string, b: string) => b === a || b.startsWith(`${a}/`) || (a.startsWith(`${b}/`) && isSpecific(ctx.repo, b, ctx.areaCache));
    if (areas.some((a) => theirs.some((b) => b.length > 1 && inside(a, b)))) {
      reasons.push(`${owner} has open task ${t.key} there`);
      break;
    }
  }

  // 4. Another member's recent entries name one of its identifiers.
  const tokens = distinctiveTokens(textOf(e.data), e.kind === 'contract' ? e.key : '').filter((t) => !ctx.common.has(t));
  if (tokens.length) {
    const named = new Set<string>();
    for (const o of ctx.ops) {
      if (o.ts < since || personOf(o.member) === me || entryId(o) === id || isHousekeeping(o)) continue;
      const body = textOf(o.data);
      const hit = tokens.find((t) => body.includes(t));
      if (hit && !named.has(personOf(o.member))) {
        named.add(personOf(o.member));
        reasons.push(`${personOf(o.member)} mentions ${hit}`);
      }
    }
  }
  return { passes: reasons.length > 0, reasons: [...new Set(reasons)] };
}
