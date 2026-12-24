'use strict';
// A script that hashed a password (platform:create-admin) used to print its result and never exit.
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('a process waits for its running hash, then exits by itself', () => {
  const pool = path.join(__dirname, '..', 'src', 'auth', 'hashPool.js');
  const code = `const p = require(${JSON.stringify(pool)});
    p.hashOnPool('x', 4).then((h) => p.compareOnPool('x', h)).then((ok) => console.log('ok', ok));`;
  const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', timeout: 20_000 });
  expect(r.stdout.trim()).toBe('ok true');
  expect(r.signal).toBeNull();
  expect(r.status).toBe(0);
}, 30_000);
