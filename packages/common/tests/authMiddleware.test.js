'use strict';
// authenticate → tenantContext → authorize: the tenant and permissions come only from the
// verified principal (docs/tenancy-and-security.md).
const {
  authenticate,
  tenantContext,
  authorize,
  holds,
  requirePlatformAdmin,
} = require('../src/auth/middleware');

const JWT = 'aaa.bbb.ccc';
const req = (o = {}) => ({
  headers: {},
  get(h) {
    return this.headers[h.toLowerCase()];
  },
  id: 'r1',
  ip: '10.0.0.1',
  ...o,
});
const run = async (mw, r) => {
  let out = 'not called';
  await mw(r, {}, (err) => {
    out = err;
  });
  return out;
};

test('holds: only a permission the caller has; none at all (a customer or partner) is no', () => {
  const ctx = { permissions: { Masters: ['read'] } };
  expect(holds(ctx, 'Masters', 'read')).toBe(true);
  expect(holds(ctx, 'Masters', 'edit')).toBe(false);
  expect(holds(ctx, 'Movies', 'read')).toBe(false);
  expect(holds({}, 'Masters', 'read')).toBe(false);
});

describe('authenticate', () => {
  const principal = { tenantId: 7, userId: 3 };
  const tokens = { verifyAccess: jest.fn(() => ({ sub: '3' })) };
  const loadPrincipal = jest.fn(async () => principal);
  const mw = authenticate({ tokens, loadPrincipal });

  test('requires its dependencies at mount', () => {
    expect(() => authenticate({ tokens })).toThrow(/required/);
  });

  test.each([[undefined], ['Basic abc'], ['Bearer not-a-jwt'], [`Bearer ${JWT} extra`]])(
    'header %p → 401',
    async (h) => {
      const r = req({ headers: { authorization: h } });
      const err = await run(mw, r);
      expect(err.status).toBe(401);
      expect(r.principal).toBeUndefined();
      expect(tokens.verifyAccess).not.toHaveBeenCalled();
    },
  );

  test('a valid bearer token loads the principal for the staff audience', async () => {
    const r = req({ headers: { authorization: `Bearer ${JWT}` } });
    expect(await run(mw, r)).toBeUndefined();
    expect(tokens.verifyAccess).toHaveBeenCalledWith(JWT, 'staff');
    expect(loadPrincipal).toHaveBeenCalledWith({ sub: '3' }, r);
    expect(r.principal).toBe(principal);
    expect(r.principalType).toBe('staff');
  });

  test('a verify or loader failure is passed on, not swallowed', async () => {
    const boom = new Error('bad signature');
    const failing = authenticate({
      tokens: {
        verifyAccess: () => {
          throw boom;
        },
      },
      loadPrincipal,
    });
    expect(await run(failing, req({ headers: { authorization: `Bearer ${JWT}` } }))).toBe(boom);
  });
});

describe('tenantContext', () => {
  const mw = tenantContext();

  test('no principal → 401', async () => {
    expect((await run(mw, req())).status).toBe(401);
  });

  test('ctx comes from the principal only and is frozen', async () => {
    const r = req({
      principal: {
        tenantId: 7,
        userId: 3,
        roles: ['usher'],
        permissions: { Screens: ['read'] },
        cinemaIds: [1, 2],
      },
      principalType: 'staff',
      body: { tenantId: 99 },
      query: { tenantId: 99 },
    });
    expect(await run(mw, r)).toBeUndefined();
    expect(r.ctx).toMatchObject({
      tenantId: 7,
      userId: 3,
      isPlatformAdmin: false,
      cinemaIds: [1, 2],
      requestId: 'r1',
    });
    expect(Object.isFrozen(r.ctx)).toBe(true);
    expect(Object.isFrozen(r.ctx.cinemaIds)).toBe(true);
  });

  test('cinemaIds: null = tenant-wide; missing = no cinema (fail closed)', async () => {
    const wide = req({ principal: { tenantId: 7, cinemaIds: null } });
    await run(mw, wide);
    expect(wide.ctx.cinemaIds).toBeNull();
    const missing = req({ principal: { tenantId: 7 } });
    await run(mw, missing);
    expect(missing.ctx.cinemaIds).toEqual([]);
  });
});

describe('authorize', () => {
  const ctx = (o) =>
    req({ ctx: { tenantId: 7, isPlatformAdmin: false, permissions: { Screens: ['read'] }, ...o } });

  test('unknown module or action fails at mount', () => {
    expect(() => authorize('Screenz', 'read')).toThrow(/unknown module/);
    expect(() => authorize('Screens', 'write')).toThrow(/unknown action/);
  });

  test('allowed when the module grants the action', async () => {
    expect(await run(authorize('Screens', 'read'), ctx())).toBeUndefined();
  });

  test.each([
    ['action not granted', authorize('Screens', 'edit'), {}],
    ['module not granted', authorize('Users', 'read'), {}],
    ['no permissions', authorize('Screens', 'read'), { permissions: undefined }],
    ['platform admin on a tenant route', authorize('Screens', 'read'), { isPlatformAdmin: true }],
    ['no tenant', authorize('Screens', 'read'), { tenantId: null }],
  ])('%s → 403', async (_, mw, o) => {
    expect((await run(mw, ctx(o))).status).toBe(403);
  });

  test('any: one of several modules is enough; none, or an unknown name, is refused', async () => {
    expect(await run(authorize.any(['Masters', 'Screens'], 'read'), ctx())).toBeUndefined();
    expect((await run(authorize.any(['Masters', 'Users'], 'read'), ctx())).status).toBe(403);
    expect((await run(authorize.any(['Masters', 'Screens'], 'edit'), ctx())).status).toBe(403);
    expect(() => authorize.any(['Masters', 'Screenz'], 'read')).toThrow(/unknown module/);
    expect(() => authorize.any([], 'read')).toThrow(/no module/);
  });

  test('no ctx → 401', async () => {
    expect((await run(authorize('Screens', 'read'), req())).status).toBe(401);
  });

  test('self: any authenticated principal', async () => {
    expect(await run(authorize.self(), ctx())).toBeUndefined();
    expect((await run(authorize.self(), req())).status).toBe(401);
  });
});

describe('requirePlatformAdmin', () => {
  test('only platform admins pass', async () => {
    const mw = requirePlatformAdmin();
    expect(await run(mw, req({ ctx: { isPlatformAdmin: true } }))).toBeUndefined();
    expect((await run(mw, req({ ctx: { isPlatformAdmin: false, tenantId: 7 } }))).status).toBe(403);
    expect((await run(mw, req())).status).toBe(401); // R14: not signed in → 401, not 403
  });
});
