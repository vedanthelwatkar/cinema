'use strict';
// Path of the bash that runs our .sh scripts. On Windows a plain "bash" can be WSL's
// (C:\Windows\System32\bash.exe), which is another system with its own Node and paths, so we take
// the one that comes with Git for Windows, found from git itself. Elsewhere "bash" is right.
//   node scripts/bash.js <script.sh> [args]   runs a script with it
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

function bashPath() {
  if (process.platform !== 'win32') return 'bash';
  // <Git>/mingw64/libexec/git-core → <Git>/bin/bash.exe
  let dir = path.resolve(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim());
  for (;;) {
    const exe = path.join(dir, 'bin', 'bash.exe');
    if (fs.existsSync(exe)) return exe;
    const up = path.dirname(dir);
    if (up === dir) throw new Error('Git Bash not found: install Git for Windows (it includes bash).');
    dir = up;
  }
}

module.exports = { bashPath };

if (require.main === module) {
  const run = spawnSync(bashPath(), process.argv.slice(2), { stdio: 'inherit' });
  if (run.error) console.error(run.error.message);
  process.exit(run.status ?? 1);
}
