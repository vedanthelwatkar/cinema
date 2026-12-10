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
