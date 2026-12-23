'use strict';
// Tax policies, show tax rules and the simulator through the real app over the fake DB:
// 400 / 403 / tenant B → 404 per endpoint, draft → publish with the Q3 gap blocking it, the
// previous version closed at the new one's start, immutability, append-only show tax rules,
// cinema scope, the simulator's breakup and policy references, list query counts.
// The same flows against SQL Server: tax.int.test.js.
jest.mock('@cbp/db', () =>
  require('./fakeDb').createFakeDb({
    TaxPolicy: { UQ_TaxPolicy_TenantId_Scope_StateId_Version: ['TenantId', 'Scope', 'StateId', 'Version'] },
    TaxPolicyGstSlab: {},
    TaxPolicyComponent: {},
    TaxPolicyLbetRate: {},
    ShowTaxRule: {
      UQ_ShowTaxRule_TenantId_CinemaId_Version: ['TenantId', 'CinemaId', 'Version'],
    },
    State: {},
    Language: {},
    TimeZone: {},
    Cinema: {},
    Movie: {},
    MovieLanguage: {},
    MovieRebate: {},
  }),
);
jest.mock('@cbp/common/audit', () => ({ audit: jest.fn(async () => {}) }));

const request = require('supertest');
const db = require('@cbp/db');
const { audit } = require('@cbp/common/audit');
const { makeApp, bearer, refused, withPrincipal, ADMIN_A, ADMIN_B, BOX_A } = require('./helpers');

const BASE = '/api/admin/tax';
const M = db.__models;
const as = (p, req) => req.set('Authorization', bearer(p));
const seed = (r) => ({ IsActive: true, CreatedAtUtc: new Date(), UpdatedAtUtc: new Date(), ...r });
const DAY = 86400000;
const future = (days) => new Date(Date.now() + days * DAY).toISOString();
// A70: business dates relative to today (UTC midnight), so the order "v1 start < backdated <
// now < show" holds whenever the suite runs. Format-check literals below stay fixed on purpose.
const day = (n) => {
  const d = new Date(Date.now() + n * DAY);
  d.setUTCHours(0, 0, 0, 0);
  return d.toISOString().replace('.000Z', 'Z');
};
const V1_FROM = day(-200);
const BEFORE_V1 = day(-230);
const BACKDATED = day(-100);
const SHOW_AT = day(9).replace('T00:00:00Z', 'T13:30:00Z');
const SPEC_SLABS = [
  { fromPaise: 0, toPaise: 10500, cgstBp: 250, sgstBp: 250 },
  { fromPaise: 11800, toPaise: null, cgstBp: 900, sgstBp: 900 },
];
const GAP_SLAB = { fromPaise: 10501, toPaise: 11799, cgstBp: 600, sgstBp: 600 };

let app;
beforeEach(() => {
  for (const mdl of Object.values(M)) mdl.rows.length = 0;
  audit.mockClear();
  M.State.rows.push(
    seed({ Id: 18, Name: 'Kerala' }),
    seed({ Id: 33, Name: 'Tamil Nadu' }),
    seed({ Id: 99, IsActive: false }),
  );
  M.Language.rows.push(seed({ Id: 1 }), seed({ Id: 2, IsActive: false }));
  M.Cinema.rows.push(
    seed({ Id: 100, TenantId: 10, StateId: 18 }),
    seed({ Id: 200, TenantId: 10, StateId: 33 }),
    seed({ Id: 300, TenantId: 20, StateId: 18 }),
  );
  M.Movie.rows.push(seed({ Id: 7, TenantId: 10, Title: 'Film', FilmType: 'HOLLYWOOD' }));
  app = makeApp();
});

const india = (extra = {}) => ({
  scope: 'INDIA',
  name: 'India GST',
  effectiveFromUtc: V1_FROM,
  slabs: SPEC_SLABS,
  ...extra,
});
const kerala = (extra = {}) => ({
  scope: 'STATE',
  stateId: 18,
  name: 'Kerala',
  effectiveFromUtc: V1_FROM,
  components: [
    { componentType: 'SERVICE_CHARGE', amountPaise: 900, amountBasis: 'GROSS' },
    { componentType: 'TMC', amountPaise: 300, amountBasis: 'NET' },
    { componentType: 'CESS', amountPaise: 300, amountBasis: 'NET' },
  ],
  lbet: {
    enabled: true,
    rateMode: 'FIXED',
    fixedRateBp: 850,
    method: 'INCLUSIVE',
    deductCgst: true,
    deductSgst: true,
    deductServiceCharge: true,
    deductTmc: true,
    deductCess: true,
  },
  ...extra,
});
const create = (p, body) => as(p, request(app).post(`${BASE}/policies`)).send(body);
const publish = (p, pol) =>
  as(p, request(app).post(`${BASE}/policies/${pol.id}/publish`)).send({ rowVersion: pol.rowVersion });
const update = (p, pol, body) =>
  as(p, request(app).put(`${BASE}/policies/${pol.id}`)).send({ rowVersion: pol.rowVersion, ...body });
const content = (body) => {
  const { scope, stateId, ...rest } = body; // eslint-disable-line no-unused-vars
  return rest;
};

test('D87: staff limited to some cinemas read tax policies but change none (they apply to every cinema)', async () => {
  const made = await as(ADMIN_A, request(app).post(`${BASE}/policies`)).send(india());
  expect(made.status).toBe(201);
  const { id, rowVersion } = made.body;
  const editable = content(india());
  await withPrincipal(ADMIN_A, { cinemaIds: [100] }, async () => {
    expect((await as(ADMIN_A, request(app).get(`${BASE}/policies/${id}`))).status).toBe(200);
    const tries = [
      request(app).post(`${BASE}/policies`).send(india()),
      request(app)
        .put(`${BASE}/policies/${id}`)
        .send({ ...editable, rowVersion }),
      request(app).post(`${BASE}/policies/${id}/copy`).send({}),
      request(app).post(`${BASE}/policies/${id}/publish`).send({ rowVersion }),
      request(app).delete(`${BASE}/policies/${id}`).query({ rowVersion }),
    ];
    for (const t of tries) expect((await as(ADMIN_A, t)).status).toBe(403);
  });
  expect(M.TaxPolicy.rows).toHaveLength(1);
});

describe('tax policies', () => {
  test('a publish that loses a deadlock (1205) is retried, not answered with 503', async () => {
    const d = await create(ADMIN_A, india({ slabs: [SPEC_SLABS[0], GAP_SLAB, SPEC_SLABS[1]] }));
    expect(d.status).toBe(201);
    const claim = jest
      .spyOn(M.TaxPolicy, 'update')
      .mockRejectedValueOnce(Object.assign(new Error('deadlocked'), { number: 1205 }));
    try {
      const pub = await publish(ADMIN_A, d.body);
      expect(pub.status).toBe(200);
      expect(pub.body.status).toBe('PUBLISHED');
      expect(claim).toHaveBeenCalledTimes(2);
    } finally {
      claim.mockRestore();
    }
  });

  test('the spec GST table (₹105.01–₹117.99 undecided) is a valid draft but cannot be published (Q3)', async () => {
    const d = await create(ADMIN_A, india());
    expect(d.status).toBe(201);
    expect(d.body).toMatchObject({
      version: 1,
      status: 'DRAFT',
      displayStatus: 'DRAFT',
      dateBasis: 'SHOW',
      roundingMode: 'HALF_UP',
    });
    expect(d.body.problems.slabs).toEqual([{ type: 'GAP', fromPaise: 10501, toPaise: 11799 }]);
    const blocked = await publish(ADMIN_A, d.body);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.details).toMatchObject({
      reason: 'PUBLISH_BLOCKED',
      problems: { slabs: [{ type: 'GAP', fromPaise: 10501, toPaise: 11799 }] },
    });
    const fixed = await update(ADMIN_A, d.body, content(india({ slabs: [...SPEC_SLABS, GAP_SLAB] })));
    expect(fixed.status).toBe(200);
    expect(fixed.body.problems.slabs).toEqual([]);
    const pub = await publish(ADMIN_A, fixed.body);
    expect(pub.status).toBe(200);
    expect(pub.body).toMatchObject({ status: 'PUBLISHED', displayStatus: 'ACTIVE', publishedBy: 1 });
    expect(audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'TAX_POLICY_PUBLISHED' }),
    );
    // Immutable: edit, publish again and discard are refused.
    expect(refused(await update(ADMIN_A, pub.body, content(india())), 409).details).toMatchObject({
      reason: 'PUBLISHED',
    });
    expect(refused(await publish(ADMIN_A, pub.body), 409).details).toMatchObject({ reason: 'PUBLISHED' });
    const del = await as(
      ADMIN_A,
      request(app).delete(
        `${BASE}/policies/${pub.body.id}?rowVersion=${encodeURIComponent(pub.body.rowVersion)}`,
      ),
    );
    expect(del.status).toBe(409);
  });

  test('copy → new version; publishing it closes the previous one; earlier or past starts are refused', async () => {
    const v1 = (await create(ADMIN_A, india({ slabs: [...SPEC_SLABS, GAP_SLAB] }))).body;
    const p1 = (await publish(ADMIN_A, v1)).body;
    const v2 = await as(ADMIN_A, request(app).post(`${BASE}/policies/${p1.id}/copy`)).send({
      name: 'India GST 2027',
    });
    expect(v2.status).toBe(201);
    expect(v2.body).toMatchObject({ version: 2, status: 'DRAFT', name: 'India GST 2027', slabs: p1.slabs });
    // Starts before v1 → OVERLAP.
    expect(refused(await publish(ADMIN_A, v2.body), 409).details).toMatchObject({ reason: 'OVERLAP' });
    const past = await update(
      ADMIN_A,
      v2.body,
      content(india({ name: 'x', effectiveFromUtc: BACKDATED, slabs: p1.slabs })),
    );
    expect(refused(await publish(ADMIN_A, past.body), 409).details).toMatchObject({ reason: 'BACKDATED' });
    const from = future(30);
    const later = await update(
      ADMIN_A,
      past.body,
      content(india({ name: 'x', effectiveFromUtc: from, slabs: p1.slabs })),
    );
    const p2 = await publish(ADMIN_A, later.body);
    expect(p2.status).toBe(200);
    expect(p2.body.displayStatus).toBe('SCHEDULED');
    const old = await as(ADMIN_A, request(app).get(`${BASE}/policies/${p1.id}`));
    expect(old.body.effectiveToUtc).toBe(from);
    // Copy again: v3 is the scope's draft (one-draft-per-scope is a filtered index: tax.int.test.js).
    await as(ADMIN_A, request(app).post(`${BASE}/policies/${p1.id}/copy`)).send({});
    const list = await as(ADMIN_A, request(app).get(`${BASE}/policies?status=SCHEDULED`));
    expect(list.body.items.map((x) => x.version)).toEqual([2]);
    expect(
      (await as(ADMIN_A, request(app).get(`${BASE}/policies?status=ACTIVE`))).body.items.map(
        (x) => x.version,
      ),
    ).toEqual([1]);
    expect(
      (await as(ADMIN_A, request(app).get(`${BASE}/policies?status=DRAFT`))).body.items.map((x) => x.version),
    ).toEqual([3]);
  });

  test('A18: a slab that ends before it starts is a 400 on its toPaise, not a database 500', async () => {
    const r = await create(
      ADMIN_A,
      india({ slabs: [{ fromPaise: 500, toPaise: 100, cgstBp: 900, sgstBp: 900 }] }),
    );
    expect(r.status).toBe(400);
    expect(r.body.error.details.map((x) => x.path)).toContain('body.slabs.0.toPaise');
    const one = india({ slabs: [{ fromPaise: 500, toPaise: 500, cgstBp: 900, sgstBp: 900 }] });
    expect((await create(ADMIN_A, one)).status).toBe(201);
  });

  test('A19: a start more than two years ahead is refused, for policies and show tax rules', async () => {
    const far = await create(ADMIN_A, india({ effectiveFromUtc: future(800) }));
    expect(far.status).toBe(400);
    expect(far.body.error.details.map((x) => x.path)).toContain('body.effectiveFromUtc');
    expect((await create(ADMIN_A, india({ effectiveFromUtc: future(700) }))).status).toBe(201);
    const rule = await as(ADMIN_A, request(app).post(`${BASE}/show-tax-rules`)).send({
      cinemaId: 100,
      amountPaise: 300,
      effectiveFromUtc: future(800),
    });
    expect(rule.status).toBe(400);
    expect(rule.body.error.details.map((x) => x.path)).toContain('body.effectiveFromUtc');
  });

  test('A23: India carries no LBET settings; a state policy stores only the LBET that applies', async () => {
    const off = { ...kerala().lbet, enabled: false };
    for (const [lbet, path] of [
      [
        {
          ...off,
          rateMode: null,
          fixedRateBp: null,
          method: null,
          deductCgst: false,
          deductSgst: false,
          deductServiceCharge: false,
          deductTmc: false,
          deductCess: false,
          rates: [{ filmType: 'REGIONAL', rateBp: 500 }],
        },
        'body.lbet.rates',
      ],
      [{ enabled: false, rateMode: 'FIXED', fixedRateBp: 500 }, 'body.lbet.rateMode'],
      [{ enabled: false, deductCgst: true }, 'body.lbet.deductCgst'],
    ]) {
      const r = await create(ADMIN_A, india({ lbet }));
      expect(r.status).toBe(400);
      expect(r.body.error.details.map((x) => x.path)).toContain(path);
    }
    // LBET switched off: nothing of it is kept, so it can't come back half-configured
    const d = await create(
      ADMIN_A,
      kerala({ stateId: 33, lbet: { ...off, rates: [{ filmType: 'REGIONAL', rateBp: 500 }] } }),
    );
    expect(d.status).toBe(201);
    expect(d.body.lbet).toMatchObject({
      enabled: false,
      rateMode: null,
      fixedRateBp: null,
      method: null,
      deductCgst: false,
    });
    expect(d.body.lbetRates).toEqual([]);
    // a fixed rate keeps no film-type rates
    const fixed = await update(ADMIN_A, d.body, {
      ...content(kerala({ stateId: 33 })),
      lbet: { ...kerala().lbet, rates: [{ filmType: 'REGIONAL', rateBp: 500 }] },
    });
    expect(fixed.status).toBe(200);
    expect(fixed.body.lbetRates).toEqual([]);
    expect(fixed.body.lbet.fixedRateBp).toBe(850);
  });

  test('state policy: LBET by film type needs every film type; India carries no components; inactive refs → 400', async () => {
    const tn = kerala({
      stateId: 33,
      name: 'Tamil Nadu',
      lbet: {
        ...kerala().lbet,
        rateMode: 'BY_FILM_TYPE',
        fixedRateBp: null,
        deductCess: false,
        rates: [{ filmType: 'REGIONAL', rateBp: 800 }],
      },
    });
    const d = await create(ADMIN_A, tn);
    expect(d.status).toBe(201);
    expect(d.body.problems.lbet).toEqual([
      { type: 'MISSING_FILM_TYPE_RATE', filmType: 'HOLLYWOOD' },
      { type: 'MISSING_FILM_TYPE_RATE', filmType: 'OTHERS' },
    ]);
    expect(refused(await publish(ADMIN_A, d.body), 409).details.reason).toBe('PUBLISH_BLOCKED');
    for (const [body, path] of [
      [india({ components: kerala().components }), 'body.components'],
      [india({ lbet: kerala().lbet }), 'body.lbet.enabled'],
      [kerala({ slabs: SPEC_SLABS }), 'body.slabs'],
      [kerala({ stateId: 99 }), 'body.stateId'],
      [
        kerala({ components: [{ componentType: 'TMC', amountPaise: 1, amountBasis: 'NET', languageId: 2 }] }),
        'body.components.0.languageId',
      ],
    ]) {
      const r = await create(ADMIN_A, body);
      expect(r.status).toBe(400);
      expect(r.body.error.details.map((x) => x.path)).toContain(path);
    }
    // A draft has no end of its own: only a successor's publish closes a version (no gaps).
    const open = await create(ADMIN_A, kerala({ stateId: 33, effectiveToUtc: day(400) }));
    expect(open.status).toBe(201);
    expect(open.body.effectiveToUtc).toBeNull();
    for (const body of [
      india({ stateId: 18 }),
      kerala({ stateId: undefined }),
      india({ slabs: [{ fromPaise: 0, toPaise: null, cgstBp: 10001, sgstBp: 0 }] }),
      india({ slabs: [{ fromPaise: 1.5, toPaise: null, cgstBp: 1, sgstBp: 1 }] }),
      // CGST and SGST split evenly; each half at most 20%.
      india({ slabs: [{ fromPaise: 0, toPaise: null, cgstBp: 900, sgstBp: 0 }] }),
      india({ slabs: [{ fromPaise: 0, toPaise: null, cgstBp: 2001, sgstBp: 2001 }] }),
      india({ effectiveFromUtc: '2026-04-01T00:00:00' }),
      // A20/A3.2: a year SQL Server refuses, or a day that is not on the calendar
      india({ effectiveFromUtc: '0000-01-01T00:00:00Z' }),
      india({ effectiveFromUtc: '2026-02-31T10:00:00Z' }),
      kerala({ components: [{ componentType: 'GST', amountPaise: 1, amountBasis: 'NET' }] }),
    ])
      expect((await create(ADMIN_A, body)).status).toBe(400);
  });

  test('publish refuses a tax-date change between versions and a component whose language was retired', async () => {
    const v1 = (
      await create(
        ADMIN_A,
        kerala({
          components: [{ componentType: 'TMC', amountPaise: 300, amountBasis: 'NET', languageId: 1 }],
        }),
      )
    ).body;
    expect((await publish(ADMIN_A, v1)).status).toBe(200);
    const v2 = (await as(ADMIN_A, request(app).post(`${BASE}/policies/${v1.id}/copy`)).send({})).body;
    const sale = await update(
      ADMIN_A,
      v2,
      content(kerala({ effectiveFromUtc: future(30), dateBasis: 'SALE', components: v2.components })),
    );
    expect(sale.status).toBe(200);
    expect(refused(await publish(ADMIN_A, sale.body), 409).details).toMatchObject({ reason: 'BASIS_CHANGE' });
    const show = await update(
      ADMIN_A,
      sale.body,
      content(kerala({ effectiveFromUtc: future(30), components: v2.components })),
    );
    M.Language.rows.find((l) => l.Id === 1).IsActive = false;
    const blocked = await publish(ADMIN_A, show.body);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.details).toMatchObject({ reason: 'REF_INACTIVE', field: 'components' });
    M.Language.rows.find((l) => l.Id === 1).IsActive = true;
    expect((await publish(ADMIN_A, show.body)).status).toBe(200);
  });

  test('tenant B → 404, no Tax permission → 403 on every endpoint; stale rowVersion → 409', async () => {
    const d = (await create(ADMIN_A, india())).body;
    const rvq = `?rowVersion=${encodeURIComponent(d.rowVersion)}`;
    for (const [method, url, body] of [
      ['get', `${BASE}/policies/${d.id}`],
      ['put', `${BASE}/policies/${d.id}`, { rowVersion: d.rowVersion, ...content(india()) }],
      ['post', `${BASE}/policies/${d.id}/copy`, {}],
      ['post', `${BASE}/policies/${d.id}/publish`, { rowVersion: d.rowVersion }],
      ['delete', `${BASE}/policies/${d.id}${rvq}`],
    ]) {
      expect((await as(ADMIN_B, request(app)[method](url)).send(body)).status).toBe(404);
      expect((await as(BOX_A, request(app)[method](url)).send(body)).status).toBe(403);
    }
    for (const [method, url] of [
      ['get', `${BASE}/policies`],
      ['post', `${BASE}/policies`],
      ['get', `${BASE}/show-tax-rules`],
      ['post', `${BASE}/show-tax-rules`],
      ['post', `${BASE}/simulate`],
    ])
      expect((await as(BOX_A, request(app)[method](url)).send({})).status).toBe(403);
    expect((await as(ADMIN_B, request(app).get(`${BASE}/policies`))).body.items).toEqual([]);
    expect((await as(ADMIN_A, request(app).get(`${BASE}/policies/abc`))).status).toBe(400);
    const stale = await as(ADMIN_A, request(app).put(`${BASE}/policies/${d.id}`)).send({
      rowVersion: Buffer.alloc(8).toString('base64'),
      ...content(india()),
    });
    expect(stale.body.error.code).toBe('STALE_WRITE');
    const gone = await as(ADMIN_A, request(app).delete(`${BASE}/policies/${d.id}${rvq}`));
    expect(gone.status).toBe(204);
    expect(M.TaxPolicy.rows).toHaveLength(0);
    expect(M.TaxPolicyGstSlab.rows).toHaveLength(0);
  });

  test('list: query count does not grow with page size; sort allow-listed', async () => {
    for (let s = 1; s <= 12; s += 1) {
      M.State.rows.push(seed({ Id: 500 + s }));
      await create(ADMIN_A, kerala({ stateId: 500 + s, name: `S${s}` }));
    }
    const count = async (size) => {
      db.__calls.n = 0;
      const r = await as(ADMIN_A, request(app).get(`${BASE}/policies?pageSize=${size}&sort=name`));
      expect(r.status).toBe(200);
      return db.__calls.n;
    };
    expect(await count(1)).toBe(await count(100));
    expect((await as(ADMIN_A, request(app).get(`${BASE}/policies?sort=description`))).status).toBe(400);
  });
});

describe('show tax rules', () => {
  const add = (p, body) => as(p, request(app).post(`${BASE}/show-tax-rules`)).send(body);

  test('append-only per cinema: first rule any date, next must start later and not in the past; previous closed', async () => {
    const r1 = await add(ADMIN_A, {
      cinemaId: 100,
      amountPaise: 10000,
      effectiveFromUtc: V1_FROM,
    });
    expect(r1.status).toBe(201);
    expect(r1.body).toMatchObject({ version: 1, amountPaise: 10000, effectiveToUtc: null });
    expect(
      refused(await add(ADMIN_A, { cinemaId: 100, amountPaise: 1, effectiveFromUtc: BEFORE_V1 }), 409).details
        .reason,
    ).toBe('OVERLAP');
    expect(
      refused(await add(ADMIN_A, { cinemaId: 100, amountPaise: 1, effectiveFromUtc: BACKDATED }), 409).details
        .reason,
    ).toBe('BACKDATED');
    const from = future(10);
    const r2 = await add(ADMIN_A, {
      cinemaId: 100,
      amountPaise: 12500,
      effectiveFromUtc: from,
      remarks: 'revised',
    });
    expect(r2.body).toMatchObject({ version: 2, effectiveFromUtc: from });
    const list = await as(ADMIN_A, request(app).get(`${BASE}/show-tax-rules?cinemaId=100`));
    expect(list.body.items.map((x) => [x.version, x.effectiveToUtc])).toEqual([
      [2, null],
      [1, from],
    ]);
    for (const body of [
      { cinemaId: 300, amountPaise: 1, effectiveFromUtc: from },
      { cinemaId: 100, amountPaise: -1, effectiveFromUtc: from },
      { cinemaId: 100, amountPaise: 1.5, effectiveFromUtc: from },
      { cinemaId: 100, amountPaise: 1 },
    ])
      expect((await add(ADMIN_A, body)).status).toBe(400);
    expect((await as(ADMIN_B, request(app).get(`${BASE}/show-tax-rules`))).body.items).toEqual([]);
  });

  test('D99: create alone adds the first amount; replacing the one in force needs edit too', async () => {
    const next = { cinemaId: 100, amountPaise: 0, effectiveFromUtc: future(1) };
    const holding = (Tax, fn) => withPrincipal(ADMIN_A, { permissions: { Tax } }, fn);
    await holding(['create', 'read'], async () => {
      const first = await add(ADMIN_A, { cinemaId: 100, amountPaise: 10000, effectiveFromUtc: V1_FROM });
      expect(first.status).toBe(201);
      expect(refused(await add(ADMIN_A, next), 403).message).toMatch('Replacing');
      const { items } = (await as(ADMIN_A, request(app).get(`${BASE}/show-tax-rules`))).body;
      expect(items.map((r) => [r.amountPaise, r.effectiveToUtc])).toEqual([[10000, null]]);
    });
    await holding(['edit', 'read'], async () => expect((await add(ADMIN_A, next)).status).toBe(403));
    await holding(['create', 'edit', 'read'], async () =>
      expect((await add(ADMIN_A, next)).status).toBe(201),
    );
  });

  test('cinema-restricted staff see and add only their cinemas', async () => {
    await add(ADMIN_A, { cinemaId: 200, amountPaise: 7500, effectiveFromUtc: V1_FROM });
    await withPrincipal(ADMIN_A, { cinemaIds: [100] }, async () => {
      expect((await as(ADMIN_A, request(app).get(`${BASE}/show-tax-rules`))).body.items).toEqual([]);
      expect((await as(ADMIN_A, request(app).get(`${BASE}/show-tax-rules?cinemaId=200`))).body.items).toEqual(
        [],
      );
      expect(
        (await add(ADMIN_A, { cinemaId: 200, amountPaise: 1, effectiveFromUtc: future(5) })).status,
      ).toBe(400);
      expect(
        (await add(ADMIN_A, { cinemaId: 100, amountPaise: 1, effectiveFromUtc: future(5) })).status,
      ).toBe(201);
    });
  });
});

describe('simulator', () => {
  const sim = (p, body) => as(p, request(app).post(`${BASE}/simulate`)).send(body);

  async function published() {
    const i = (await create(ADMIN_A, india({ slabs: [...SPEC_SLABS, GAP_SLAB] }))).body;
    await publish(ADMIN_A, i);
    const k = (await create(ADMIN_A, kerala())).body;
    await publish(ADMIN_A, k);
    await as(ADMIN_A, request(app).post(`${BASE}/show-tax-rules`)).send({
      cinemaId: 100,
      amountPaise: 10000,
      effectiveFromUtc: V1_FROM,
    });
    return { i, k };
  }

  test('Kerala cinema: India + Kerala policies, breakup adds up, film type from the movie, show tax listed', async () => {
    const { i, k } = await published();
    const r = await sim(ADMIN_A, {
      cinemaId: 100,
      movieId: 7,
      sellingPricePaise: 20000,
      showAtUtc: SHOW_AT,
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      filmType: 'HOLLYWOOD',
      gst: { cgstPaise: 1526, sgstPaise: 1525 },
      lbet: { basePaise: 15586, rateBp: 850, amountPaise: 1221 },
      policies: { india: { id: i.id, version: 1 }, state: { id: k.id, name: 'Kerala', version: 1 } },
      showTax: { amountPaise: 10000, version: 1, perShow: true },
    });
    const parts =
      r.body.gst.cgstPaise +
      r.body.gst.sgstPaise +
      r.body.components.reduce((s, c) => s + c.netPaise, 0) +
      r.body.lbet.amountPaise +
      r.body.netTicketPaise;
    expect(parts).toBe(20000);
    // Tamil Nadu cinema: no TN policy yet → GST only, no show tax rule.
    const tn = await sim(ADMIN_A, {
      cinemaId: 200,
      filmType: 'REGIONAL',
      sellingPricePaise: 20000,
      showAtUtc: SHOW_AT,
    });
    expect(tn.body).toMatchObject({ policies: { state: null }, lbet: { applied: false }, showTax: null });
  });

  test('a draft can be tested in place of its scope; before any policy → 422; bad input → 400; other tenant → 400', async () => {
    await published();
    const draft = (
      await as(ADMIN_A, request(app).post(`${BASE}/policies/${M.TaxPolicy.rows[1].Id}/copy`)).send({})
    ).body;
    const changed = await update(
      ADMIN_A,
      draft,
      content(kerala({ lbet: { ...kerala().lbet, fixedRateBp: 1000 } })),
    );
    const r = await sim(ADMIN_A, {
      cinemaId: 100,
      filmType: 'OTHERS',
      sellingPricePaise: 20000,
      showAtUtc: SHOW_AT,
      draftPolicyId: changed.body.id,
    });
    expect(r.body.lbet.rateBp).toBe(1000);
    expect(r.body.policies.state).toMatchObject({ version: 2, status: 'DRAFT' });
    const wrongState = await sim(ADMIN_A, {
      cinemaId: 200,
      sellingPricePaise: 1,
      showAtUtc: SHOW_AT,
      draftPolicyId: changed.body.id,
    });
    expect(wrongState.status).toBe(400);
    const early = await sim(ADMIN_A, {
      cinemaId: 100,
      sellingPricePaise: 20000,
      showAtUtc: '2025-01-01T00:00:00Z',
    });
    expect(early.status).toBe(422);
    expect(early.body.error.details.reason).toBe('NO_INDIA_POLICY');
    const cheap = await sim(ADMIN_A, {
      cinemaId: 100,
      filmType: 'OTHERS',
      sellingPricePaise: 500,
      showAtUtc: SHOW_AT,
    });
    expect(cheap.status).toBe(422);
    expect(cheap.body.error.details.reason).toBe('PRICE_BELOW_CHARGES');
    for (const body of [
      { cinemaId: 300, sellingPricePaise: 100, showAtUtc: SHOW_AT },
      { cinemaId: 100, movieId: 999, sellingPricePaise: 100, showAtUtc: SHOW_AT },
      {
        cinemaId: 100,
        movieId: 7,
        filmType: 'OTHERS',
        sellingPricePaise: 100,
        showAtUtc: SHOW_AT,
      },
      { cinemaId: 100, sellingPricePaise: -1, showAtUtc: SHOW_AT },
      { cinemaId: 100, sellingPricePaise: 100 },
    ])
      expect((await sim(ADMIN_A, body)).status).toBe(400);
    expect((await sim(ADMIN_B, { cinemaId: 100, sellingPricePaise: 100, showAtUtc: SHOW_AT })).status).toBe(
      400,
    );
    expect(
      (
        await sim(ADMIN_B, {
          cinemaId: 100,
          sellingPricePaise: 100,
          showAtUtc: SHOW_AT,
          draftPolicyId: changed.body.id,
        })
      ).status,
    ).toBe(400);
    // Tenant B with its own cinema: A's draft and A's movie are refs that don't exist (400, the
    // same answer as an id that was never used).
    for (const extra of [{ draftPolicyId: changed.body.id }, { movieId: 7 }]) {
      const r = await sim(ADMIN_B, {
        cinemaId: 300,
        sellingPricePaise: 100,
        showAtUtc: SHOW_AT,
        ...extra,
      });
      expect(r.status).toBe(400);
      expect(r.body.error.details[0].type).toBe('ref.invalid');
    }
    // A published version is not a draft: it can't be simulated "in place of" the current one.
    const pubId = M.TaxPolicy.rows.find((x) => x.Status === 'PUBLISHED').Id;
    const notDraft = await sim(ADMIN_A, {
      cinemaId: 100,
      sellingPricePaise: 20000,
      showAtUtc: SHOW_AT,
      draftPolicyId: pubId,
    });
    expect(notDraft.status).toBe(400);
    expect(notDraft.body.error.details[0].path).toBe('body.draftPolicyId');
  });

  test('cinema-restricted staff simulate only their cinemas', async () => {
    await published();
    await withPrincipal(ADMIN_A, { cinemaIds: [100] }, async () => {
      const body = { sellingPricePaise: 20000, filmType: 'OTHERS', showAtUtc: SHOW_AT };
      expect((await sim(ADMIN_A, { cinemaId: 200, ...body })).status).toBe(400);
      expect((await sim(ADMIN_A, { cinemaId: 100, ...body })).status).toBe(200);
    });
  });
});

describe('unique refusals on policy writes are told apart by constraint (A37, A4.24)', () => {
  const { UniqueConstraintError } = require('sequelize');
  const { policyUniqueError } = require('../src/services/tax.service');
  const mapped = (name) =>
    policyUniqueError(
      new UniqueConstraintError({ parent: { message: `Violation of UNIQUE KEY constraint '${name}'.` } }),
    );
  test('draft, version race and child rows map to different answers', () => {
    expect(mapped('UQ_TaxPolicy_TenantId_Scope_StateId_Draft').details.reason).toBe('DRAFT_EXISTS');
    expect(mapped('UQ_TaxPolicy_TenantId_Scope_StateId_Version').code).toBe('STALE_WRITE');
    const slab = mapped('UQ_TaxPolicyGstSlab_TenantId_TaxPolicyId_FromPaise');
    expect([slab.code, slab.details.field]).toEqual(['DUPLICATE', 'slabs']);
    expect(mapped('UQ_TaxPolicyLbetRate_TenantId_TaxPolicyId_FilmType').details.field).toBe('lbet.rates');
  });
});

describe('breakup from the active provider (D86, D104)', () => {
  const body = { cinemaId: 100, movieId: 7, languageId: 1, sellingPricePaise: 15000, showAtUtc: SHOW_AT };
  const post = (on, b = body, p = ADMIN_A) => as(p, request(on).post(`${BASE}/breakup`)).send(b);
  const parts = [
    { code: 'CGST', amountPaise: 1000 },
    { code: 'NET', amountPaise: 14000 },
  ];
  const answer = { grossPaise: 15000, parts, rebatePaise: 0, receivablePaise: 15000 };
  const withProcedure = (taxBreakup, env) =>
    makeApp(env, {}, { procedures: { hasTax: true, hasRebate: false, taxBreakup } });
  const row = (model, id) => M[model].rows.find((r) => r.Id === id);
  beforeEach(() => {
    row('State', 18).GstStateCode = '32';
    M.TimeZone.rows.push(seed({ Id: 3, IanaName: 'Asia/Kolkata' }));
    Object.assign(row('Cinema', 100), { TimeZoneId: 3, BusinessDayStartHour: 6 });
    row('Language', 1).Code = 'en';
    row('Language', 2).Code = 'mr';
    M.MovieLanguage.rows.push(seed({ Id: 1, TenantId: 10, MovieId: 7, LanguageId: 1 }));
  });

  test('procedure connected: its parts; a bad total → 422 BAD_TAX_RESULT', async () => {
    const taxBreakup = jest.fn(async () => answer);
    const res = await post(withProcedure(taxBreakup));
    expect(res.body).toEqual({
      provider: 'PROCEDURE',
      sellingPricePaise: 15000,
      components: [parts[0]],
      netTicketPaise: 14000,
      roundingPaise: 0,
      rebatePaise: 0,
      receivablePaise: 15000,
    });
    expect(taxBreakup.mock.calls[0][1]).toMatchObject({
      gstStateCode: '32',
      languageCode: 'en',
      sellingPricePaise: 15000,
      rebateApplicable: false,
    });
    const bad = await post(withProcedure(async () => ({ ...answer, parts: parts.slice(1) })));
    expect(bad.status).toBe(422);
    expect(bad.body.error.details.reason).toBe('BAD_TAX_RESULT');
    const strange = await post(withProcedure(taxBreakup), { ...body, languageId: 999 });
    expect(strange.body.error.details[0].path).toBe('body.languageId');
    // another tenant's cinema and an out-of-scope one never reach the procedure
    taxBreakup.mockClear();
    const on = withProcedure(taxBreakup);
    expect((await post(on, { ...body, cinemaId: 300 })).body.error.details[0].path).toBe('body.cinemaId');
    expect((await post(on, body, ADMIN_B)).status).toBe(400);
    await withPrincipal(ADMIN_A, { cinemaIds: [200] }, async () =>
      expect((await post(on, body)).status).toBe(400),
    );
    // a state without a GST code has no tax rate to ask for
    row('State', 18).GstStateCode = null;
    const noCode = await post(on);
    expect(noCode.status).toBe(422);
    expect(noCode.body.error.details.reason).toBe('TAX_STATE_CODE_MISSING');
    expect(taxBreakup).not.toHaveBeenCalled();
  });

  test("another company's film with one's own cinema → 400 on movieId, procedure not called", async () => {
    const taxBreakup = jest.fn(async () => answer);
    const res = await post(withProcedure(taxBreakup), { ...body, cinemaId: 300 }, ADMIN_B);
    expect(res.status).toBe(400);
    expect(res.body.error.details).toEqual([
      expect.objectContaining({ path: 'body.movieId', type: 'ref.invalid' }),
    ]);
    expect(taxBreakup).not.toHaveBeenCalled();
  });

  test('a result that breaks the contract is logged with where it happened; other refusals are not', async () => {
    const { logger } = require('@cbp/common/logger');
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    try {
      const noRate = Object.assign(new Error('no rate'), { taxRefusal: 'TAX_RATE_NOT_FOUND' });
      const none = await post(withProcedure(jest.fn().mockRejectedValue(noRate)));
      expect(none.body.error.details.reason).toBe('TAX_RATE_NOT_FOUND');
      expect(warn).not.toHaveBeenCalledWith('tax procedure result refused', expect.anything());
      await post(withProcedure(async () => ({ ...answer, rebatePaise: null })));
      expect(warn).toHaveBeenCalledWith(
        'tax procedure result refused',
        expect.objectContaining({
          tenantId: 10,
          cinemaId: 100,
          sellingPricePaise: 15000,
          reason: expect.stringContaining('the rebate'),
        }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  test('a rounding difference goes on the net price and is logged', async () => {
    const { logger } = require('@cbp/common/logger');
    const info = jest.spyOn(logger, 'info').mockImplementation(() => logger);
    const short = [parts[0], { code: 'NET', amountPaise: 13999 }];
    const res = await post(withProcedure(async () => ({ ...answer, parts: short })));
    expect(res.body).toMatchObject({ netTicketPaise: 14000, roundingPaise: 1 });
    expect(info).toHaveBeenCalledWith(
      expect.stringContaining('rounded'),
      expect.objectContaining({ tenantId: 10, sellingPricePaise: 15000, roundingPaise: 1 }),
    );
    info.mockRestore();
  });

  test("language: one of the film's, by default its only one; else 400", async () => {
    const taxBreakup = jest.fn(async () => answer);
    const on = withProcedure(taxBreakup);
    const { languageId, ...open } = body;
    const refuse = async (b, type) => {
      taxBreakup.mockClear();
      const res = await post(on, b);
      expect(res.status).toBe(400);
      expect(res.body.error.details).toEqual([expect.objectContaining({ path: 'body.languageId', type })]);
      expect(taxBreakup).not.toHaveBeenCalled();
    };
    expect((await post(on, open)).status).toBe(200);
    expect(taxBreakup.mock.calls[0][1].languageCode).toBe('en');
    await refuse({ ...open, languageId: 2 }, 'ref.invalid'); // exists, but not a language of the film
    M.MovieLanguage.rows.push(seed({ Id: 2, TenantId: 10, MovieId: 7, LanguageId: 2 }));
    await refuse(open, 'any.required');
    expect((await post(on, { ...open, languageId: 2 })).status).toBe(200);
    // no languages recorded; another company's row for the same ids doesn't count
    M.MovieLanguage.rows.length = 0;
    M.MovieLanguage.rows.push(seed({ Id: 3, TenantId: 20, MovieId: 7, LanguageId: languageId }));
    await refuse(open, 'any.required');
    await refuse(body, 'ref.invalid');
  });

  test("rebate: the film's row for the cinema's state on the business date of the show", async () => {
    const taxBreakup = jest.fn(async () => answer);
    const on = withProcedure(taxBreakup);
    const asked = async (showAtUtc) => {
      taxBreakup.mockClear();
      expect((await post(on, { ...body, showAtUtc })).status).toBe(200);
      return taxBreakup.mock.calls[0][1].rebateApplicable;
    };
    const rebate = seed({
      Id: 1,
      TenantId: 10,
      MovieId: 7,
      StateId: 18,
      FromDate: '2027-01-15',
      ToDate: null,
    });
    M.MovieRebate.rows.push(rebate);
    expect(await asked('2027-01-14T18:30:00+05:30')).toBe(false);
    expect(await asked('2027-01-15T01:30:00+05:30')).toBe(false); // still the 14th's business
    expect(await asked('2027-01-15T06:00:00+05:30')).toBe(true);
    rebate.ToDate = '2027-01-31';
    expect(await asked('2027-02-01T01:30:00+05:30')).toBe(true);
    expect(await asked('2027-02-01T06:00:00+05:30')).toBe(false);
    rebate.StateId = 33;
    expect(await asked('2027-01-20T18:30:00+05:30')).toBe(false);
  });

  test('not connected: the in-house engine answers outside production', async () => {
    const res = await post(app); // no policies seeded
    expect(res.status).toBe(422);
    expect(res.body.error.details.reason).not.toBe('TAX_NOT_CONFIGURED');
  });

  test('not connected in production → 422 TAX_NOT_CONFIGURED', async () => {
    const { createTaxBreakup } = require('../src/services/taxBreakup.service');
    const simulate = jest.fn();
    const s = createTaxBreakup({ env: { NODE_ENV: 'production' }, procedures: { hasTax: false }, simulate });
    await expect(s.breakup({ tenantId: 10, userId: 1, cinemaIds: null }, body)).rejects.toMatchObject({
      details: { reason: 'TAX_NOT_CONFIGURED' },
    });
    expect(simulate).not.toHaveBeenCalled();
  });
});
