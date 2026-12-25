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
  test('outside production an unreachable database skips the check', async () => {
    withDb(async () => {
      throw new Error('ECONNREFUSED');
    });
    await expect(assertCollation({ strict: true })).rejects.toThrow('ECONNREFUSED');
    await expect(assertCollation({ strict: false })).resolves.toBeUndefined();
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
    [{ u: 'cbp_app', o: 0, w: 1 }, { u: 'cbp_system', o: 0, w: 1 }, 1],
    [{ u: 'cbp_app', o: 0, w: 0 }, { u: 'cbp_system', o: 0, w: 1 }, 1],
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

  describe('D105: production waits for the database instead of starting without its checks', () => {
    const {
      ConnectionRefusedError,
      ConnectionAcquireTimeoutError,
      AccessDeniedError,
      DatabaseError,
    } = require('sequelize');
    const good = pool({ u: 'cbp_app', o: 0 });
    const failing = (err, times) => {
      let left = times;
      return { query: async (sql) => (left-- > 0 ? Promise.reject(err) : good.query(sql)) };
    };
    const refused = new ConnectionRefusedError(new Error('ECONNREFUSED'));
    const denied = new AccessDeniedError(new Error('Login failed for user'));

    test('not up yet: tries again until it answers', async () => {
      const wait = jest.fn(async () => {});
      state.set(failing(refused, 7), logger);
      await expect(assertDatabase({ strict: true, wait })).resolves.toBeUndefined();
      expect(wait).toHaveBeenCalledTimes(7);
      expect(logger.warn).toHaveBeenCalledWith('waiting for the database', expect.anything());
    });
    test('a silent server (no connection in time) is waited for too, and a long wait becomes an error', async () => {
      state.set(failing(new ConnectionAcquireTimeoutError(new Error('timeout')), 13), logger);
      await expect(assertDatabase({ strict: true, wait: async () => {} })).resolves.toBeUndefined();
      expect(logger.warn).toHaveBeenCalledTimes(13); // 12 waits, and the trace flag
      expect(logger.error).toHaveBeenCalledTimes(1);
    });
    test('a wrong password stops the boot after a few tries', async () => {
      const wait = jest.fn(async () => {});
      state.set(failing(denied, Infinity), logger);
      await expect(assertDatabase({ strict: true, wait })).rejects.toThrow(/refused the login/);
      expect(wait).toHaveBeenCalledTimes(3);
    });
    test('a login refused only while the database recovers still starts', async () => {
      state.set(failing(denied, 2), logger);
      await expect(assertDatabase({ strict: true, wait: async () => {} })).resolves.toBeUndefined();
    });
    test('any other failure of the checks stops the boot at once', async () => {
      const wait = jest.fn(async () => {});
      state.set(failing(new DatabaseError(new Error('permission denied')), Infinity), logger);
      await expect(assertDatabase({ strict: true, wait })).rejects.toThrow('permission denied');
      expect(wait).not.toHaveBeenCalled();
    });
    test('elsewhere the service starts without the checks', async () => {
      state.set(failing(denied, Infinity), logger);
      await expect(assertDatabase({ strict: false })).resolves.toBeUndefined();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/skipped/), expect.anything());
    });
  });
});
