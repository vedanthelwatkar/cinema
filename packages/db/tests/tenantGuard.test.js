'use strict';
// The tenant hook is a programming-error tripwire: it must throw before any SQL is sent.
const { Sequelize } = require('sequelize');
const { namespace } = require('../src/cls');
const { defineModels } = require('../src/models');
const { withTenant, TenantGuardError } = require('../src/tenantGuard');

const sequelize = new Sequelize('db', 'u', 'p', { dialect: 'mssql', logging: false });
const models = defineModels(sequelize);

/** Simulate being inside withTransaction/withSystemContext without a database. */
function inScope(scope, fn) {
  return namespace.run(() => {
    const t = { id: 'fake' };
    namespace.set('transaction', t);
    namespace.set('dbScope', { ...scope, transaction: t });
    return fn();
  });
}

const run = (model, hook, ...args) => model.runHooks(hook, ...args);

describe('tenant guard hooks', () => {
  test('find without TenantId throws (even inside a transaction)', async () => {
    await inScope({ tenantId: 1, system: false }, async () => {
      await expect(run(models.User, 'beforeFind', { where: { Id: 5 } })).rejects.toThrow(TenantGuardError);
      await expect(run(models.User, 'beforeFind', {})).rejects.toThrow(/where lacks TenantId/);
    });
  });

  test('find outside any transaction throws, even with TenantId', async () => {
    await expect(run(models.User, 'beforeFind', { where: { TenantId: 1 } })).rejects.toThrow(
      /no active withTransaction/,
    );
  });

  test.each([
    ['beforeCount', 'count'],
    ['beforeBulkUpdate', 'update'],
    ['beforeBulkDestroy', 'destroy'],
  ])('%s without TenantId throws', async (hook) => {
    await inScope({ tenantId: 1, system: false }, async () => {
      await expect(run(models.Role, hook, { where: { Id: 1 } })).rejects.toThrow(TenantGuardError);
    });
  });

  test('withTenant(ctx, where) passes', async () => {
    await inScope({ tenantId: 7, system: false }, async () => {
      await expect(
        run(models.User, 'beforeFind', { where: withTenant({ tenantId: 7 }, { Id: 5 }) }),
      ).resolves.toBeUndefined();
    });
  });

  test('TenantId of another tenant than the transaction throws', async () => {
    await inScope({ tenantId: 7, system: false }, async () => {
      await expect(run(models.User, 'beforeFind', { where: { TenantId: 8 } })).rejects.toThrow(
        /does not match/,
      );
    });
  });

  test('Tenant model is guarded on Id', async () => {
    await inScope({ tenantId: 7, system: false }, async () => {
      await expect(run(models.Tenant, 'beforeFind', { where: { Code: 'x' } })).rejects.toThrow(
        /where lacks Id/,
      );
      await expect(run(models.Tenant, 'beforeFind', { where: { Id: 7 } })).resolves.toBeUndefined();
    });
  });

  test('skipTenantCheck needs a reason and still needs a transaction', async () => {
    await expect(run(models.User, 'beforeFind', { skipTenantCheck: 'platform:list' })).rejects.toThrow(
      /no active/,
    );
    await inScope({ tenantId: null, system: true }, async () => {
      await expect(
        run(models.User, 'beforeFind', { skipTenantCheck: 'platform:list' }),
      ).resolves.toBeUndefined();
      await expect(run(models.User, 'beforeFind', { skipTenantCheck: '  ' })).rejects.toThrow(
        TenantGuardError,
      );
      // Only `undefined` means "no skip": every other non-string or blank value is refused.
      for (const bad of ['', true, null, false, 0, {}])
        await expect(run(models.User, 'beforeFind', { skipTenantCheck: bad })).rejects.toThrow(
          /needs a reason/,
        );
    });
    await inScope({ tenantId: 7, system: false }, async () => {
      await expect(run(models.User, 'beforeFind', null)).rejects.toThrow(/where lacks TenantId/);
    });
  });

  test('create: TenantId must match the transaction tenant; any under system context', async () => {
    await inScope({ tenantId: 3, system: false }, async () => {
      await expect(
        run(models.Role, 'beforeCreate', models.Role.build({ TenantId: 4, Name: 'x' }), {}),
      ).rejects.toThrow(/does not match/);
      await expect(
        run(models.Role, 'beforeCreate', models.Role.build({ TenantId: 3, Name: 'x' }), {}),
      ).resolves.toBeUndefined();
    });
    await expect(
      run(models.Role, 'beforeCreate', models.Role.build({ TenantId: 3, Name: 'x' }), {}),
    ).rejects.toThrow(/no active/);
    await inScope({ tenantId: null, system: true }, async () => {
      await expect(
        run(models.Role, 'beforeCreate', models.Role.build({ TenantId: 4, Name: 'x' }), {}),
      ).resolves.toBeUndefined();
    });
  });

  test('withTenant requires ctx.tenantId', () => {
    expect(() => withTenant({}, {})).toThrow(TenantGuardError);
    expect(withTenant({ tenantId: 2 }, { Id: 1, TenantId: 99 })).toEqual({ Id: 1, TenantId: 2 });
  });

  test('defaultScope excludes secret columns', () => {
    expect(models.User.options.defaultScope).toEqual({ attributes: { exclude: ['PasswordHash'] } });
    expect(models.RefreshToken.options.defaultScope).toEqual({ attributes: { exclude: ['TokenHash'] } });
  });

  test('R14: a model that brings its own defaultScope still excludes its secret columns', () => {
    const { defineModel } = require('../src/defineModel');
    const { DataTypes } = require('sequelize');
    const M = defineModel(
      sequelize,
      'R14Model',
      {
        Id: { type: DataTypes.INTEGER, primaryKey: true },
        ApiKeyHash: DataTypes.STRING,
        IsActive: DataTypes.BOOLEAN,
      },
      { defaultScope: { where: { IsActive: true } } },
    );
    expect(M.options.defaultScope).toEqual({
      where: { IsActive: true },
      attributes: { exclude: ['ApiKeyHash'] },
    });
  });

  test('R15: a bulk update may not move rows to another tenant, not even under the system context', async () => {
    const opts = (TenantId) => ({ where: { TenantId: 7, Id: 1 }, attributes: { TenantId, Name: 'x' } });
    await inScope({ tenantId: 7, system: false }, async () => {
      await expect(run(models.Role, 'beforeBulkUpdate', opts(8))).rejects.toThrow(/TenantId/);
      await expect(run(models.Role, 'beforeBulkUpdate', opts(7))).resolves.toBeUndefined();
      await expect(
        run(models.Role, 'beforeBulkUpdate', { where: { TenantId: 7 }, attributes: { Name: 'x' } }),
      ).resolves.toBeUndefined();
    });
    await inScope({ tenantId: null, system: true }, async () => {
      await expect(
        run(models.Role, 'beforeBulkUpdate', { ...opts(8), skipTenantCheck: 'test' }),
      ).rejects.toThrow(/TenantId/);
    });
  });
});

describe('tenant guard hardening (tenancy audit)', () => {
  test('a saved row may not move to another tenant, not even under the system context', async () => {
    const row = () => {
      const r = models.Role.build({ Id: 1, TenantId: 7, Name: 'x' }, { isNewRecord: false, raw: true });
      r.set('TenantId', 8);
      return r;
    };
    await inScope({ tenantId: null, system: true }, async () => {
      await expect(run(models.Role, 'beforeUpdate', row(), {})).rejects.toThrow(/cannot be changed/);
      const rename = models.Role.build({ Id: 1, TenantId: 7, Name: 'x' }, { isNewRecord: false, raw: true });
      rename.set('Name', 'y');
      await expect(run(models.Role, 'beforeUpdate', rename, {})).resolves.toBeUndefined();
    });
  });

  test('a transaction other than the scope’s own is rejected', async () => {
    await inScope({ tenantId: 7, system: false }, async () => {
      await expect(
        run(models.User, 'beforeFind', { where: { TenantId: 7 }, transaction: { id: 'other' } }),
      ).rejects.toThrow(/not the one opened/);
    });
  });

  test('skipTenantCheck is refused inside a tenant scope', async () => {
    await inScope({ tenantId: 7, system: false }, async () => {
      await expect(run(models.User, 'beforeFind', { skipTenantCheck: 'x' })).rejects.toThrow(
        /outside withSystemContext/,
      );
    });
  });

  test('upsert is guarded', async () => {
    await expect(run(models.TenantSetting, 'beforeUpsert', { TenantId: 1 }, {})).rejects.toThrow(/no active/);
    await inScope({ tenantId: 1, system: false }, async () => {
      await expect(run(models.TenantSetting, 'beforeUpsert', { TenantId: 2 }, {})).rejects.toThrow(
        /does not match/,
      );
    });
  });
});

describe('cinemaScope (UserCinema restriction)', () => {
  const { Op } = require('sequelize');
  const { cinemaScope, inCinemaScope } = require('../src/tenantGuard');

  test('tenant-wide (null) adds nothing; a list filters by it on the given column', () => {
    expect(cinemaScope({ cinemaIds: null })).toEqual({});
    expect(cinemaScope({ cinemaIds: [3, 5] })).toEqual({ CinemaId: { [Op.in]: [3, 5] } });
    expect(cinemaScope({ cinemaIds: [3] }, 'Id')).toEqual({ Id: { [Op.in]: [3] } });
  });

  test('empty, missing or malformed lists fail closed (match nothing)', () => {
    const none = { CinemaId: { [Op.in]: [-1] } };
    expect(cinemaScope({ cinemaIds: [] })).toEqual(none);
    expect(cinemaScope({})).toEqual(none);
    expect(cinemaScope(undefined)).toEqual(none);
    expect(cinemaScope({ cinemaIds: ['1 OR 1=1', 2.5] })).toEqual(none);
  });

  test('inCinemaScope', () => {
    expect(inCinemaScope({ cinemaIds: null }, 7)).toBe(true);
    expect(inCinemaScope({ cinemaIds: [7] }, 7)).toBe(true);
    expect(inCinemaScope({ cinemaIds: [7] }, 8)).toBe(false);
    expect(inCinemaScope({}, 7)).toBe(false);
  });
});

describe('A3 / A1.2: includes, aggregates, increment', () => {
  const include = (where) => ({ where: { TenantId: 1 }, include: [{ model: models.UserRole, where }] });

  test('under the system context an included tenant model needs its own tenant filter', async () => {
    await inScope({ tenantId: null, system: true }, async () => {
      await expect(run(models.User, 'beforeFindAfterExpandIncludeAll', include(undefined))).rejects.toThrow(
        /included UserRole lacks TenantId/,
      );
      await expect(
        run(models.User, 'beforeFindAfterExpandIncludeAll', include({ TenantId: 1 })),
      ).resolves.toBeUndefined();
      await expect(
        run(models.User, 'beforeFindAfterExpandIncludeAll', {
          ...include(undefined),
          skipTenantCheck: 'test',
        }),
      ).resolves.toBeUndefined();
    });
  });

  test('nested includes are checked too', async () => {
    await inScope({ tenantId: null, system: true }, async () => {
      const opts = {
        where: { TenantId: 1 },
        include: [{ model: models.UserRole, where: { TenantId: 1 }, include: [{ model: models.Role }] }],
      };
      await expect(run(models.User, 'beforeFindAfterExpandIncludeAll', opts)).rejects.toThrow(
        /included Role/,
      );
    });
  });

  test('count and the aggregates check includes too (they skip the find hook)', async () => {
    await inScope({ tenantId: null, system: true }, async () => {
      await expect(run(models.User, 'beforeCount', include(undefined))).rejects.toThrow(
        /User\.count: included UserRole lacks TenantId/,
      );
      await expect(
        run(models.User, 'beforeCount', { where: { TenantId: 1 }, include: [models.UserRole] }),
      ).rejects.toThrow(/included UserRole/);
      await expect(
        run(models.User, 'beforeCount', { where: { TenantId: 1 }, include: [{ all: true }] }),
      ).rejects.toThrow(/all: true/);
      await expect(run(models.User, 'beforeCount', include({ TenantId: 1 }))).resolves.toBeUndefined();
      await expect(models.User.sum('Id', include(undefined))).rejects.toThrow(
        /User\.aggregate: included UserRole/,
      );
    });
  });

  test('in a tenant transaction RLS filters includes, so none is required', async () => {
    await inScope({ tenantId: 1, system: false }, async () => {
      await expect(
        run(models.User, 'beforeFindAfterExpandIncludeAll', include(undefined)),
      ).resolves.toBeUndefined();
    });
  });

  // These throw before any SQL: without the guard they would try to connect instead.
  test.each([
    ['sum', () => models.Role.sum('Id', { where: { Id: 1 } })],
    ['max', () => models.Role.max('Id', { where: { Id: 1 } })],
    // eslint-disable-next-line no-restricted-syntax -- proving the runtime guard behind the lint rule
    ['increment', () => models.Role.increment('Id', { where: { Id: 1 } })],
    // eslint-disable-next-line no-restricted-syntax -- proving the runtime guard behind the lint rule
    ['decrement', () => models.Role.decrement('Id', { where: { Id: 1 } })],
  ])('%s without TenantId throws', async (_label, call) => {
    await inScope({ tenantId: 1, system: false }, async () => {
      await expect(call()).rejects.toThrow(TenantGuardError);
    });
  });

  test('aggregate outside a transaction throws even with TenantId', async () => {
    await expect(models.Role.sum('Id', { where: { TenantId: 1 } })).rejects.toThrow(
      /no active withTransaction/,
    );
  });
});
