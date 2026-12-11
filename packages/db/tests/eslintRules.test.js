'use strict';
// The repo's ESLint guard rules (eslint.config.js) on sample code: SQL built from strings anywhere
// in source, guard bypasses (scope()/scope(null), hooks, truncate, dynamic literal) (A93).
const path = require('node:path');
const { Linter } = require('eslint');

const root = path.resolve(__dirname, '../../..');
const config = require(path.join(root, 'eslint.config.js'));
const linter = new Linter({ cwd: root });
async function messages(code, file = 'services/demo/src/services/demo.service.js') {
  return linter
    .verify(`'use strict';\n${code}\n`, config, { filename: path.join(root, file) })
    .map((m) => m.message);
}

test.each([
  ['scope(null)', 'M.scope(null);', /drops the default scope/],
  ['scope()', 'M.scope();', /drops the default scope/],
  ['hooks variable', 'M.findAll({ hooks: x });', /`hooks` other than true/],
  ["quoted 'hooks': false", "M.findAll({ 'hooks': false });", /`hooks` other than true/],
  ['truncate', 'M.destroy({ where: {}, truncate: true });', /`truncate` deletes/],
  ['dynamic literal', 'db.literal(x);', /literal\(\) only with a constant/],
  ['SQL template in a variable', 'const sql = `SELECT * FROM T WHERE Id = ${id}`;', /template literals/],
  ['SQL concatenation in a variable', "const sql = 'DELETE FROM T WHERE Id = ' + id;", /concatenation/],
  ['unscoped', 'M.unscoped();', /unscoped bypass/],
  ['scope(undefined)', 'M.scope(undefined);', /drops the default scope/],
  ['scope(false)', 'M.scope(false);', /drops the default scope/],
  ["scope('')", "M.scope('');", /drops the default scope/],
  ['scope([])', 'M.scope([]);', /drops the default scope/],
  ['hooks shorthand', 'const hooks = false; M.update({}, { where: {}, hooks });', /`hooks` other than true/],
  ['truncate shorthand', 'M.destroy({ truncate });', /`truncate` deletes/],
  ['Model.truncate()', 'M.truncate();', /Model\.truncate\(\)/],
  ['bare literal()', 'literal(x);', /literal\(\) only with a constant/],
  [
    'clause appended with +=',
    'let sql = "SELECT 1"; sql += ` AND Title LIKE \'%${q}%\'`;',
    /template literals|appending/,
  ],
  ['clause concatenated', "const w = ' AND Title = ' + q;", /concatenation/],
  ['value appended with +=', "let where = ''; where += ' AND Id = ' + id;", /appending/],
  ['SQL template passed to a helper', 'run(qi, `SELECT * FROM T WHERE Id = ${id}`);', /template literals/],
  ['SQL concatenation passed to a helper', "exec('UPDATE T SET A = ' + v);", /concatenation/],
])('flags %s', async (_, code, re) => {
  expect((await messages(code)).join('\n')).toMatch(re);
});

test.each([
  ['scope with a name', "M.scope('withSecrets');"],
  ['hooks: true', 'M.findAll({ hooks: true });'],
  ['truncate: false', 'M.destroy({ where: { Id: 1 }, truncate: false });'],
  ['prose template', 'const m = `Set the name to ${n}`;'],
  ['constant literal', "db.literal('CURRENT_TIMESTAMP');"],
  ['static SQL pieces joined', "const sql = 'SELECT Id FROM T' + ' WHERE Id = :id';"],
  ['template without SQL', 'const s = `hello ${name}`;'],
])('allows %s', async (_, code) => {
  expect(
    (await messages(code)).filter((m) => !/is not defined|assigned a value but never used/.test(m)),
  ).toEqual([]);
});

test('tests may build SQL from fixed table names', async () => {
  const msgs = await messages(
    'const q = `SELECT COUNT(*) FROM ${table}`;',
    'packages/db/tests/sample.test.js',
  );
  expect(msgs.filter((m) => /template literals/.test(m))).toEqual([]);
});
