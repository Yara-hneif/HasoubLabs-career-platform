#!/usr/bin/env node
/**
 * Documentation & metadata freshness check.
 *
 * Two responsibilities:
 *   1. README Table-of-Contents integrity (BLOCKING): every numbered "## N. Title"
 *      section in README.md must have a matching entry in the Table of Contents,
 *      and vice-versa. A drifting TOC fails the commit.
 *   2. Docs-staleness heuristic (WARNING only): if source files under apps/ or
 *      packages/ are staged but no doc file (README.md, docs/**, *.md) is staged,
 *      emit a reminder. This never blocks — it nudges.
 *
 * Pure Node ESM, no external dependencies.
 */

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { execSync } from 'node:child_process';

const ROOT = process.cwd();
const README = join(ROOT, 'README.md');

let blocking = false;

/* ---------- 1. README TOC integrity (blocking) ---------- */

function slugify(title) {
  // GitHub-style anchor slug: lowercase, strip punctuation (but NOT spaces or
  // hyphens), then convert each run of whitespace to a single hyphen. This
  // preserves the double hyphen GitHub emits where punctuation sat between two
  // spaced words, e.g. "Documentation & Steering" -> "documentation--steering".
  return title
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .replace(/\s/g, '-');
}

if (existsSync(README)) {
  const md = readFileSync(README, 'utf8');
  const lines = md.split(/\r?\n/);

  // Collect numbered section headings: "## 1. Project Overview"
  const headings = [];
  const headingRe = /^##\s+(\d+)\.\s+(.+?)\s*$/;
  for (const line of lines) {
    const m = line.match(headingRe);
    if (m) headings.push({ num: m[1], title: m[2].trim() });
  }

  // Collect TOC entries: "1. [Project Overview](#1-project-overview)"
  const tocEntries = [];
  const tocRe = /^\s*\d+\.\s+\[(.+?)\]\(#(.+?)\)\s*$/;
  for (const line of lines) {
    const m = line.match(tocRe);
    if (m) tocEntries.push({ title: m[1].trim(), anchor: m[2].trim() });
  }

  if (headings.length === 0) {
    console.log('docs: README has no numbered "## N." sections — skipping TOC integrity check.');
  } else if (tocEntries.length === 0) {
    console.error('✗ docs: README has numbered sections but no detectable Table of Contents.');
    blocking = true;
  } else {
    const tocTitles = new Set(tocEntries.map((e) => e.title));
    const headingTitles = new Set(headings.map((h) => h.title));

    const missingInToc = headings.filter((h) => !tocTitles.has(h.title));
    const staleInToc = tocEntries.filter((e) => !headingTitles.has(e.title));
    const badAnchors = tocEntries.filter((e) => {
      const match = headings.find((h) => h.title === e.title);
      return match && e.anchor !== `${match.num}-${slugify(match.title)}`;
    });

    if (missingInToc.length || staleInToc.length || badAnchors.length) {
      blocking = true;
      console.error('✗ docs: README Table of Contents is out of sync with the headings.');
      if (missingInToc.length) {
        console.error(
          `    Sections missing from TOC: ${missingInToc.map((h) => `"${h.num}. ${h.title}"`).join(', ')}`
        );
      }
      if (staleInToc.length) {
        console.error(
          `    TOC entries with no matching heading: ${staleInToc.map((e) => `"${e.title}"`).join(', ')}`
        );
      }
      if (badAnchors.length) {
        console.error(
          `    TOC entries with wrong anchor: ${badAnchors.map((e) => `"${e.title}" -> #${e.anchor}`).join(', ')}`
        );
      }
    } else {
      console.log(`✓ docs: README TOC in sync (${headings.length} sections).`);
    }
  }
} else {
  console.log('docs: no README.md at repo root — skipping TOC integrity check.');
}

/* ---------- 2. Docs-staleness heuristic (warning only) ---------- */

function stagedFiles() {
  try {
    const out = execSync('git diff --cached --name-only --diff-filter=ACMR', {
      encoding: 'utf8',
    });
    return out.split(/\r?\n/).filter(Boolean);
  } catch {
    return [];
  }
}

const staged = stagedFiles();
if (staged.length > 0) {
  const sourceChanged = staged.some((f) => /^(apps|packages)\/.+\.(ts|tsx|js|jsx|py)$/.test(f));
  const docsChanged = staged.some(
    (f) => f === 'README.md' || f.startsWith('docs/') || f.endsWith('.md')
  );
  if (sourceChanged && !docsChanged) {
    console.warn(
      '\n⚠ docs: source files changed but no documentation (README.md / docs/**/*.md) was updated.\n' +
        '  If this change affects public APIs or behavior, consider updating docs. (warning only — not blocking)'
    );
  }
}

if (blocking) {
  console.error('\nDocumentation check FAILED — fix the README TOC before committing.');
  process.exit(1);
}

console.log('\nDocumentation check passed.');
process.exit(0);
