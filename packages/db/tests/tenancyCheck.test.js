'use strict';
// The static tenancy check (.github/scripts/tenancy-check.js) run on fixture trees: one case per
// rule, including the blind spots it used to have (A92, A8.10, R17).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.resolve(__dirname, '../../../.github/scripts/tenancy-check.js');
let dir;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenancy-check-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function run(files) {
  const tree = fs.mkdtempSync(path.join(dir, 'tree-')); // a fresh tree per run
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(tree, rel)), { recursive: true });
    fs.writeFileSync(path.join(tree, rel), body);
  }
  const r = spawnSync(process.execPath, [SCRIPT, tree], { encoding: 'utf8' });
  return { ok: r.status === 0, out: r.stdout };
}
const MIG = 'packages/db/migrations/1-x.js';
const SVC = 'services/demo/src/services/demo.service.js';
const BT = '`';

describe('migrations', () => {
  test('a TenantId table without RLS fails; addTenantRls passes', () => {
    const create = `await createTable(qi, ${BT}CREATE TABLE dbo.Foo (Id INT, TenantId INT NOT NULL)${BT});`;
    expect(run({ [MIG]: create }).out).toMatch(/dbo\.Foo gets TenantId \(CREATE TABLE\)/);
    expect(run({ [MIG]: `${create}\nawait addTenantRls(qi, 'dbo.Foo');` }).ok).toBe(true);
  });

  test('createTenantTable counts as RLS', () => {
    const src = `await createTenantTable(qi, 'dbo.Foo', ${BT}CREATE TABLE dbo.Foo (Id INT,\n  TenantId INT NOT NULL)${BT});`;
    expect(run({ [MIG]: src })).toEqual({ ok: true, out: expect.any(String) });
  });

  test('every CREATE TABLE in one literal is checked', () => {
    const src =
      `await run(qi, ${BT}CREATE TABLE dbo.A (Id INT, TenantId INT NOT NULL);\n` +
      `CREATE TABLE dbo.B (Id INT,\n  TenantId INT NOT NULL)${BT});\nawait addTenantRls(qi, 'dbo.A');`;
    const { ok, out } = run({ [MIG]: src });
    expect(ok).toBe(false);
    expect(out).toMatch(/dbo\.B gets TenantId/);
    expect(out).not.toMatch(/dbo\.A gets/);
  });

  test('ALTER TABLE ADD TenantId and queryInterface.createTable need RLS too', () => {
    const out = run({
      [MIG]:
        `await qi.sequelize.query(${BT}ALTER TABLE dbo.C ADD TenantId INT NULL${BT});\n` +
        `await queryInterface.createTable('D', { Id: {}, TenantId: { type: 'INT' } });`,
    }).out;
    expect(out).toMatch(/dbo\.C gets TenantId \(ALTER TABLE ADD\)/);
    expect(out).toMatch(/D gets TenantId \(queryInterface\.createTable\)/);
  });

  test('RLS calls in comments or only in down() do not count', () => {
    const create = `await createTable(qi, ${BT}CREATE TABLE dbo.Foo (Id INT, TenantId INT NOT NULL)${BT});`;
    expect(run({ [MIG]: `${create}\n// await addTenantRls(qi, 'dbo.Foo');` }).ok).toBe(false);
    const downOnly = `module.exports = { async up(qi) { ${create} },\n  async down(qi) { await addTenantRls(qi, 'dbo.Foo'); } };`;
    expect(run({ [MIG]: downOnly }).ok).toBe(false);
  });

  test('scripted column style, multi-column ADD and addColumn need RLS', () => {
    const out = run({
      [MIG]:
        `await run(qi, ${BT}CREATE TABLE [dbo].[E] ([Id] [int] NOT NULL, [TenantId] [int] NOT NULL)${BT});\n` +
        `await run(qi, ${BT}ALTER TABLE dbo.F ADD Note NVARCHAR(50) NULL, TenantId INT NULL;${BT});\n` +
        "await queryInterface.addColumn('G', 'TenantId', { type: 'INT' });\n" +
        "await queryInterface.createTable(TABLE, { Id: {}, TenantId: { type: 'INT' } });",
    }).out;
    expect(out).toMatch(/\[dbo\]\.\[E\] gets TenantId \(CREATE TABLE\)/);
    expect(out).toMatch(/dbo\.F gets TenantId \(ALTER TABLE ADD\)/);
    expect(out).toMatch(/G gets TenantId \(queryInterface\.addColumn\)/);
    expect(out).toMatch(/named by a variable/);
  });
});

describe('application code', () => {
  test.each([
    ['property', 'const t = req.body.tenantId;'],
    ['optional chaining', 'const t = req?.query?.tenantId;'],
    ['bracket', "const t = req.headers['x-tenant-id'];"],
    ['req.get', "const t = req.get('X-Tenant-Id');"],
    ['req.header', "const t = req.header('tenantId');"],
    ['destructuring', 'const { name,\n  tenantId } = req.body;'],
  ])('tenant from the request (%s) fails', (_, src) => {
    expect(run({ [SVC]: src }).out).toMatch(/tenant (taken|destructured) from the request/);
  });

  test('tenant from the principal passes', () => {
    expect(run({ [SVC]: 'const t = req.ctx.tenantId; const { tenantId } = req.principal;' }).ok).toBe(true);
  });

  test('setting Bypass outside packages/db fails, inside passes', () => {
    const src = 'await q("EXEC sp_set_session_context @key = N\'Bypass\', @value = 1;");';
    expect(run({ [SVC]: src }).out).toMatch(/RLS Bypass read or set outside packages\/db/);
    expect(run({ 'packages/db/src/context.js': src }).ok).toBe(true);
  });

  test('withSystemContext only in packages/db, jobs and platform code, or with a reviewed allow', () => {
    const src = "await withSystemContext('job:x', fn);";
    expect(run({ [SVC]: src }).out).toMatch(/withSystemContext outside/);
    expect(run({ 'services/demo/src/jobs/purge.js': "await withSystemContext('job:x', fn);" }).ok).toBe(true);
    expect(run({ 'services/backoffice/src/services/platform.service.js': src }).ok).toBe(true);
    expect(run({ [SVC]: `// tenancy-check: allow platform-only path\n${src}` }).ok).toBe(true);
  });

  test('a backtick in a comment does not hide SQL built with ${} later in the file', () => {
    const src = `// a ${BT} in a comment\nconst a = 1;\nawait sequelize.query(${BT}SELECT * FROM dbo.Foo WHERE Id = \${id}${BT});`;
    expect(run({ [SVC]: src }).out).toMatch(/:3: SQL built with \$\{\.\.\.\} interpolation/);
  });

  test('UPDATE [dbo].[T] with ${} is SQL', () => {
    const src = `q(${BT}UPDATE [dbo].[Foo] SET Name = '\${name}'${BT});`;
    expect(run({ [SVC]: src }).out).toMatch(/interpolation/);
  });

  test('+ concatenation with a value fails; two literals joined pass', () => {
    expect(run({ [SVC]: "const sql = 'SELECT * FROM dbo.Foo WHERE Id = ' + id;" }).out).toMatch(
      /\+ concatenation/,
    );
    expect(run({ [SVC]: "const sql = 'SELECT Id FROM dbo.Foo' +\n  ' WHERE Id = :id';" }).ok).toBe(true);
    expect(run({ [SVC]: "const sql = base + ' WHERE Id = ' + id;" }).out).toMatch(/\+ concatenation/);
  });

  test.each([
    ['cookies', 'const t = req.cookies.tenantId;'],
    ['request variable', 'const t = request.body.tenantId;'],
    ['tenant code', 'const t = req.query.tenantCode;'],
    ['nested destructuring', 'const { filter: { tenantId } } = req.query;'],
  ])('more request shapes (%s) fail', (_, src) => {
    expect(run({ [SVC]: src }).ok).toBe(false);
  });

  test('a clause fragment appended with += is SQL', () => {
    const src = `let sql = 'SELECT Id FROM dbo.Movie WHERE TenantId = :t';\nif (q) sql += ${BT} AND Title LIKE '%\${q}%'${BT};`;
    expect(run({ [SVC]: src }).out).toMatch(/:2: SQL built with \$\{\.\.\.\} interpolation/);
    expect(run({ [SVC]: "let sql = 'x';\nsql += ' AND Title = ' + q;" }).out).toMatch(
      /:2: SQL built with \+ concatenation/,
    );
  });

  test('a backtick inside a regex literal does not hide the SQL after it', () => {
    const src =
      "const strip = (s) => s.replace(/`/g, '');\n" +
      `const sql = ${BT}-- bookings\nSELECT * FROM dbo.Booking WHERE Id = \${id}${BT};`;
    expect(run({ [SVC]: src }).out).toMatch(/:2: SQL built with \$\{\.\.\.\} interpolation/);
  });

  test('a file the lexer cannot split is reported, not skipped', () => {
    expect(run({ [SVC]: 'const a = `never closed;\n' }).out).toMatch(/could not split this file/);
  });

  test('platform means backoffice platform code, not any file named platform*', () => {
    const src = "await withSystemContext('x', fn);";
    expect(run({ 'services/booking/src/services/platformFee.service.js': src }).ok).toBe(false);
    expect(run({ 'services/backoffice/src/routes/platform.routes.js': src }).ok).toBe(true);
  });

  test('withSystemContext under another name is still a reference', () => {
    expect(run({ [SVC]: "const { withSystemContext: sys } = require('@cbp/db');" }).out).toMatch(
      /withSystemContext outside/,
    );
    expect(run({ [SVC]: "throw new Error('use withSystemContext here');" }).ok).toBe(true); // a string, not code
  });

  test("jobs need a 'job:' reason", () => {
    const J = 'services/demo/src/jobs/x.js';
    expect(run({ [J]: "await withSystemContext('platform:x', fn);" }).out).toMatch(/needs a 'job:…' reason/);
    expect(
      run({
        [J]: "const { withSystemContext } = require('@cbp/db');\nawait withSystemContext(`job:${n}`, fn);",
      }).ok,
    ).toBe(true);
  });

  test('operator scripts are scanned too', () => {
    expect(run({ 'services/demo/scripts/tool.js': 'const t = req.body.tenantId;' }).ok).toBe(false);
  });

  test('the allow marker counts only in a comment', () => {
    expect(run({ [SVC]: "log('tenancy-check: allow x'); await withSystemContext('x', fn);" }).ok).toBe(false);
  });

  test('skipTenantCheck needs a reason and platform code', () => {
    expect(run({ [SVC]: 'Foo.findAll({ skipTenantCheck: true });' }).out).toMatch(/must carry a reason/);
    expect(run({ [SVC]: "Foo.findAll({ skipTenantCheck: 'platform:list' });" }).out).toMatch(
      /only allowed in platform/,
    );
    expect(
      run({
        'services/backoffice/src/services/platform.service.js':
          "Foo.findAll({ skipTenantCheck: 'platform:list' });",
      }).ok,
    ).toBe(true);
  });
});
