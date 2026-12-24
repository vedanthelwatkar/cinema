'use strict';
// Safety rules of the high-privilege database scripts (scripts/db/guards.js): scratch-db.js drops
// databases as an admin login, and the integration suite rewrites its database (A95, A104).
const {
  scratchDbProblems,
  encryptOption,
  integrationDbProblem,
  testTaxRatesProblems,
} = require('../../../scripts/db/guards');
const { loginBatches } = require('../../../scripts/db/loginBatches');

const ENV = {
  DB_HOST: 'localhost',
  DB_ADMIN_USER: 'sa',
  DB_ADMIN_PASSWORD: 'x',
  DB_PASSWORD: 'a',
  DB_MIGRATION_PASSWORD: 'm',
};

describe('scratch-db', () => {
  test.each(['cbp_pipe', 'cbp_test_pipe', 'mine_scratch'])('%s on localhost is allowed', (name) => {
    expect(scratchDbProblems('drop', name, ENV)).toEqual([]);
    expect(scratchDbProblems('create', name, ENV)).toEqual([]);
  });

  test.each(['cbp', 'cbp_test', 'master', 'pipe', '_pipe', 'cbp_pipe; DROP', 'cbp_pipe_x', ''])(
    'refuses %p (not a disposable name)',
    (name) => {
      expect(scratchDbProblems('drop', name, ENV).join()).toMatch(/_pipe or _scratch/);
    },
  );

  test.each(['db.example.com', '10.0.0.5', 'sql-prod'])('refuses host %s unless allowed', (host) => {
    expect(scratchDbProblems('drop', 'cbp_pipe', { ...ENV, DB_HOST: host }).join()).toMatch(
      /not this machine/,
    );
    expect(
      scratchDbProblems('drop', 'cbp_pipe', { ...ENV, DB_HOST: host, SCRATCH_DB_ALLOW_REMOTE: 'true' }),
    ).toEqual([]);
  });

  test.each(['127.0.0.1', '::1', 'LOCALHOST'])('loopback %s is this machine', (host) => {
    expect(scratchDbProblems('drop', 'cbp_pipe', { ...ENV, DB_HOST: host })).toEqual([]);
  });

  test('create needs the login passwords; an unknown action is refused', () => {
    const { DB_PASSWORD, ...noApp } = ENV;
    expect(DB_PASSWORD).toBeDefined();
    expect(scratchDbProblems('create', 'cbp_pipe', noApp)).toEqual(['DB_PASSWORD is not set']);
    expect(scratchDbProblems('drop', 'cbp_pipe', noApp)).toEqual([]);
    expect(scratchDbProblems('truncate', 'cbp_pipe', ENV)).toEqual([
      'action must be create, drop or check-restore',
    ]);
    expect(scratchDbProblems('drop', 'cbp_pipe', { DB_HOST: 'localhost' })).toEqual([
      'DB_ADMIN_USER is not set',
      'DB_ADMIN_PASSWORD is not set',
    ]);
  });

  test('the login script becomes plain T-SQL: no sqlcmd lines or variables, passwords filled in', () => {
    const sql = loginBatches('cbp_pipe', { ...ENV, DB_PASSWORD: "a'b" });
    for (const batch of sql) expect(batch).not.toMatch(/^:|^GO$|\$\(/m);
    expect(sql.join('\n')).toContain("CREATE LOGIN cbp_app WITH PASSWORD = N'a''b'");
    // Without its password the placeholder stays, so the script itself refuses to create the login.
    expect(sql.join('\n')).toContain("(N'cbp_system', N'<strong-password-system>')");
    expect(loginBatches('cbp_pipe', { ...ENV, DB_SYSTEM_PASSWORD: 's' }).join('\n')).not.toMatch(
      /<strong-password-[a-z]+>/,
    );
  });

  test('TLS is on unless DB_ENCRYPT is false', () => {
    expect(encryptOption({})).toBe(true);
    expect(encryptOption({ DB_ENCRYPT: 'true' })).toBe(true);
    expect(encryptOption({ DB_ENCRYPT: 'false' })).toBe(false);
    expect(encryptOption({ DB_ENCRYPT: 'FALSE' })).toBe(false);
  });
});

describe('integration database name', () => {
  test.each(['cbp_test', 'cbp_pipe', 'x_scratch', 'Test_Db', 'cbp_test_pipe'])('%s is allowed', (DB_NAME) => {
    expect(integrationDbProblem({ DB_NAME })).toBeNull();
  });

  test.each(['cbp', 'cinema_prod', 'cbp_latest', 'cinema_pipeline', 'contest_prod', '', undefined])(
    '%p is refused unless allowed',
    (DB_NAME) => {
      expect(integrationDbProblem({ DB_NAME })).toMatch(/does not look like a test database/);
      expect(integrationDbProblem({ DB_NAME, INTEGRATION_ALLOW_ANY_DB: 'true' })).toBeNull();
    },
  );
});

describe('made-up tax rates', () => {
  const dev = { NODE_ENV: 'development', DB_HOST: 'localhost' };
  test('development and test on this machine are allowed', () => {
    expect(testTaxRatesProblems(dev)).toEqual([]);
    expect(testTaxRatesProblems({ ...dev, NODE_ENV: 'test', DB_HOST: '127.0.0.1' })).toEqual([]);
  });

  test.each(['production', '', undefined, 'staging', 'Development'])('refuses NODE_ENV %p', (NODE_ENV) => {
    expect(testTaxRatesProblems({ ...dev, NODE_ENV }).join()).toMatch(/NODE_ENV/);
  });

  test.each(['sql-prod', '10.0.0.5', '', undefined])('refuses host %p', (DB_HOST) => {
    expect(testTaxRatesProblems({ ...dev, DB_HOST }).join()).toMatch(/not this machine/);
  });
});
