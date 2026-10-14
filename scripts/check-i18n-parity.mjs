#!/usr/bin/env node
/**
 * i18n key-parity validator.
 *
 * Treats `en.json` as the source of truth within every `locales/` directory it
 * finds and verifies that each sibling locale file (ar.json, es.json, he.json, …)
 * has EXACTLY the same set of (deeply-nested) keys.
 *
 *   - Missing keys  -> a locale is missing a translation that exists in English.
 *   - Extra keys    -> a locale has a stale/typo key that English no longer has.
 *
 * Exits non-zero (1) if any locale drifts from the base, so it can be wired into
 * the pre-commit hook to block commits that would introduce translation gaps.
 *
 * No external dependencies — pure Node ESM.
 */

import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = process.cwd();
const BASE_LOCALE = 'en';

/** Recursively collect every directory named `locales` under `dir`. */
function findLocalesDirs(dir, acc = []) {
  const SKIP = new Set(['node_modules', '.git', '.next', 'dist', 'build', 'coverage']);
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || SKIP.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.name === 'locales') acc.push(full);
    else findLocalesDirs(full, acc);
  }
  return acc;
}

/** Flatten a nested object into a sorted array of dot-paths: { a: { b: 1 } } -> ['a.b']. */
function flattenKeys(obj, prefix = '', acc = []) {
  for (const [key, value] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      flattenKeys(value, path, acc);
    } else {
      acc.push(path);
    }
  }
  return acc;
}

function loadJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    return { __parseError: err.message };
  }
}

let hadError = false;
const localesDirs = findLocalesDirs(ROOT);

if (localesDirs.length === 0) {
  console.log('i18n parity: no locales/ directories found — nothing to check.');
  process.exit(0);
}

for (const dir of localesDirs) {
  const rel = relative(ROOT, dir) || '.';
  const basePath = join(dir, `${BASE_LOCALE}.json`);

  if (!existsSync(basePath)) {
    console.error(`✗ ${rel}: missing base locale "${BASE_LOCALE}.json" — cannot verify parity.`);
    hadError = true;
    continue;
  }

  const base = loadJson(basePath);
  if (base.__parseError) {
    console.error(`✗ ${rel}/${BASE_LOCALE}.json: invalid JSON — ${base.__parseError}`);
    hadError = true;
    continue;
  }

  const baseKeys = new Set(flattenKeys(base));

  const localeFiles = readdirSync(dir)
    .filter((f) => f.endsWith('.json') && f !== `${BASE_LOCALE}.json`)
    .filter((f) => statSync(join(dir, f)).isFile());

  if (localeFiles.length === 0) {
    console.log(`• ${rel}: only base locale present — ${baseKeys.size} keys, nothing to compare.`);
    continue;
  }

  for (const file of localeFiles) {
    const locale = loadJson(join(dir, file));
    if (locale.__parseError) {
      console.error(`✗ ${rel}/${file}: invalid JSON — ${locale.__parseError}`);
      hadError = true;
      continue;
    }

    const localeKeys = new Set(flattenKeys(locale));
    const missing = [...baseKeys].filter((k) => !localeKeys.has(k));
    const extra = [...localeKeys].filter((k) => !baseKeys.has(k));

    if (missing.length === 0 && extra.length === 0) {
      console.log(`✓ ${rel}/${file}: in parity with ${BASE_LOCALE}.json (${baseKeys.size} keys).`);
      continue;
    }

    hadError = true;
    console.error(`✗ ${rel}/${file}: key parity mismatch vs ${BASE_LOCALE}.json`);
    if (missing.length) {
      console.error(`    Missing ${missing.length} key(s): ${missing.join(', ')}`);
    }
    if (extra.length) {
      console.error(`    Extra ${extra.length} key(s): ${extra.join(', ')}`);
    }
  }
}

if (hadError) {
  console.error(
    '\ni18n parity check FAILED — resolve the key differences above before committing.'
  );
  process.exit(1);
}

console.log('\ni18n parity check passed.');
process.exit(0);
