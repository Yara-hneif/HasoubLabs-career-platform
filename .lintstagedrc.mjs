// lint-staged configuration.
//
// Runs ONLY on staged files. Any non-zero exit from a command below aborts the
// commit (lint-staged propagates the failure as exit code 1). Formatters mutate
// files and lint-staged automatically re-stages what they touch, so cleaned-up
// code is included in the same commit.
//
// Ordering within an array matters: eslint --fix first (lint + autofix + unused
// import removal), then prettier (final formatting pass). Both must pass.

/** @type {import('lint-staged').Configuration} */
export default {
  // TypeScript source: lint (blocking) + autofix + format, THEN a full-project
  // type check. The function entry returns a string so lint-staged does NOT
  // append filenames — tsc cannot be scoped to individual files without losing
  // cross-file type information, so we run a whole-project `--noEmit` pass.
  // --max-warnings=0 means ESLint warnings also fail the commit.
  '**/*.{ts,tsx}': ['eslint --fix --max-warnings=0', 'prettier --write', () => 'tsc --noEmit'],
  '**/*.{js,jsx,mjs,cjs}': ['eslint --fix --max-warnings=0', 'prettier --write'],

  // Data / docs files: format only (no type or lint semantics).
  '**/*.{json,md,mdx,yml,yaml,css,scss,html}': ['prettier --write'],

  // Localization files: enforce key parity across locales when any locale JSON
  // changes. The script itself exits non-zero on missing/extra keys.
  '**/locales/**/*.json': ['prettier --write', () => 'node scripts/check-i18n-parity.mjs'],
};
