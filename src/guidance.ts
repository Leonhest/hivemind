import fs from 'node:fs';
import path from 'node:path';
import { tryGit, type Repo } from './git.js';

/**
 * Agent guidance already in the repo: AGENTS.md, CLAUDE.md, skills, READMEs and reference pages.
 * Every agent reads those anyway, so a decision that repeats one is noise in the plan. This finds,
 * for a plan entry, the few guidance paragraphs most likely to say the same thing, for tidy's
 * model to judge.
 */

const GUIDANCE = /(^|\/)(AGENTS|CLAUDE|README|REFERENCE)\.md$|(^|\/)SKILL\.md$|(^|\/)reference\/[^/]+\.md$/i;
const MAX_FILES = 800;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_CHUNK = 500;

const STOP = new Set(
  'about above after again against also always another because been before being below between both cannot could does doing down during each every from further have having here into itself just more most must never only other over same should some such than that their them then there these they this those through under until very were what when where which while will with within without would your yours keep instead each used uses using make makes made like need needs only first'.split(' '),
);

const words = (text: string) => (text.toLowerCase().match(/[a-z0-9_]{4,}/g) ?? []).filter((w) => !STOP.has(w));

export interface Paragraph {
  file: string;
  text: string;
  words: Set<string>;
}

export interface GuidanceIndex {
  paragraphs: Paragraph[];
  idf: Map<string, number>;
}

/**
 * Small pieces of a guidance file: paragraphs, split further at bullets, table rows and headings,
 * so a match means "says the same rule", not "is about the same topic". Code blocks are skipped.
 */
export function chunks(text: string): string[] {
  const out: string[] = [];
  const body = text.replace(/```[\s\S]*?```/g, '');
  for (const block of body.split(/\n\s*\n/)) {
    let cur = '';
    for (const line of block.split('\n')) {
      const starts = /^\s{0,3}([-*+]|\d+\.|\||#)/.test(line);
      if ((starts && cur) || cur.length + line.length > MAX_CHUNK) {
        out.push(cur);
        cur = '';
      }
      cur = cur ? `${cur}\n${line}` : line;
    }
    if (cur) out.push(cur);
  }
  return out.map((c) => c.trim().slice(0, MAX_CHUNK)).filter((c) => c.length >= 40 && !/^#+\s/.test(c) || c.length >= 120);
}

export function guidanceFiles(repo: Repo): string[] {
  const listed = tryGit(repo.root, ['ls-files']) ?? '';
  return listed.split('\n').filter((f) => GUIDANCE.test(f) && !f.includes('node_modules/')).slice(0, MAX_FILES);
}

export function buildGuidanceIndex(repo: Repo): GuidanceIndex {
  const paragraphs: Paragraph[] = [];
  const seen = new Set<string>();
  for (const file of guidanceFiles(repo)) {
    let text: string;
    try {
      const full = path.join(repo.root, file);
      if (fs.statSync(full).size > MAX_FILE_BYTES) continue;
      text = fs.readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    for (const p of chunks(text)) {
      // Mirrored skill folders hold the same paragraphs twice; keep the first copy.
      if (seen.has(p)) continue;
      seen.add(p);
      paragraphs.push({ file, text: p, words: new Set(words(p)) });
    }
  }
  const df = new Map<string, number>();
  for (const p of paragraphs) for (const w of p.words) df.set(w, (df.get(w) ?? 0) + 1);
  const idf = new Map([...df].map(([w, n]) => [w, Math.log(paragraphs.length / n)]));
  return { paragraphs, idf };
}

export interface GuidanceMatch {
  file: string;
  excerpt: string;
  score: number;
}

/**
 * The guidance paragraphs sharing the most distinctive words with `text`. Only strong overlaps
 * are returned (several shared rare words), so most entries get none.
 */
export function guidanceFor(index: GuidanceIndex, text: string, max = 2): GuidanceMatch[] {
  const mine = new Set(words(text));
  if (mine.size < 3) return [];
  const total = [...mine].reduce((n, w) => n + (index.idf.get(w) ?? 0), 0);
  const scored: GuidanceMatch[] = [];
  for (const p of index.paragraphs) {
    let score = 0;
    let shared = 0;
    for (const w of mine) {
      if (p.words.has(w)) {
        score += index.idf.get(w) ?? 0;
        shared++;
      }
    }
    // Much of the entry's information content, carried by at least 4 shared words.
    if (shared >= 4 && score >= total * 0.35) scored.push({ file: p.file, excerpt: p.text, score });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, max);
}
