'use strict';
// `npm run dev`: all five API services together, each output line prefixed with the service name.
// Ctrl-C stops them all. One service: npm run dev:booking (dev:backoffice, ...).
const path = require('node:path');
const readline = require('node:readline');
const { spawn } = require('node:child_process');

const SERVICES = ['booking', 'backoffice', 'inventory', 'reporting', 'partner'];
const root = path.resolve(__dirname, '..');

let failed = false;
const children = SERVICES.map((name) => {
  // Node directly, not npm: the same command as the services' own dev script, and no shell or
  // npm.cmd in between that could outlive Ctrl-C on Windows.
  const child = spawn(process.execPath, ['--watch', '--env-file-if-exists=.env', 'src/server.js'], {
    cwd: path.join(root, 'services', name),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const stream of [child.stdout, child.stderr])
    readline.createInterface({ input: stream }).on('line', (line) => console.log(`[${name}] ${line}`));
  child.on('error', (err) => console.log(`[${name}] could not start: ${err.message}`));
  child.on('exit', (code) => {
    if (code) failed = true;
    console.log(`[${name}] stopped`);
  });
  return child;
});

// Ctrl-C reaches the children by itself (same console); this only keeps us alive until they are done.
process.on('SIGINT', () => {});
process.on('SIGTERM', () => children.forEach((c) => c.kill('SIGTERM')));
process.on('exit', () => {
  if (failed) process.exitCode = 1;
});
