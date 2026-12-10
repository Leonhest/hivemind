import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { compactRepo, compactState } from '../src/compact.js';
import { formatSummary, relevance } from '../src/core/format.js';
import { reduce } from '../src/core/plan.js';
import type { Entry, Op, State, StoredOp } from '../src/core/types.js';
import { toOps, type Extracted } from '../src/extract.js';
import { findRepo, type Repo } from '../src/git.js';
import { buildGuidanceIndex, chunks, guidanceFor } from '../src/guidance.js';
import { sessionFocus } from '../src/hook.js';
import { distinctiveTokens, personForAuthor, reachContext, teamReach } from '../src/reach.js';
import { splitStatus } from '../src/status.js';
import { rebuild, readState, writeOps, writeState } from '../src/store.js';
import { acceptProposals, proposalOps, tidyContext, trimToBudget, type Proposal } from '../src/tidy.js';

const TEAMMATE = 'teammate-abc123';
const asTeammate = (repo: Repo): Repo => ({ ...repo, memberId: TEAMMATE, ownRef: `refs/hivemind/${TEAMMATE}` });

function setup(): Repo {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hivemind-team-'));
  execFileSync('git', ['init', '-q', '--bare', 'o.git'], { cwd: dir });
  execFileSync('git', ['clone', '-q', 'o.git', 'me'], { cwd: dir, stdio: 'pipe' });
  const root = path.join(dir, 'me');
  execFileSync('git', ['config', 'user.email', 'me@example.com'], { cwd: root });
  const repo = findRepo(root)!;
  // The teammate's log exists, so this is a team repo.
  writeOps(asTeammate(repo), [{ kind: 'task', key: 'teammate-work', data: { title: 'Teammate work', status: 'doing', owner: TEAMMATE } }]);
  return repo;
}

/** A commit by the teammate (matched to the member by email), touching `file`. */
function teammateCommit(repo: Repo, file: string): void {
  fs.mkdirSync(path.dirname(path.join(repo.root, file)), { recursive: true });
  fs.writeFileSync(path.join(repo.root, file), `${Math.random()}\n`);
  execFileSync('git', ['add', file], { cwd: repo.root });
  execFileSync('git', ['commit', '-q', '-m', 'teammate change'], {
    cwd: repo.root,
    env: { ...process.env, GIT_AUTHOR_NAME: 'Team Mate', GIT_AUTHOR_EMAIL: 'teammate@example.com' },
  });
}

const ex = (e: Partial<Extracted>): Extracted => ({ kind: 'decision', key: 'k', confidence: 0.9, evidence: 'q', ...e }) as Extracted;
const open = (repo: Repo) => reduce(readState(repo).ops);

describe('cross-member test', () => {
  let repo: Repo;
  beforeEach(() => {
    repo = setup();
  });

  const reachOf = (data: Record<string, unknown>, kind = 'decision', key = 'k') => {
    const ops = readState(repo).ops;
    return teamReach(reachContext(repo, ops, reduce(ops)), { kind, key, data, author: repo.memberId });
  };

  it('matches git authors to members by name, whatever the email domain', () => {
    expect(personForAuthor(['anders03-vestrum', 'leon-hesthaug'], 'anders.vestrum@corp.example', 'Anders Vestrum')).toBe('anders03-vestrum');
    expect(personForAuthor(['anders03-vestrum', 'leon-hesthaug'], 'Leon.Hesthaug@corp.example', 'Leon')).toBe('leon-hesthaug');
    expect(personForAuthor(['anders03-vestrum'], 'someone@else.example', 'Someone Else')).toBeNull();
  });

  it('fails an entry only its author works on', () => {
    expect(reachOf({ text: 'Do not assume a fixed left or right side of the scanner', areas: ['edge/jetson/'] }).passes).toBe(false);
  });

  it('passes when another member committed to its specific area, not to a broad one', () => {
    teammateCommit(repo, 'svc/api/routes.ts');
    expect(reachOf({ text: 'Routes return JSON', areas: ['svc/api'] })).toMatchObject({ passes: true, reasons: [expect.stringContaining('teammate committed to svc/api')] });
    // A top-level directory says nothing about who is affected.
    expect(reachOf({ text: 'Routes return JSON', areas: ['svc'] }).passes).toBe(false);
  });

  it('passes when another member has an open task there', () => {
    teammateCommit(repo, 'web/app/page.tsx'); // makes the path exist; reasons below come from the task too
    writeOps(asTeammate(repo), [{ kind: 'task', key: 'signup', data: { title: 'Signup page', status: 'doing', owner: TEAMMATE, areas: ['web/app/page.tsx'] } }]);
    expect(reachOf({ text: 'Pages use the shared layout', areas: ['web/app'] }).reasons).toContain(`teammate has open task signup there`);
  });

  it('passes when another member names one of its identifiers, not when they use plain words', () => {
    writeOps(asTeammate(repo), [{ kind: 'note', key: 'n', data: { text: 'Set NGAI_BAG_TAKE__ENABLE=1 on the lab box' } }]);
    expect(reachOf({ spec: 'NGAI_BAG_TAKE__ENABLE (default false) turns on bag alerts' }, 'contract', 'NGAI_BAG_TAKE__ENABLE').passes).toBe(true);
    writeOps(asTeammate(repo), [{ kind: 'note', key: 'm', data: { text: 'The scanner side matters for bagging' } }]);
    expect(reachOf({ text: 'Bagging happens on the left side of the scanner' }).passes).toBe(false);
  });

  it("does not count tidy's own writes as another member's work", () => {
    writeOps(repo, [{ kind: 'decision', key: 'mine', data: { text: 'Mine' } }]);
    writeOps(asTeammate(repo), [{ kind: 'decision', key: 'mine', data: { text: 'Mine, merged' }, source: 'inferred', agent: 'tidy' }]);
    expect(reachOf({ text: 'Mine' }, 'decision', 'mine').passes).toBe(false);
  });

  it('distinctive identifiers: env vars, flags, routes, ids; not words, versions, dates or hashes', () => {
    const t = distinctiveTokens('Set `--agent-tag` and NGAI_X__Y for POST /pos/bag-choice on RP2 (v0.8.29, 2026-12-01, commit dce877650). DINO and the scanner.');
    expect(t).toEqual(expect.arrayContaining(['--agent-tag', 'NGAI_X__Y', 'pos/bag-choice', 'RP2']));
    for (const no of ['v0.8.29', '2026-12-01', 'dce877650', 'DINO', 'scanner']) expect(t).not.toContain(no);
  });

  it('the extractor keeps one-person decisions and research flags out of the team plan', () => {
    const dropped: string[] = [];
    const ops = toOps(
      [
        ex({ key: 'no-fixed-bagging-side', text: 'Do not assume a fixed left or right side of the scanner', areas: ['edge/jetson/'] }),
        ex({ kind: 'contract', key: 'humancheck --gt', spec: 'research/humancheck.py --gt <dir> reads human box labels' }),
        ex({ key: 'rp2-bandwidth', text: 'Cap transfers to the shared test box at 3 MB/s', guards_shared: true }),
      ],
      repo,
      's1',
      { onDrop: (e) => dropped.push(e.key) },
    );
    expect(dropped).toEqual(['no-fixed-bagging-side', 'humancheck --gt']);
    expect(ops.map((o) => o.key)).toEqual(['rp2-bandwidth']);
  });

  it('keeps an entry that touches a teammate, and never gates updates to existing entries', () => {
    teammateCommit(repo, 'svc/api/routes.ts');
    expect(toOps([ex({ kind: 'contract', key: 'GET /api/items', spec: '{ items: Item[] }', areas: ['svc/api'] })], repo, 's1')).toHaveLength(1);
    writeOps(repo, [{ kind: 'decision', key: 'solo-but-open', data: { text: 'Old' } }]);
    expect(toOps([ex({ key: 'solo-but-open', text: 'New wording' })], repo, 's1')).toHaveLength(1);
  });
});

describe('contracts are shapes, not status', () => {
  it('moves status sentences and leading status clauses out, and keeps the shape', () => {
    expect(splitStatus('PSM_SYNC defaults to off on Thor. PR 66829 merged into develop and is pending fleet release.')).toEqual({
      shape: 'PSM_SYNC defaults to off on Thor.',
      status: 'PR 66829 merged into develop and is pending fleet release.',
    });
    expect(splitStatus('PR 65602 at dce877650: NGAI_BAG_TAKE__ENABLE (default false) controls alerts.')).toEqual({
      shape: 'NGAI_BAG_TAKE__ENABLE (default false) controls alerts.',
      status: 'PR 65602 at dce877650',
    });
    expect(splitStatus('Default is now shadow (PR 69120). Each takes off | shadow | active.').status).toBe('');
    expect(splitStatus('Pulls reopen when no pending choice covers them.').status).toBe('');
    expect(splitStatus('Corpora live in the datastore under tracking-raw-corpus/<name>/. Each clip has raw/.').status).toBe('');
    expect(splitStatus('X (default on). The rule is live in v0.8.26.').status).toBe('The rule is live in v0.8.26.');
    // All status: left for tidy to judge rather than emptied.
    expect(splitStatus('Merged in PR 12.')).toEqual({ shape: 'Merged in PR 12.', status: '' });
  });

  it('the extractor writes the shape to the contract and the status to the notebook', () => {
    const repo = setup();
    const ops = toOps(
      [ex({ kind: 'contract', key: 'PSM_SYNC', spec: 'PSM_SYNC defaults to off. Live in v0.8.26.', status_note: 'Image built locally, not pushed.', guards_shared: true })],
      repo,
      's1',
    );
    expect(ops.find((o) => o.kind === 'contract')?.data).toMatchObject({ spec: 'PSM_SYNC defaults to off.' });
    expect(ops.find((o) => o.kind === 'note')).toMatchObject({ key: 'status-psm-sync', data: { text: 'PSM_SYNC: Image built locally, not pushed. Live in v0.8.26.' } });
  });
});

describe('repo guidance', () => {
  it('finds the guidance paragraph a decision repeats, citing its file', () => {
    const repo = setup();
    fs.mkdirSync(path.join(repo.root, 'host'), { recursive: true });
    fs.writeFileSync(
      path.join(repo.root, 'host/AGENTS.md'),
      '# Host\n\n## Rules\n- Never send a platform upgrade (JetPack, BSP, DGX OS, NVIDIA driver, firmware) through schedule.update; kernel updates stay allowed.\n- Keep explicit exits.\n\nOther text about logging and metrics that has nothing to do with it at all.\n',
    );
    fs.writeFileSync(path.join(repo.root, 'notes.md'), 'Never send a platform upgrade (JetPack, BSP) through schedule.update.\n');
    execFileSync('git', ['add', '.'], { cwd: repo.root });
    execFileSync('git', ['commit', '-q', '-m', 'docs'], { cwd: repo.root });
    const index = buildGuidanceIndex(repo);
    const hits = guidanceFor(index, 'Do not use schedule.update to upgrade JetPack or the BSP, DGX OS, NVIDIA drivers or firmware. Kernel updates stay allowed.');
    expect(hits[0]?.file).toBe('host/AGENTS.md'); // notes.md is not guidance
    expect(hits[0]?.excerpt).toContain('schedule.update');
    expect(guidanceFor(index, 'Labels come from random samples, never from production alerts')).toEqual([]);
  });

  it('splits guidance at bullets and table rows', () => {
    expect(chunks('Intro paragraph long enough to keep as a chunk of text.\n- first bullet that is long enough to keep\n- second bullet that is long enough to keep')).toHaveLength(3);
  });
});

describe('budget', () => {
  const DAY = 86_400_000;
  const NOW = Date.UTC(2026, 11, 10);
  const entry = (key: string, daysOld: number, kind: Entry['kind'] = 'decision'): Entry => ({
    kind,
    key,
    data: { text: key },
    status: 'open',
    createdBy: 'me-111111',
    updatedBy: 'me-111111',
    updatedAt: NOW - daysOld * DAY,
    revisions: 1,
  });

  it('closes the least shared, then the most stale, until the kind fits', () => {
    const entries = [entry('shared-old', 40), entry('solo-new', 1), entry('solo-old', 30), entry('explicit-old', 50), entry('shared-new', 2)];
    const reach = new Map([
      ['decision:shared-old', { passes: true, reasons: ['x'] }],
      ['decision:shared-new', { passes: true, reasons: ['x'] }],
      ['decision:solo-new', { passes: false, reasons: [] }],
      ['decision:solo-old', { passes: false, reasons: [] }],
      ['decision:explicit-old', { passes: false, reasons: [] }],
    ]);
    const ctx = tidyContext(entries, NOW, reach, new Set(['decision:explicit-old']));
    const trimmed = trimToBudget(ctx, 'decision', [], 2);
    expect(trimmed.map((p) => p.ref)).toEqual(['decision:solo-old', 'decision:solo-new', 'decision:explicit-old']);
    expect(trimmed[0].reason).toBe("over the budget of 2 open decisions: only me-111111's work, unchanged for 30d");
    // Proposals already removing entries count; merge targets are never trimmed.
    const merge: Proposal = { ref: 'decision:solo-old', action: 'merge', reason: 'same', superseded_by: 'decision:solo-new', merged_text: 'both' };
    expect(trimToBudget(ctx, 'decision', [merge], 2).map((p) => p.ref)).toEqual(['decision:explicit-old', 'decision:shared-old']);
  });

  it('accepts a guidance closure only for a file it was shown', () => {
    const ctx = tidyContext([entry('dup', 10)], NOW);
    ctx.guidance.set('decision:dup', [{ file: 'AGENTS.md', excerpt: 'x', score: 1 }]);
    const p = (file: string): Proposal => ({ ref: 'decision:dup', action: 'close_guidance', reason: 'already in AGENTS.md', evidence: file });
    expect(acceptProposals(ctx, [p('README.md')])).toEqual([]);
    expect(acceptProposals(ctx, [p('AGENTS.md')])).toHaveLength(1);
  });

  it('a status strip never blocks closing the same contract later', () => {
    const ctx = tidyContext([entry('C', 40, 'contract')], NOW);
    const strip: Proposal = { ref: 'contract:C', action: 'strip_status', reason: 'status', merged_text: 'shape' };
    const close: Proposal = { ref: 'contract:C', action: 'over_budget', reason: 'over' };
    expect(acceptProposals(ctx, [close], [strip])).toEqual([close]);
  });

  it('applies guidance closures, solo closures and status stripping', () => {
    const repo = setup();
    writeOps(repo, [
      { kind: 'decision', key: 'dup', data: { text: 'Never upgrade firmware via schedule.update' } },
      { kind: 'decision', key: 'mine', data: { text: 'My protocol' } },
      { kind: 'contract', key: 'FLAG', data: { spec: 'FLAG (default on). Pending rollout in PR 12.' } },
    ]);
    writeOps(
      repo,
      proposalOps(repo, [
        { ref: 'decision:dup', action: 'close_guidance', reason: 'already in host rules', evidence: 'host/AGENTS.md' },
        { ref: 'decision:mine', action: 'close_solo', reason: 'own experiment protocol' },
        { ref: 'contract:FLAG', action: 'strip_status', reason: 'status', merged_text: 'FLAG (default on). Pending rollout in PR 12.', status_text: '' },
      ]),
    );
    const plan = open(repo);
    expect(plan.get('decision:dup')).toMatchObject({ status: 'closed', data: { superseded_by: 'file:host/AGENTS.md' } });
    expect(plan.get('decision:mine')?.status).toBe('closed');
    expect(plan.get('contract:FLAG')?.data.spec).toBe('FLAG (default on).');
    expect(plan.get('note:status-flag')?.data.text).toBe('FLAG: Pending rollout in PR 12.');
    expect(String(plan.get('note:hivemind-tidy')?.data.text)).toContain("1 closed as one person's own work, 1 closed as already in the repo's guidance, 1 contracts had status moved");
  });
});

describe('session-start view', () => {
  const NOW = Date.UTC(2026, 11, 10, 12);
  let n = 0;
  const op = (p: Partial<Op> & Pick<Op, 'kind' | 'key'>): Op => ({ id: `v${++n}`, member: 'a-aaaaaa', lamport: n, ts: NOW - n * 60_000, type: 'upsert', data: {}, source: 'explicit', ...p });

  it('ranks contracts and decisions by the paths the agent works in', () => {
    expect(relevance(['edge/jetson/api/ooz'], ['edge/jetson/api/ooz/runner.py'])).toBe(4);
    expect(relevance(['edge/'], ['edge/jetson/api/ooz/runner.py'])).toBe(1);
    expect(relevance(['ml/'], ['edge/jetson'])).toBe(0);
    const ops = Array.from({ length: 12 }, (_, i) => op({ kind: 'decision', key: `d${i}`, data: { text: `decision ${i}`, areas: i === 11 ? ['ml/train'] : ['web/'] } }));
    const s = formatSummary(ops, { now: NOW, compact: true, maxChars: 8000, focus: ['ml/train/run.py'] });
    expect(s.split('\n').find((l) => l.startsWith('- decision'))).toBe('- decision 11');
  });

  it('shows few contracts whole rather than many cut short', () => {
    const spec = `${'x'.repeat(550)} END`;
    const ops = [...Array.from({ length: 20 }, (_, i) => op({ kind: 'contract', key: `c${i}`, data: { spec } })), op({ kind: 'task', key: 't', data: { title: 'T', status: 'doing' } })];
    const s = formatSummary(ops, { now: NOW, compact: true, maxChars: 8000 });
    const lines = s.split('\n').filter((l) => l.startsWith('- `c'));
    expect(lines.length).toBeLessThanOrEqual(8);
    expect(lines[0]).toContain('END');
    expect(s.length).toBeLessThanOrEqual(8000);
  });

  it("focus is the agent's directory and its member's open tasks", () => {
    const repo = setup();
    writeOps(repo, [{ kind: 'task', key: 'mine', data: { title: 'Mine', status: 'doing', owner: repo.memberId, areas: ['ml/train'] } }]);
    expect(sessionFocus(repo, readState(repo).ops, path.join(repo.root, 'edge/api'))).toEqual(['edge/api', 'ml/train']);
  });
});

describe('op-log compaction', () => {
  const DAY = 86_400_000;
  const NOW = Date.UTC(2026, 11, 10);
  let seq = 0;
  const op = (p: Partial<StoredOp> & Pick<Op, 'kind' | 'key' | 'lamport'>): StoredOp => ({
    id: `c${++seq}`,
    seq,
    member: 'a-aaaaaa',
    ts: NOW - 60 * DAY,
    type: 'upsert',
    data: {},
    source: 'inferred',
    evidence: 'a long quote',
    ...p,
  });
  const state = (ops: StoredOp[]): State => ({ seq: ops.length, ops, refs: {} });
  const view = (ops: Op[]) => [...reduce(ops).values()].filter((e) => e.status === 'open').map((e) => [e.kind, e.key, e.data]);

  it('keeps a tombstone for old closed entries, so a late older op cannot reopen them', () => {
    const ops = [
      op({ kind: 'decision', key: 'd', lamport: 1, data: { text: 'old rule' } }),
      op({ kind: 'decision', key: 'd', lamport: 2, data: { text: 'old rule v2' } }),
      op({ kind: 'decision', key: 'd', lamport: 3, type: 'close', data: { superseded_by: 'decision:e' } }),
    ];
    const r = compactState(state(ops), NOW, 30);
    expect(r.state.ops).toHaveLength(1);
    expect(r.state.ops[0]).toMatchObject({ type: 'close', lamport: 3, data: { superseded_by: 'decision:e' } });
    expect(r.state.ops[0].evidence).toBeUndefined();
    // An op written before the close but synced only now still ends closed; a newer one reopens.
    const late = op({ kind: 'decision', key: 'd', lamport: 2, member: 'b-bbbbbb', data: { text: 'late' } });
    expect(reduce([...r.state.ops, late]).get('decision:d')?.status).toBe('closed');
    const reopen = op({ kind: 'decision', key: 'd', lamport: 9, data: { text: 'back' } });
    expect(reduce([...r.state.ops, reopen]).get('decision:d')?.status).toBe('open');
  });

  it('collapses old done tasks, drops expired notes, keeps everything recent, and changes nothing visible', () => {
    const ops = [
      op({ kind: 'task', key: 't', lamport: 1, data: { title: 'T', status: 'doing', owner: 'a' } }),
      op({ kind: 'task', key: 't', lamport: 2, member: 'b-bbbbbb', data: { note: 'half' } }),
      op({ kind: 'task', key: 't', lamport: 3, data: { status: 'done' } }),
      op({ kind: 'note', key: 'n', lamport: 4, data: { text: 'old state' } }),
      op({ kind: 'task', key: 'live', lamport: 5, data: { title: 'Live', status: 'doing' } }),
      op({ kind: 'decision', key: 'recent', lamport: 6, ts: NOW - DAY, data: { text: 'r' } }),
      op({ kind: 'decision', key: 'recent', lamport: 7, ts: NOW - DAY, type: 'close', data: {} }),
    ];
    const r = compactState(state(ops), NOW, 30);
    expect(r.after).toBe(4); // t → 1, n → 0, live 1, recent 2 (closed but recent)
    expect(view(r.state.ops)).toEqual(view(ops).filter(([k]) => k !== 'note'));
    expect(reduce(r.state.ops).get('task:t')?.data).toEqual({ title: 'T', status: 'done', owner: 'a', note: 'half' });
    expect(r.state.lamport).toBe(7);
    expect(r.state.dropped).toHaveLength(r.dropped);
  });

  it('a compacted cache stays compact through rebuilds, and new writes order after everything', () => {
    const repo = setup();
    const old = Date.now() - 60 * DAY;
    writeOps(repo, [{ kind: 'decision', key: 'gone', data: { text: 'x' } }]);
    writeOps(repo, [{ type: 'close', kind: 'decision', key: 'gone' }]);
    // Age the ops in the cache, as if written two months ago.
    const s = readState(repo);
    writeState(repo, { ...s, ops: s.ops.map((o) => ({ ...o, ts: old })) });
    const r = compactRepo(repo);
    expect(r.after).toBeLessThan(r.before);
    const maxLamport = Math.max(...readState(repo).ops.map((o) => o.lamport));
    // Force every log file to be read again, as after a teammate rewrites their log.
    writeState(repo, { ...readState(repo), blobs: [], refs: {} });
    rebuild(repo);
    expect(readState(repo).ops).toHaveLength(r.after);
    const [w] = writeOps(repo, [{ kind: 'decision', key: 'next', data: { text: 'y' } }]);
    expect(w.lamport).toBeGreaterThan(maxLamport);
    // A lone tombstone leaves the entry out of the plan, the same as closed.
    expect(reduce(readState(repo).ops).get('decision:gone')?.status).not.toBe('open');
  });
});
