'use strict';
const state = require('../src/state');
const { collationProblem, assertCollation } = require('../src/collation');

describe('A4.3: database collation', () => {
  test.each([
    ['Latin1_General_100_CI_AS', null],
    ['Latin1_General_CI_AS', null],
    ['SQL_Latin1_General_CP1_CI_AS', /SQL_\* collation/],
    ['', /unknown/],
  ])('%s', (c, problem) => {
    if (problem) expect(collationProblem(c)).toMatch(problem);
    else expect(collationProblem(c)).toBeNull();
  });

  const logger = { warn: jest.fn(), info: jest.fn(), error: jest.fn() };
  const withDb = (query) => state.set({ query }, logger);
  afterEach(() => {
    state.set(null, null);
    jest.clearAllMocks();
  });

  test('a SQL_* collation stops a production boot', async () => {
    withDb(async () => [{ c: 'SQL_Latin1_General_CP1_CI_AS' }]);
    await expect(assertCollation({ strict: true })).rejects.toThrow(/Latin1_General_100_CI_AS/);
  });
  test('elsewhere it is a warning', async () => {
    withDb(async () => [{ c: 'SQL_Latin1_General_CP1_CI_AS' }]);
    await expect(assertCollation({ strict: false })).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/SQL_\* collation/));
  });
  test('an unreachable database never blocks the boot', async () => {
    withDb(async () => {
      throw new Error('ECONNREFUSED');
    });
    await expect(assertCollation({ strict: true })).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/skipped/), expect.anything());
  });
});

describe('boot login check (A4.1, D51)', () => {
  const { identityProblems, assertDatabase } = require('../src/collation');
  const logger = { warn: jest.fn(), info: jest.fn(), error: jest.fn() };
  const fine = [{ c: 'Latin1_General_100_CI_AS' }];
  const pool = (who) => ({
    query: async (sql) => (/Collation/.test(sql) ? fine : [who]),
  });
  afterEach(() => {
    state.set(null, null);
    jest.clearAllMocks();
  });

  test.each([
    [{ u: 'cbp_app', o: 0 }, null, 0],
    [{ u: 'cbp_app', o: 0 }, { u: 'cbp_system', o: 0 }, 0],
    [{ u: 'cbp_system', o: 0 }, null, 1],
    [{ u: 'cbp_migrator', o: 0 }, null, 1],
    [{ u: 'dbo', o: 1 }, null, 1],
    [{ u: 'someone', o: 1 }, null, 1],
    [{ u: 'cbp_app', o: 0 }, { u: 'cbp_app', o: 0 }, 1],
  ])('app %o, system %o: %i problem(s)', (app, system, n) => {
    expect(identityProblems(app, system)).toHaveLength(n);
  });

  test('a bypass-capable app login stops a production boot', async () => {
    state.set(pool({ u: 'dbo', o: 1 }), logger);
    await expect(assertDatabase({ strict: true })).rejects.toThrow(/cbp_app/);
  });
  test('a system pool on the wrong login stops a production boot', async () => {
    state.set(pool({ u: 'cbp_app', o: 0 }), logger, pool({ u: 'cbp_migrator', o: 0 }));
    await expect(assertDatabase({ strict: true })).rejects.toThrow(/cbp_system/);
  });
  test('elsewhere it is a warning, and the right logins pass', async () => {
    state.set(pool({ u: 'dbo', o: 1 }), logger);
    await expect(assertDatabase({ strict: false })).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/Bypass/));
    state.set(pool({ u: 'cbp_app', o: 0 }), logger, pool({ u: 'cbp_system', o: 0 }));
    await expect(assertDatabase({ strict: true })).resolves.toBeUndefined();
  });
});
