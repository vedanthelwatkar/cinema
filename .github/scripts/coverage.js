#!/usr/bin/env node
'use strict';
// Runs each workspace's unit suite with coverage (Jest; Vitest for workspaces that use it, e.g.
// apps/admin) and enforces .github/coverage-thresholds.json.
// A8.8: a workspace with no coverage summary or a missing figure FAILS, unless the thresholds file
// marks it `"empty": true` (no source yet); a workspace marked empty that does have figures fails
// too, so the mark is removed (and the thresholds enforced) as soon as code lands.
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
// Tested by its own CI step until it has a source to measure (Week 5).
const UNLISTED = new Set(['apps/web']);
const rows = [];
let failed = false;

// A workspace nobody listed would never be tested here: fail instead of skipping it silently.
const listed = new Set(Object.keys(thresholds));
for (const group of JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).workspaces || []) {
  const parent = group.replace(/\/\*$/, '');
  if (!fs.existsSync(path.join(root, parent))) continue;
  for (const dir of fs.readdirSync(path.join(root, parent))) {
    const ws = `${parent}/${dir}`;
    if (!fs.existsSync(path.join(root, ws, 'package.json')) || listed.has(ws) || UNLISTED.has(ws)) continue;
    failed = true;
    console.log(`::error::${ws} is not in the coverage thresholds file`);
    rows.push([ws, 'not in the thresholds file', '', '', '']);
  }
}

/** The bin file of an installed test runner, as seen from the workspace. */
function runnerFile(ws, name) {
  const manifest = require.resolve(`${name}/package.json`, { paths: [path.join(root, ws)] });
  const { bin } = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  return path.join(path.dirname(manifest), typeof bin === 'string' ? bin : bin[name]);
}

for (const [ws, min] of Object.entries(thresholds)) {
  if (ws.startsWith('_')) continue;
  if (!fs.existsSync(path.join(root, ws, 'package.json'))) continue;
  const out = path.join(process.env.COVERAGE_DIR || path.join(root, 'coverage'), ws);
  const pkg = JSON.parse(fs.readFileSync(path.join(root, ws, 'package.json'), 'utf8'));
  const usesVitest = Boolean({ ...pkg.dependencies, ...pkg.devDependencies }.vitest);
  const empty = min.empty === true;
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
        ...(empty ? ['--passWithNoTests'] : []),
        '--coverage',
        '--coverageReporters=json-summary',
        '--coverageReporters=lcov',
        `--coverageDirectory=${out}`,
      ];
  // The installed runner's own file, run by this Node: nothing is ever downloaded (A99), and it works
  // on Windows, where npx is a .cmd file that can't be started without a shell.
  const run = spawnSync(process.execPath, [runnerFile(ws, args[0]), ...args.slice(1)], {
    cwd: path.join(root, ws),
    stdio: 'inherit',
  });
  if (run.status !== 0) {
    failed = true;
    rows.push([ws, 'tests failed', '', '', '']);
    continue;
  }
  const file = path.join(out, 'coverage-summary.json');
  const total = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).total : null;
  const measured = keys.some((k) => typeof total?.[k]?.pct === 'number');
  if (empty) {
    if (measured) {
      failed = true;
      console.log(`::error::${ws} is marked "empty" but now has source: remove the mark`);
      rows.push([ws, 'marked empty but has source', '', '', '']);
    } else rows.push([ws, 'empty (no source yet)', '', '', '']);
    continue;
  }
  const cells = keys.map((k) => {
    const pct = total?.[k]?.pct;
    if (typeof pct !== 'number') {
      failed = true;
      console.log(`::error::${ws} has no ${k} coverage figure (no summary written?)`);
      return '❌ n/a';
    }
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
