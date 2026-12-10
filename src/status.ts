/**
 * Contracts are shapes, not status. "PR 66829 merged and is pending fleet release", "live in
 * v0.8.26", "local commit abc1234, not pushed" describe where the work stands, which changes
 * daily and belongs in the notebook. A contract keeps only what a teammate builds against.
 */

const STATUS =
  /\b(?:PR\s*#?\d+|pull request|merged|merges|(?:is|remains|still) pending|pending (?:fleet |a |the )?(?:release|rollout|deploy\w*|merge|review|publication)|roll(?:ed)?[- ]?out|deployed|not deployed|undeployed|is live (?:in|on|since) (?:v\d|the fleet|all|prod)|live (?:in|since) v\d|live on (?:the )?fleet|live fleet|fleet[- ]wide in|shipped|ships in|unreleased|released in|release candidate|local commit|unpushed|not (?:yet )?pushed|pushed to|on (?:the )?(?:unpushed )?branch|as of|on develop|in develop|on main|commit [0-9a-f]{7,}|merge [0-9a-f]{7,}|at [0-9a-f]{7,}|not (?:yet )?(?:merged|deployed|live|released))\b/i;

/** Names a teammate builds against: env vars, flags, routes, code, defaults. */
const SHAPE = /`[^`]+`|\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b|(?:^|\s)--?[a-z][\w-]+|\/[a-z][\w-]*\/|\b[\w-]+\/[\w<>{}.-]+\/|\b[Dd]efaults? (?:to|is)\b|\b[a-z]+_[a-z_]+\b/;

/** A leading status clause: "PR 65602 at dce877650: …", "After PR 66833 merges, …", "As of 6f2ece536, …". */
const STATUS_PREFIX =
  /^((?:(?:after|once|since|as of|from|with|on develop as of)\s+)?(?:PR\s*#?\d+|commit\s+[0-9a-f]{7,}|merge\s+[0-9a-f]{7,}|[0-9a-f]{7,40}|v\d+\.\d+\.\d+|the merge of [^,:]{1,60})[^:,.]{0,60})[:,]\s+/i;

function sentences(text: string): string[] {
  return text.split(/(?<=[.!?])\s+(?=[A-Z`(])/).map((s) => s.trim()).filter(Boolean);
}

export interface SplitSpec {
  /** The spec with status removed. */
  shape: string;
  /** What was removed, for the notebook ('' when nothing). */
  status: string;
}

/**
 * Moves status out of a spec without losing shape: whole sentences that are only status, and
 * leading status clauses. A sentence that mixes status with names others build against stays
 * (tidy's model pass rewrites those).
 */
export function splitStatus(spec: string): SplitSpec {
  const keep: string[] = [];
  const moved: string[] = [];
  for (let s of sentences(spec)) {
    const prefix = s.match(STATUS_PREFIX);
    if (prefix && prefix[0].length < s.length) {
      moved.push(prefix[1].trim());
      s = s.slice(prefix[0].length);
      // "a listed frame …" → "A listed frame …", but never touch an identifier.
      if (/^[a-z]+\s/.test(s)) s = s.charAt(0).toUpperCase() + s.slice(1);
    }
    if (STATUS.test(s) && !SHAPE.test(s)) moved.push(s);
    else keep.push(s);
  }
  // Never empty a spec: a contract that is all status is for tidy to judge.
  if (!keep.length) return { shape: spec, status: '' };
  return { shape: keep.join(' '), status: moved.join(' ') };
}

/** The notebook key that holds a contract's status. */
export const statusNoteKey = (contractKey: string) =>
  `status-${contractKey.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60)}`;
