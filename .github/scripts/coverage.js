#!/usr/bin/env node
'use strict';
// Runs each workspace's unit suite with coverage (Jest; Vitest for workspaces that use it, e.g.
// apps/admin) and enforces .github/coverage-thresholds.json.
// A workspace with no source files yet (coverage "Unknown") passes with a notice.
// Writes a markdown summary to $GITHUB_STEP_SUMMARY when present.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = process.cwd();
const thresholds = JSON.parse(
  fs.readFileSync(
    process.env.COVERAGE_THRESHOLDS || path.join(root, '.github/coverage-thresholds.json'),
    'utf8',
  ),
);
const keys = ['lines', 'statements', 'functions', 'branches'];
const rows = [];
let failed = false;

for (const [ws, min] of Object.entries(thresholds)) {
  if (ws.startsWith('_')) continue;
  if (!fs.existsSync(path.join(root, ws, 'package.json'))) continue;
  const out = path.join(process.env.COVERAGE_DIR || path.join(root, 'coverage'), ws);
  const pkg = JSON.parse(fs.readFileSync(path.join(root, ws, 'package.json'), 'utf8'));
  const usesVitest = Boolean({ ...pkg.dependencies, ...pkg.devDependencies }.vitest);
  const args = usesVitest
    ? [
        'vitest',
        'run',
        '--coverage.enabled',
        '--coverage.reporter=json-summary',
        '--coverage.reporter=lcov',
        `--coverage.reportsDirectory=${out}`,
      ]
    : [
        'jest',
        '--ci',
        '--silent',
        '--passWithNoTests',
        '--coverage',
        '--coverageReporters=json-summary',
        '--coverageReporters=lcov',
        `--coverageDirectory=${out}`,
      ];
  const run = spawnSync('npx', args, { cwd: path.join(root, ws), stdio: 'inherit' });
  if (run.status !== 0) {
    failed = true;
    rows.push([ws, 'tests failed', '', '', '']);
    continue;
  }
  const file = path.join(out, 'coverage-summary.json');
  const total = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).total : null;
  const cells = keys.map((k) => {
    const pct = total?.[k]?.pct;
    if (typeof pct !== 'number') return 'n/a';
    const ok = pct >= min[k];
    if (!ok) {
      failed = true;
      console.log(`::error::${ws} ${k} coverage ${pct}% is below ${min[k]}%`);
    }
    return `${ok ? '✅' : '❌'} ${pct}% (min ${min[k]})`;
  });
  rows.push([ws, ...cells]);
}

const md = [
  '| Workspace | Lines | Statements | Functions | Branches |',
  '|---|---|---|---|---|',
  ...rows.map((r) => `| ${r.join(' | ')} |`),
].join('\n');
console.log(md);
if (process.env.GITHUB_STEP_SUMMARY)
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Unit test coverage\n\n${md}\n`);
process.exit(failed ? 1 : 0);
