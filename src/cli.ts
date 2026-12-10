import { formatSummary } from './core/format.js';
import { daemonPid, ensureDaemon, pushOwnRef, readSyncStatus, runDaemon } from './daemon.js';
import { findRepo, FETCH_REFSPEC, gitAsync, isEnabled, setEnabled, LOCAL_PREFIX, readRefs, REMOTE_PREFIX } from './git.js';
import { readVisibility } from './visibility.js';
import { runHook } from './hook.js';
import { KINDS, type Kind } from './core/types.js';
import { readState, rebuild, touchActivity, writeOps } from './store.js';

const USAGE = `hivemind — a shared, live plan for teams of coding agents

  hivemind install      set up hooks + MCP for Claude Code (once per machine)
  hivemind uninstall    remove them
  hivemind status       show sync state for the current repo
  hivemind open         live dashboard in your browser
  hivemind review       check the plan for contradictions (uses your claude/codex login)
  hivemind tidy         find finished, duplicate and outdated entries (--apply to clean up;
                        also runs automatically once a day on large plans)
  hivemind compact      shrink the local plan cache: drop history of entries finished 14+ days
                        ago (--dry-run, --days=N; also runs daily in the background)
  hivemind doctor       check that everything is wired up
  hivemind disable      turn hivemind off for this clone (enable to turn it back on)
  hivemind plan         print the shared plan for the current repo
  hivemind sync         push + fetch right now
  hivemind add <kind> <key> <text> [--breaking]
                        add to the plan yourself (goal, task, contract, decision, question)

internal: hook <agent> <event> | mcp | daemon | extract <agent> <session> <transcript>`;

function requireRepo() {
  const repo = findRepo(process.cwd());
  if (!repo) {
    console.error('Not inside a git repository with an "origin" remote; hivemind is inactive here.');
    process.exit(1);
  }
  return repo;
}

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);
  switch (cmd) {
    case 'hook':
      return runHook(args[0] ?? 'claude', args[1] ?? '');
    case 'mcp':
      return (await import('./mcp.js')).runMcp();
    case 'extract': {
      const [agent, session, transcript, mode] = args;
      const repo = requireRepo();
      return (await import('./extract.js')).runExtract(repo, agent, session, transcript, mode);
    }
    case 'daemon':
      return runDaemon(requireRepo());
    case 'install':
      return (await import('./install.js')).install(args);
    case 'uninstall':
      return (await import('./install.js')).uninstall(args);
    case 'plan': {
      const repo = requireRepo();
      console.log(formatSummary(rebuild(repo).ops));
      return;
    }
    case 'sync': {
      const repo = requireRepo();
      const pushed = await pushOwnRef(repo);
      await gitAsync(repo.root, ['fetch', '-q', '--no-tags', 'origin', FETCH_REFSPEC]);
      const state = rebuild(repo);
      console.log(`synced: ${state.ops.length} ops${pushed === 'pushed' ? ' (your updates pushed)' : ''}`);
      return;
    }
    case 'add': {
      // Humans can edit the plan too: hivemind add <kind> <key> <text> [--breaking]
      const breaking = args.includes('--breaking');
      const [kind, key, ...rest] = args.filter((a) => a !== '--breaking');
      const textArg = rest.join(' ');
      if (!KINDS.includes(kind as Kind) || !key || !textArg) {
        console.error(`usage: hivemind add <${KINDS.join('|')}> <key> <text> [--breaking]`);
        process.exit(1);
      }
      const field = { goal: 'text', decision: 'text', question: 'text', contract: 'spec', task: 'title', note: 'text' }[kind as Kind];
      const data: Record<string, unknown> = { [field]: textArg };
      if (kind === 'contract') data.breaking = breaking;
      if (kind === 'task') data.status = 'todo';
      const repo = requireRepo();
      writeOps(repo, [{ kind: kind as Kind, key, data }]);
      ensureDaemon(repo);
      touchActivity(repo);
      console.log(`added ${kind} "${key}"; syncing to teammates`);
      return;
    }
    case 'review': {
      const { reviewPlan, formatConflicts } = await import('./review.js');
      const repo = requireRepo();
      rebuild(repo);
      console.log('Checking the plan for contradictions…');
      console.log(formatConflicts(await reviewPlan(repo)));
      return;
    }
    case 'tidy': {
      const { proposeTidy, proposalOps, formatProposals, budgetSummary } = await import('./tidy.js');
      const repo = requireRepo();
      rebuild(repo);
      const apply = args.includes('--apply');
      const max = Number(args.find((a) => a.startsWith('--max='))?.slice(6) ?? 300);
      console.log('Looking for finished, duplicate and outdated entries…');
      const proposals = (await proposeTidy(repo)).slice(0, max);
      console.log(formatProposals(proposals));
      console.log(`\n${budgetSummary(repo, proposals)}`);
      if (!proposals.length) return;
      if (!apply) {
        console.log(`\nDry run. Apply these ${proposals.length} changes with: hivemind tidy --apply`);
        return;
      }
      writeOps(repo, proposalOps(repo, proposals));
      ensureDaemon(repo);
      touchActivity(repo);
      console.log(`\nApplied ${proposals.length} changes; syncing to teammates.`);
      return;
    }
    case 'compact': {
      const { compactRepo, COMPACT_DAYS } = await import('./compact.js');
      const repo = requireRepo();
      rebuild(repo);
      const dryRun = args.includes('--dry-run');
      const days = Number(args.find((a) => a.startsWith('--days='))?.slice(7) ?? COMPACT_DAYS);
      const r = compactRepo(repo, { days, dryRun });
      const kb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;
      console.log(`${dryRun ? 'Would compact' : 'Compacted'} the local plan cache: ${r.before} → ${r.after} ops, ${kb(r.bytesBefore)} → ${kb(r.bytesAfter)}. Logs in git are unchanged.`);
      return;
    }
    case 'repair': {
      const { recoverOwnLog } = await import('./store.js');
      const repo = requireRepo();
      const n = recoverOwnLog(repo);
      console.log(n ? `Restored ${n} entries that an older hivemind version dropped from your log; syncing.` : 'Your log is complete; nothing to repair.');
      if (n) ensureDaemon(repo);
      return;
    }
    case 'open':
      return (await import('./dashboard.js')).runDashboard(requireRepo(), args);
    case 'doctor':
      return (await import('./doctor.js')).runDoctor();
    case 'disable':
    case 'enable': {
      const repo = findRepo(process.cwd(), { includeDisabled: true });
      if (!repo) {
        console.error('Not inside a git repository with an "origin" remote.');
        process.exit(1);
      }
      setEnabled(repo, cmd === 'enable');
      if (cmd === 'disable') {
        const pid = daemonPid(repo);
        if (pid) process.kill(pid, 'SIGTERM');
        console.log(`hivemind is off for this clone (${repo.root}). Nothing is read or shared here until you run: hivemind enable`);
      } else console.log(`hivemind is on for this clone (${repo.root}).`);
      return;
    }
    case 'status': {
      const repo = findRepo(process.cwd(), { includeDisabled: true });
      if (repo && !isEnabled(repo.root)) {
        console.log(`hivemind is disabled for this clone (${repo.root}). Turn it back on with: hivemind enable`);
        return;
      }
      if (!repo) requireRepo();
      if (!repo) return;
      const state = readState(repo);
      const members = new Set(Object.keys(readRefs(repo)).map((r) => r.replace(REMOTE_PREFIX, '').replace(LOCAL_PREFIX, '')));
      const pid = daemonPid(repo);
      const sync = readSyncStatus(repo);
      const ago = (ts?: number) => (ts ? `${Math.round((Date.now() - ts) / 1000)}s ago` : 'never');
      const vis = readVisibility(repo)?.public;
      const visibility = vis ? '\nvisible: PUBLIC repo, so the plan is publicly readable (turn off here with: hivemind disable)' : vis === false ? '\nvisible: private (repo members only)' : '';
      const err = sync.lastErrorAt && sync.lastErrorAt > (sync.lastFetch ?? 0) ? `\nerror:   ${sync.lastError}` : '';
      console.log(`repo:    ${repo.root}
you:     ${repo.memberId}
members: ${[...members].join(', ') || '(none yet)'}
ops:     ${state.ops.length}
daemon:  ${pid ? `running (pid ${pid})` : 'stopped (starts automatically with your agent)'}
synced:  fetched ${ago(sync.lastFetch)}, pushed ${ago(sync.lastPush)}${err}${visibility}`);
      return;
    }
    case 'start': // undocumented helper for tests
      ensureDaemon(requireRepo());
      return;
    default:
      console.log(USAGE);
      if (cmd && cmd !== 'help' && cmd !== '--help') process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err?.message ?? err);
  process.exit(1);
});
