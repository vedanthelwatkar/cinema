'use strict';
// Proves the lint rule that bans string-built SQL fires (docs/database.md → Querying rules #4).
// ESLint runs in a child process: its flat-config loader uses dynamic import(), which Jest's VM
// does not support.
const path = require('node:path');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..', '..', '..');
const eslintBin = path.join(root, 'node_modules', 'eslint', 'bin', 'eslint.js');

function lint(file) {
  const code = fs.readFileSync(path.join(__dirname, 'fixtures', file), 'utf8');
  const res = spawnSync(
    process.execPath,
    [eslintBin, '--format', 'json', '--stdin', '--stdin-filename', 'packages/db/src/fixture.js'],
    { cwd: root, input: code, encoding: 'utf8' },
  );
  const [result] = JSON.parse(res.stdout);
  return result.messages.filter((m) => m.ruleId === 'no-restricted-syntax');
}

describe('no string-built SQL lint rule', () => {
  test('fires on template literals with expressions, concatenation and tagged templates', () => {
    const lines = lint('bad-sql.js').map((m) => m.line);
    expect(lines.sort((a, b) => a - b)).toEqual([5, 6, 7, 8, 9]);
  });

  test('allows replacements/bind and static SQL', () => {
    expect(lint('good-sql.js')).toEqual([]);
  });
});
