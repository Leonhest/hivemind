import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describeEntry } from './core/format.js';
import { entryId, reduce } from './core/plan.js';
import { KINDS, type Entry, type Kind } from './core/types.js';
import { personOf, samePerson, tryGit, type Repo } from './git.js';
import { log } from './log.js';
import { loadSession, readState, writeOps, type NewOp } from './store.js';
import { reachContext, teamReach, type ReachContext } from './reach.js';
import { splitStatus, statusNoteKey } from './status.js';
import { isSubstantive, renderTranscript } from './transcript.js';

const MIN_CONFIDENCE = 0.7;
const MAX_OPS_PER_RUN = 4;
const TIMEOUT_MS = 180_000;

export const SYSTEM_PROMPT = `You maintain a shared plan for a team of coding agents working in the same repository, each on a different machine. You read a new segment of ONE agent's transcript and extract only facts the OTHER agents need in order to avoid conflicts and duplicated work.

Entry kinds:
- task: what this agent is working on (from the user's request), notable progress, completion, or being blocked. status: todo | doing | done | blocked.
- contract: an interface OTHER people's work depends on across a boundary: HTTP/API routes and their request/response shapes, database schemas, env vars, CLI flags, event/message formats, types shared between separately-built parts, file/module ownership. spec must be concrete. breaking=true only if it changes an existing contract incompatibly. NOT contracts: a component's props, an internal function's signature, i18n strings, CSS, test setup, or anything only used inside the module that defines it. NOT contracts either: flags of this person's own research or experiment scripts, and data layouts only this person reads.
  A spec is the SHAPE only: names, fields, types, defaults, meaning. Never where the work stands: no PR numbers, commit hashes, "merged", "pending rollout", "not deployed", "live in v1.2", "local commit". Put that in status_note instead (it goes to the notebook).
- decision (only project-wide; not how one function or screen works internally; only when the user or team actually decided it, not the agent's own implementation choices): a CHOICE the team must keep following (a library, a convention, an architecture, a rule like "never bulk-copy over the store uplink"), with rationale if stated. Not a fact about the current state. NOT decisions: this person's own experiment protocol, how they evaluate their own work, their working preferences, or rules for how their agent should behave.
- Every contract and decision must affect another member's work. It is only recorded when another member works in its areas or has mentioned it, or when guards_shared is true: it protects something other members also use (a production device, a shared machine or network link, a shared dataset, label set or held-out split, the release process). guards_shared is false for anything about this person's own experiments, tools or habits.
- question: an open question that needs input from OTHER team members. Not the agent waiting for its own user's go-ahead, and not something the agent will find out itself. If the transcript answers or resolves an existing open question, emit it with its exact key and the answer in "answer" (it is then closed).

The plan is for coordinating with teammates, not a log of the agent's work. State and findings ("dev-2 is busy", "precision is 0.82", "image built locally") are NOT plan entries: leave them out (agents publish those to the notebook themselves when teammates need them). "We use Postgres" / "Don't deploy on Fridays" → decision.

Rules:
- Only include things explicitly stated or actually done in the transcript. Never guess.
- Skip internal implementation details, debugging, exploration, and anything that only matters to this agent.
- When an item matches an existing plan entry, reuse its exact key and only emit it if something changed.
- Keys: kebab-case for tasks/decisions/questions (e.g. "auth-api"); natural names for contracts (e.g. "POST /api/login", "User").
- Progress on THIS agent's own work (what it ran, found, built, is waiting for) goes into ITS task: emit the task with its existing key, the current status and a one-line note. Don't create new decisions, notes or questions for it. Use a note only for state other people need (a shared machine is busy, something was deployed, a result the team will use).
- At most a handful of entries per segment; usually zero to two.
- Prefer a few high-value entries. An empty list is a good answer when nothing qualifies. The plan is read by every agent at every session start: an entry that nobody else will act on is noise.
- Recent commits are listed for context. If a commit clearly completes an open task in the plan (same work, even if worded differently), emit that task with its exact key and status "done", quoting the commit hash and subject as evidence.
- "This session's unfinished tasks" are tasks this agent took on earlier. If the new segment shows one of them finished (results delivered, PR merged, the user confirms it works or says it's done), emit it with status "done". If the agent has clearly moved on to unrelated work and left one unfinished, emit it as "todo" with a note on what is left. Otherwise leave them alone.
- evidence: a short verbatim quote from the transcript supporting the entry.
- replaces: when the work clearly abandons or overturns an existing plan entry (a new approach, a switched library, a dropped feature), list that entry's exact key so it is removed. Only for explicit changes of direction, never because something is merely related.
- areas: repo-relative files or directories the entry concerns (for tasks: what this agent is changing).
- NEVER include credentials, tokens, keys, passwords, personal details (emails, phone numbers, real names other than member ids), customer or company names that aren't part of the product, or unfixed security vulnerabilities. Describe the work generically instead (e.g. "hardening auth checks"), or leave it out.
- Use null for fields that don't apply.`;

const nullable = (type: string, extra: object = {}) => ({ type: [type, 'null'], ...extra });
export const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['ops'],
  properties: {
    ops: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'key', 'title', 'status', 'spec', 'breaking', 'text', 'rationale', 'answer', 'areas', 'replaces', 'status_note', 'guards_shared', 'confidence', 'evidence'],
        properties: {
          kind: { type: 'string', enum: KINDS.filter((k) => k !== 'goal' && k !== 'note') },
          key: { type: 'string' },
          title: nullable('string'),
          status: nullable('string', { enum: ['todo', 'doing', 'done', 'blocked', null] }),
          spec: nullable('string'),
          breaking: nullable('boolean'),
          text: nullable('string'),
          rationale: nullable('string'),
          answer: nullable('string'),
          areas: { type: ['array', 'null'], items: { type: 'string' } },
          replaces: { type: ['array', 'null'], items: { type: 'string' } },
          status_note: nullable('string'),
          guards_shared: nullable('boolean'),
          confidence: { type: 'number' },
          evidence: { type: 'string' },
        },
      },
    },
  },
};

export interface Extracted {
  kind: Exclude<Kind, 'goal'>;
  key: string;
  title?: string | null;
  status?: string | null;
  spec?: string | null;
  breaking?: boolean | null;
  text?: string | null;
  rationale?: string | null;
  answer?: string | null;
  areas?: string[] | null;
  replaces?: string[] | null;
  /** Rollout/commit state of a contract: goes to the notebook, never into spec. */
  status_note?: string | null;
  /** Protects something other members use (production devices, shared machines, shared data). */
  guards_shared?: boolean | null;
  confidence: number;
  evidence: string;
}

// --- backends: run on the member's own agent login ---

const has = (bin: string) => {
  try {
    execFileSync('which', [bin], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};

/**
 * The part of a failed CLI run worth showing. CLIs print warnings first (Codex logs managed-config
 * warnings), so prefer explicit error lines, then the end of the output, not its first 500 chars.
 */
function failureMessage(stderr: string, stdout: string): string {
  const text = `${stderr}\n${stdout}`;
  const errors = text.split('\n').filter((l) => /^\s*(ERROR|Error|error)[:\s]/.test(l) && !/\bWARN\b/.test(l));
  if (errors.length) return [...new Set(errors.map((l) => l.trim()))].join(' | ').slice(0, 500);
  return modelError(stdout) ?? text.trim().slice(-500);
}

/** The human-readable error from a claude -p JSON result, if it is one. */
function modelError(out: string): string | null {
  try {
    const parsed = JSON.parse(out);
    return parsed.is_error ? String(parsed.result ?? 'unknown error') : null;
  } catch {
    return null;
  }
}

const childEnv = () => ({ ...process.env, HIVEMIND_EXTRACTOR: '1' });

function run(bin: string, args: string[], input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      // claude -p reports errors as JSON on stdout, so include both streams.
      code === 0 ? resolve(out) : reject(new Error(`${bin} exited ${code}: ${failureMessage(err, out)}`));
    });
    child.stdin.end(input);
  });
}

export interface ModelOptions {
  /** Claude model alias; default haiku. */
  model?: string;
  /** Hidden thinking is on by default in claude -p and can multiply latency ~5x. */
  thinking?: boolean;
}

async function viaClaude(system: string, schema: object, prompt: string, opts: ModelOptions): Promise<any> {
  const settings = { disableAllHooks: true, ...(opts.thinking === false ? { alwaysThinkingEnabled: false } : {}) };
  const out = await run(
    'claude',
    [
      '-p', '--model', process.env.HIVEMIND_CLAUDE_MODEL ?? opts.model ?? 'haiku',
      '--settings', JSON.stringify(settings), '--setting-sources', '', '--strict-mcp-config', '--tools', '',
      '--system-prompt', system, '--output-format', 'json', '--json-schema', JSON.stringify(schema),
    ],
    prompt,
  );
  const failure = modelError(out);
  if (failure) throw new Error(`claude: ${failure}`);
  const parsed = JSON.parse(out);
  if (process.env.HIVEMIND_DEBUG) {
    console.error(`[hivemind] claude: ${parsed.duration_ms}ms (api ${parsed.duration_api_ms}ms), ${parsed.num_turns} turns, in ${parsed.usage?.input_tokens}+${parsed.usage?.cache_read_input_tokens ?? 0} out ${parsed.usage?.output_tokens}`);
  }
  return parsed.structured_output ?? {};
}

async function viaCodex(system: string, schema: object, prompt: string, _opts: ModelOptions): Promise<any> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hivemind-'));
  try {
    const schemaFile = path.join(dir, 'schema.json');
    const result = path.join(dir, 'out.json');
    fs.writeFileSync(schemaFile, JSON.stringify(schema));
    const model = process.env.HIVEMIND_CODEX_MODEL ? ['-m', process.env.HIVEMIND_CODEX_MODEL] : [];
    await run('codex', ['exec', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only', ...model, '--output-schema', schemaFile, '-o', result, '-'], `${system}\n\n${prompt}`);
    return JSON.parse(fs.readFileSync(result, 'utf8'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** One structured model call on the member's own agent login. */
export function askModel(backend: Backend, system: string, schema: object, prompt: string, opts: ModelOptions = {}): Promise<any> {
  return (backend === 'claude' ? viaClaude : viaCodex)(system, schema, prompt, opts);
}

export type Backend = 'claude' | 'codex';

const healthFile = () => path.join(os.homedir(), '.hivemind', 'backends.json');
type Health = Partial<Record<Backend, { failedAt: number; error: string }>>;
const FAILURE_COOLDOWN_MS = 60 * 60_000;

export function backendHealth(): Health {
  try {
    return JSON.parse(fs.readFileSync(healthFile(), 'utf8'));
  } catch {
    return {};
  }
}

function recordHealth(backend: Backend, error: string | null): void {
  try {
    const health = backendHealth();
    if (error) health[backend] = { failedAt: Date.now(), error: error.slice(0, 300) };
    else delete health[backend];
    fs.mkdirSync(path.dirname(healthFile()), { recursive: true });
    fs.writeFileSync(healthFile(), JSON.stringify(health));
  } catch {}
}

/** Installed backends in preference order, skipping ones that failed within the last hour. */
export function backendOrder(agent: string): Backend[] {
  const forced = process.env.HIVEMIND_EXTRACTOR_BACKEND;
  if (forced === 'none') return [];
  if (forced === 'claude' || forced === 'codex') return [forced];
  const health = backendHealth();
  const order: Backend[] = agent === 'codex' ? ['codex', 'claude'] : ['claude', 'codex'];
  const installed = order.filter(has);
  const healthy = installed.filter((b) => !health[b] || Date.now() - health[b]!.failedAt > FAILURE_COOLDOWN_MS);
  return healthy.length ? healthy : installed;
}

export const pickBackend = (agent: string): Backend | null => backendOrder(agent)[0] ?? null;

/** Ask the first backend that works; remember failures so the next run skips a broken one. */
async function askAnyModel(agent: string, system: string, schema: object, prompt: string, opts: ModelOptions = {}): Promise<{ backend: Backend; result: any }> {
  const errors: string[] = [];
  for (const backend of backendOrder(agent)) {
    try {
      const result = await askModel(backend, system, schema, prompt, opts);
      recordHealth(backend, null);
      return { backend, result };
    } catch (err) {
      recordHealth(backend, (err as Error).message);
      errors.push((err as Error).message);
    }
  }
  throw new Error(errors.join(' | ') || 'no extraction backend (claude or codex) installed');
}
export { askAnyModel };

// --- turning model output into plan ops ---

/** Only one person has ever written to this repo's plan: there is nobody to coordinate with. */
export function isSoloRepo(repo: Repo): boolean {
  const people = new Set(readState(repo).ops.map((o) => personOf(o.member)));
  people.add(personOf(repo.memberId));
  return people.size <= 1;
}

export interface ToOpsOptions {
  /** Called for each candidate dropped by the cross-member test. */
  onDrop?: (e: Extracted, why: string) => void;
}

export function toOps(extracted: Extracted[], repo: Repo, agentId: string, opts: ToOpsOptions = {}): NewOp[] {
  const allOps = readState(repo).ops;
  const entries = reduce(allOps);
  let reach: ReachContext | null = null;
  const ops: NewOp[] = [];
  // Solo repos keep only task status: contracts, decisions and questions coordinate with other people.
  const solo = isSoloRepo(repo);
  const statusNotes: NewOp[] = [];
  for (const e of extracted) {
    const statusNotesBefore = statusNotes.length;
    if (e?.kind === 'note') continue; // notes are written on purpose, with note_add (and contract status, below)
    if (solo && e?.kind !== 'task') continue;
    if (!e || typeof e.key !== 'string' || !e.key.trim() || !(e.confidence >= MIN_CONFIDENCE)) continue;
    let data: Record<string, unknown>;
    switch (e.kind) {
      case 'task':
        data = { title: e.title ?? e.text ?? e.key, status: e.status ?? 'doing', owner: repo.memberId };
        break;
      case 'contract': {
        if (!e.spec) continue;
        // Only a change to an existing contract can break anyone.
        const exists = entries.get(entryId({ kind: 'contract', key: e.key }))?.status === 'open';
        // Shape stays in the contract; where the work stands goes to the notebook.
        const { shape, status } = splitStatus(e.spec);
        const note = [e.status_note, status].filter((t) => t && t.trim()).join(' ');
        data = { spec: shape, breaking: exists && e.breaking === true };
        if (note) statusNotes.push({ kind: 'note', key: statusNoteKey(e.key), data: { text: `${e.key}: ${note}`.slice(0, 600) }, source: 'inferred', evidence: String(e.evidence ?? '').slice(0, 300), agent: agentId });
        break;
      }
      case 'decision':
        if (!e.text) continue;
        data = { text: e.text, ...(e.rationale ? { rationale: e.rationale } : {}) };
        break;
      case 'question':
        if (e.answer) {
          // Resolved: close it, keeping the answer on the closed entry.
          const q = entries.get(entryId({ kind: 'question', key: e.key }));
          if (q?.status === 'open') ops.push({ type: 'close', kind: 'question', key: e.key.trim(), data: { answer: e.answer }, source: 'inferred', evidence: String(e.evidence ?? '').slice(0, 300), agent: agentId });
          continue;
        }
        if (!e.text) continue;
        data = { text: e.text };
        break;
      default:
        continue;
    }
    if (Array.isArray(e.areas) && e.areas.length) data.areas = e.areas.filter((a) => typeof a === 'string').slice(0, 10);
    const existing = entries.get(entryId({ kind: e.kind, key: e.key }));
    // The cross-member test: a NEW contract or decision must touch someone else's work.
    if ((e.kind === 'contract' || e.kind === 'decision') && existing?.status !== 'open' && e.guards_shared !== true) {
      reach ??= reachContext(repo, allOps, entries);
      const r = teamReach(reach, { kind: e.kind, key: e.key, data, author: repo.memberId });
      if (!r.passes) {
        opts.onDrop?.(e, 'no other member works in its areas or mentions it');
        statusNotes.length = statusNotesBefore;
        continue;
      }
    }
    // A task someone else owns: record progress without stealing ownership.
    if (e.kind === 'task' && existing?.data.owner && !samePerson(existing.data.owner, repo.memberId)) delete data.owner;
    const unchanged = existing?.status === 'open' && Object.entries(data).every(([k, v]) => JSON.stringify(existing.data[k]) === JSON.stringify(v));
    if (unchanged && !e.replaces?.length) continue;
    ops.push({ kind: e.kind, key: e.key.trim(), data, source: 'inferred', evidence: String(e.evidence ?? '').slice(0, 300), agent: agentId });
    for (const old of e.replaces ?? []) {
      const target = entries.get(entryId({ kind: e.kind, key: old }));
      if (old === e.key || target?.status !== 'open') continue;
      ops.push({ type: 'close', kind: e.kind, key: old, data: { superseded_by: `${e.kind}:${e.key.trim()}` }, source: 'inferred', evidence: String(e.evidence ?? '').slice(0, 300), agent: agentId });
    }
    if (ops.length >= MAX_OPS_PER_RUN) break;
  }
  return [...ops, ...statusNotes];
}

/** Commits from the last day, newest first, so the extractor can connect finished work to open tasks. */
export function recentCommits(repo: Repo, since = '24 hours ago', max = 40): string {
  // Branches and remote branches only: --all would include hivemind's own plan refs. Merges stay
  // in ("Merged PR 123" is how a PR's completion shows up), except branch-sync merges.
  const out = tryGit(repo.root, ['log', '--branches', '--remotes', `--since=${since}`, `-n${max}`, '--extended-regexp', '--invert-grep', '--grep=^Merge (remote-tracking )?branch ', '--date=format:%m-%d %H:%M', '--format=%h %ad %s']);
  return out ? out.slice(0, 4000) : '';
}

export function buildPrompt(repo: Repo, segment: string, session?: string): string {
  // The plan plus only the last day of notes: the full notebook would swamp the prompt.
  const dayAgo = Date.now() - 24 * 60 * 60_000;
  const entries = [...reduce(readState(repo).ops).values()].filter((e) => e.status === 'open' && (e.kind !== 'note' || e.updatedAt > dayAgo));
  const plan = entries.length ? entries.map((e) => `- ${e.kind} "${e.key}": ${describeEntry(e).slice(0, 200)}`).join('\n') : '(empty)';
  const commits = recentCommits(repo);
  const solo = isSoloRepo(repo)
    ? 'Only one person works in this repo, so only task status is recorded: emit only task entries.\n\n'
    : '';
  const mine = session ? sessionTasks(repo, session) : [];
  const own = mine.length ? `This session's unfinished tasks:\n${mine.map((e) => `- "${e.key}" (${e.data.status}): ${String(e.data.title ?? e.key).slice(0, 200)}`).join('\n')}\n\n` : '';
  return `${solo}Current shared plan:\n${plan}\n\nThis agent's team member id: ${repo.memberId}\n\n${own}${commits ? `Recent commits:\n${commits}\n\n` : ''}New transcript segment:\n${segment}`;
}

// --- orchestration: one extractor per session at a time, never re-reading old transcript ---

interface Cursor {
  offset: number;
  /** When the extractor last reviewed this session's work (even if it found nothing to record). */
  reviewedAt?: number;
}

/** Last time the extractor finished reviewing this session, if ever. */
export function lastReviewed(repo: Repo, session: string): number {
  try {
    return (JSON.parse(fs.readFileSync(sessionFile(repo, session, 'extract.json'), 'utf8')) as Cursor).reviewedAt ?? 0;
  } catch {
    return 0;
  }
}

export const isExtracting = (repo: Repo, session: string) => fs.existsSync(sessionFile(repo, session, 'extract.lock'));

const sessionFile = (repo: Repo, session: string, suffix: string) =>
  path.join(repo.stateDir, 'sessions', `${session.replace(/[^\w-]/g, '_')}.${suffix}`);

function newLines(file: string, offset: number): { lines: string[]; offset: number } {
  const text = fs.readFileSync(file, 'utf8');
  // Ignore a trailing partial line; it'll be complete next time.
  const complete = text.slice(0, text.lastIndexOf('\n') + 1);
  const all = complete.split('\n').filter(Boolean);
  return { lines: all.slice(offset), offset: all.length };
}

/** Starts extraction in a detached background process and returns immediately. */
export function spawnExtract(repo: Repo, agent: string, session: string, transcript: string, mode?: 'final'): void {
  fs.mkdirSync(path.join(repo.stateDir, 'sessions'), { recursive: true });
  const out = fs.openSync(path.join(repo.stateDir, 'extract.log'), 'a');
  spawn(process.execPath, [process.argv[1], 'extract', agent, session, transcript, ...(mode ? [mode] : [])], {
    cwd: repo.root,
    detached: true,
    stdio: ['ignore', out, out],
  }).unref();
}

export async function runExtract(repo: Repo, agent: string, session: string, transcript: string, mode?: string): Promise<void> {
  const lock = sessionFile(repo, session, 'extract.lock');
  const pending = sessionFile(repo, session, 'extract.pending');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  try {
    fs.mkdirSync(lock);
  } catch {
    // Another extractor is running for this session; ask it to go again when done.
    if (Date.now() - fs.statSync(lock).mtimeMs < TIMEOUT_MS + 30_000) return void fs.writeFileSync(pending, '');
    fs.rmSync(lock, { recursive: true, force: true });
    fs.mkdirSync(lock);
  }
  try {
    do {
      fs.rmSync(pending, { force: true });
      if (transcript) await extractOnce(repo, agent, session, transcript).catch((err) => log(repo, `extract failed: ${(err as Error).message}`));
    } while (fs.existsSync(pending));
    if (mode === 'final') await concludeTasks(repo, agent, session, transcript);
    // Keep the plan from growing forever: at most once a day, and only on large plans.
    await (await import('./tidy.js')).maybeAutoTidy(repo).catch((err) => log(repo, `auto-tidy failed: ${(err as Error).message}`));
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

async function extractOnce(repo: Repo, agent: string, session: string, transcript: string): Promise<void> {
  if (!transcript || !fs.existsSync(transcript)) return;
  const cursorPath = sessionFile(repo, session, 'extract.json');
  const cursor: Cursor = fs.existsSync(cursorPath) ? JSON.parse(fs.readFileSync(cursorPath, 'utf8')) : { offset: 0 };
  const { lines, offset } = newLines(transcript, cursor.offset);
  const segment = renderTranscript(lines);
  const save = (reviewed: boolean) =>
    fs.writeFileSync(cursorPath, JSON.stringify({ offset, reviewedAt: reviewed ? Date.now() : cursor.reviewedAt }));
  if (!isSubstantive(segment)) return save(true);

  if (!pickBackend(agent)) return save(false);
  const started = Date.now();
  let backend: Backend;
  let extracted: Extracted[];
  try {
    const answer = await askAnyModel(agent, SYSTEM_PROMPT, SCHEMA, buildPrompt(repo, segment, session));
    backend = answer.backend;
    extracted = answer.result.ops ?? [];
  } catch (err) {
    // Leave the cursor where it was: this part of the transcript is retried next turn.
    log(repo, `extract ${agent}/${session} failed: ${(err as Error).message}`);
    throw err;
  }
  const dropped: string[] = [];
  const ops = toOps(extracted, repo, session, { onDrop: (e, why) => dropped.push(`${e.kind}:${e.key} (${why})`) });
  if (dropped.length) log(repo, `extract ${agent}/${session}: kept out of the team plan: ${dropped.join('; ')}`);
  if (ops.length) writeOps(repo, ops);
  save(true);
  log(repo, `extract ${agent}/${session} via ${backend}: ${lines.length} lines → ${extracted.length} candidates → ${ops.length} ops in ${Date.now() - started}ms`);
}

// --- when a session ends: settle the tasks it worked on, so they don't stay "doing" forever ---

const CONCLUDE_SYSTEM = `A coding agent's session just ended. For each task it was working on, decide from the end of its transcript where the task stands now:
- done: the work is finished (results reported, merged, deployed, or the user accepted it).
- todo: not finished; it will need to be picked up again. note: one short sentence on what is left.
- blocked: it cannot continue until something else happens. note: what it is waiting for.
Only use done when the transcript shows the task was completed. When unsure, use todo.`;

const CONCLUDE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['tasks'],
  properties: {
    tasks: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['key', 'status', 'note'],
        properties: { key: { type: 'string' }, status: { type: 'string', enum: ['done', 'todo', 'blocked'] }, note: { type: 'string' } },
      },
    },
  },
};

/** Tasks this session claimed or updated that are still in progress. */
export function sessionTasks(repo: Repo, session: string): Entry[] {
  const s = loadSession(repo, session);
  if (!s) return [];
  const own = new Set(s.ownOps);
  const state = readState(repo);
  const touched = new Set(state.ops.filter((o) => o.kind === 'task' && (own.has(o.id) || o.agent === session)).map((o) => o.key));
  return [...reduce(state.ops).values()].filter((e) => e.kind === 'task' && e.status === 'open' && touched.has(e.key) && (e.data.status === 'doing' || e.data.status === 'blocked'));
}

export async function concludeTasks(repo: Repo, agent: string, session: string, transcript: string): Promise<void> {
  const tasks = sessionTasks(repo, session);
  if (!tasks.length) return;
  const base = { kind: 'task' as const, source: 'inferred' as const, agent: session };
  let ops: NewOp[];
  try {
    if (!pickBackend(agent) || !transcript || !fs.existsSync(transcript)) throw new Error('no extractor or transcript');
    const lines = fs.readFileSync(transcript, 'utf8').split('\n').filter(Boolean).slice(-400);
    const listing = tasks.map((e) => `- ${e.key}: ${String(e.data.title ?? e.key)} (now ${e.data.status})${e.data.note ? ` — ${String(e.data.note).slice(0, 200)}` : ''}`).join('\n');
    const { result } = await askAnyModel(agent, CONCLUDE_SYSTEM, CONCLUDE_SCHEMA, `Tasks this session worked on:\n${listing}\n\nEnd of the transcript:\n${renderTranscript(lines, 20_000)}`);
    const keys = new Set(tasks.map((e) => e.key));
    ops = (Array.isArray(result.tasks) ? result.tasks : [])
      .filter((t: any) => keys.has(t.key) && ['done', 'todo', 'blocked'].includes(t.status))
      .map((t: any) => ({ ...base, key: t.key, data: { status: t.status, note: String(t.note ?? '').slice(0, 300) }, evidence: 'session ended' }));
    // Anything the model skipped still must not stay "doing" with nobody working on it.
    for (const e of tasks) if (!ops.some((o) => o.key === e.key) && e.data.status === 'doing') ops.push({ ...base, key: e.key, data: { status: 'todo', note: 'The session working on this ended before it was confirmed finished.' } });
  } catch (err) {
    ops = tasks
      .filter((e) => e.data.status === 'doing')
      .map((e) => ({ ...base, key: e.key, data: { status: 'todo', note: 'The session working on this ended before it was confirmed finished.' } }));
    log(repo, `conclude ${session}: no model verdict (${(err as Error).message}); left ${ops.length} tasks as todo`);
  }
  if (ops.length) writeOps(repo, ops);
  log(repo, `conclude ${session}: ${ops.map((o) => `${o.key}=${(o.data as any).status}`).join(', ')}`);
}
