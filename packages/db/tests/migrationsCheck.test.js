'use strict';
// F12: .github/scripts/migrations-check.sh fails when a migration already on master is changed,
// renamed or deleted, and passes a new one. Run against a throwaway git repository.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { bashPath } = require('../../../scripts/bash');

const SCRIPT = path.resolve(__dirname, '..', '..', '..', '.github', 'scripts', 'migrations-check.sh');
const M = 'packages/db/migrations';
let dir;
const git = (...args) =>
  execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'core.hooksPath=/dev/null', ...args],
    {
      cwd: dir,
      stdio: 'pipe',
    },
  ).toString();
const write = (f, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
  fs.writeFileSync(path.join(dir, f), text);
};
const check = (env = {}) =>
  spawnSync(bashPath(), [SCRIPT, 'master', 'HEAD'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, MIGRATION_HELPERS_OK: '', ...env },
  });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-check-'));
  git('init', '-q', '-b', 'master');
  write(`${M}/202601010000-a.js`, 'module.exports = { up() {} };\n');
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  git('checkout', '-q', '-b', 'feature');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

test('a new migration (and other files) pass', () => {
  write(`${M}/202601020000-b.js`, 'module.exports = { up() {} };\n');
  write('README.md', 'x\n');
  git('add', '.');
  git('commit', '-q', '-m', 'add');
  expect(check().status).toBe(0);
});

test.each([
  ['changed', () => write(`${M}/202601010000-a.js`, 'module.exports = { up() { return 1; } };\n')],
  ['deleted', () => fs.rmSync(path.join(dir, `${M}/202601010000-a.js`))],
  ['renamed', () => git('mv', `${M}/202601010000-a.js`, `${M}/202601010000-a2.js`)],
])('a migration on master %s fails', (_name, change) => {
  change();
  git('add', '-A');
  git('commit', '-q', '-m', 'edit');
  const r = check();
  expect(r.status).toBe(1);
  expect(r.stdout).toContain('202601010000-a.js');
});

test('a migration added on the branch may still be edited before it merges', () => {
  write(`${M}/202601020000-b.js`, 'v1\n');
  git('add', '.');
  git('commit', '-q', '-m', 'add');
  write(`${M}/202601020000-b.js`, 'v2\n');
  git('add', '.');
  git('commit', '-q', '-m', 'edit new');
  expect(check().status).toBe(0);
});

test('an unknown base fails', () => {
  expect(spawnSync(bashPath(), [SCRIPT, 'nope', 'HEAD'], { cwd: dir }).status).toBe(1);
});

test('histories with no common base fail; they are never reported as clean', () => {
  git('checkout', '-q', '--orphan', 'unrelated');
  git('commit', '-q', '-m', 'no shared history');
  expect(check().status).toBe(1);
});

test.each(['migrationHelpers.js', 'migrationRls.js'])(
  'N11: changing %s fails unless the PR says so',
  (file) => {
    write(`packages/db/src/${file}`, 'module.exports = {};\n');
    git('add', '.');
    git('commit', '-q', '-m', 'helpers');
    const r = check();
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(file);
    expect(check({ MIGRATION_HELPERS_OK: 'false' }).status).toBe(1);
    expect(check({ MIGRATION_HELPERS_OK: 'true' }).status).toBe(0);
  },
);
