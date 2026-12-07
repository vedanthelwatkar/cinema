'use strict';
// Sequelize 6 does not substitute a named replacement written straight after a minus sign
// (`DATEADD(SECOND, -:n, …)` reaches SQL Server as `-:n` → "Incorrect syntax near ':'").
// Unit tests with a fake DB never see it, so this scan keeps it out of every source file.
// Write `0 - :n` instead.
const fs = require('node:fs');
const path = require('node:path');
const { Sequelize } = require('sequelize');
const { injectReplacements } = require('sequelize/lib/utils/sql');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const DIRS = ['packages', 'services'].map((d) => path.join(ROOT, d));

function* sources(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'tests' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* sources(p);
    else if (e.name.endsWith('.js')) yield p;
  }
}

test('Sequelize leaves `-:name` unreplaced (the reason for this guard)', () => {
  const dialect = new Sequelize('d', 'u', 'p', { dialect: 'mssql', logging: false }).dialect;
  expect(injectReplacements('SELECT -:n, 0 - :n', dialect, { n: 5 })).toBe('SELECT -:n, 0 - 5');
});

test('no SQL in the source writes a replacement straight after a minus sign', () => {
  const hits = [];
  for (const dir of DIRS)
    for (const file of sources(dir))
      fs.readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          if (/-:[A-Za-z_]/.test(line)) hits.push(`${path.relative(ROOT, file)}:${i + 1}`);
        });
  expect(hits).toEqual([]);
});
