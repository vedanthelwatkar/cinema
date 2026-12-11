'use strict';
// Runs on `npm install` (root "prepare" script): points git at the repo's hook folder, so the
// commit and push checks are on in every clone without a manual step. The folder is found, not
// named: it is the dot-folder at the root that holds githooks/pre-commit. Does nothing outside a
// git checkout (a tarball install) and never fails the install.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
try {
  if (!fs.existsSync(path.join(root, '.git'))) process.exit(0);
  const dirs = fs
    .readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith('.') && d.name !== '.git')
    .map((d) => path.posix.join(d.name, 'githooks'))
    .filter((p) => fs.existsSync(path.join(root, p, 'pre-commit')));
  if (!dirs.length) process.exit(0);
  // Exactly one: a second folder with hooks (a planted .aaa/githooks) must not be picked silently.
  if (dirs.length > 1) {
    console.warn(`More than one hook folder (${dirs.join(', ')}): hooks not changed. Remove the extra one.`);
    process.exit(0);
  }
  const [dir] = dirs;
  const current = (() => {
    try {
      return execFileSync('git', ['config', '--local', 'core.hooksPath'], { cwd: root }).toString().trim();
    } catch {
      return '';
    }
  })();
  if (current === dir) process.exit(0);
  execFileSync('git', ['config', '--local', 'core.hooksPath', dir], { cwd: root });
  console.log(`git hooks enabled (core.hooksPath = ${dir})`);
} catch (err) {
  console.warn(
    `Could not enable the git hooks: ${err.message}. Set core.hooksPath to the hook folder by hand.`,
  );
}
