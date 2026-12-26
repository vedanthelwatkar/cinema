'use strict';
// Sessions, shows, seat map and holds over HTTP on real SQL Server, with row-level security on.
const { randomUUID } = require('node:crypto');
const request = require('supertest');
const { closeDb, withSystemContext, getSequelize, QueryTypes } = require('@cbp/db');
const { als } = require('@cbp/db/cls');
const { startQueryCounter } = require('@cbp/db/test/queryCounter');
const {
  coreSetup,
  TAX,
  GOLD_PAISE,
  SILVER_PAISE,
} = require('../../../packages/booking-core/tests/coreSetup');
const { createGatewaySecrets } = require('@cbp/common/gatewaySecrets');
const { createGateways } = require('../../../packages/booking-core/src/payments');
const { createFakeCashfree } = require('../../../packages/booking-core/tests/fakeCashfree');
const { createApp } = require('../src/app');
const { purge, PURGES } = require('../src/jobs/purge');
const { env, tokens } = require('./helpers');

const many = { limit: 100000 };
const cashfree = createFakeCashfree({ appId: `app-${randomUUID()}`, secretKey: randomUUID() });
let t;
let app;
let host;
const asSystem = (sql, replacements) =>
  withSystemContext('test:booking', () =>
    getSequelize().query(sql, { replacements, type: QueryTypes.SELECT }),
  );
const call = (method, path, { token, key, body, at = host.A } = {}) => {
  const req = request(app)[method](`/api/booking${path}`).set('Host', at);
  if (token) req.set('Authorization', `Bearer ${token}`);
  if (key) req.set('Idempotency-Key', key);
  return req.send(body);
};
const session = async (at) => (await call('post', '/sessions', { at })).body.token;
const hold = (token, show, labels, key = randomUUID()) =>
  call('post', '/holds', { token, key, body: { showId: show.id, seatIds: t.ids(...labels) } });
const day = (show) => show.businessDate;

beforeAll(async () => {
  t = await coreSetup();
  host = { A: `${t.A.code}.example.test`, B: `${t.B.code}.example.test` };
  for (const [name, company] of [
    ['A', t.A],
    ['B', t.B],
  ])
    await asSystem('INSERT INTO dbo.TenantDomain (TenantId, Host) VALUES (:id, :host)', {
      id: company.id,
      host: host[name],
    });
  app = createApp(env, {
    tokens,
    procedures: TAX,
    gateways: createGateways(env, { fetch: cashfree.fetch }),
    limits: { global: many, holds: many, payments: many, sessions: many, browse: many },
  });
});
afterAll(() => closeDb());

test('a guest holds seats, reads the hold and gives them back', async () => {
  const show = await t.openShow();
  const started = await call('post', '/sessions');
  expect(started.status).toBe(201);
  expect(new Date(started.body.expiresAtUtc) - Date.now()).toBeGreaterThan(23 * 36e5);
  const { token } = started.body;
  const made = await hold(token, show, ['A1', 'B1']);
  expect(made.status).toBe(201);
  expect(made.body).toMatchObject({
    showId: show.id,
    status: 'ACTIVE',
    totalPaise: GOLD_PAISE + SILVER_PAISE,
  });
  expect(await t.seatStates(show.id)).toEqual({ A1: made.body.id, B1: made.body.id });
  expect((await call('get', `/holds/${made.body.id}`, { token })).body).toEqual(made.body);
  const key = randomUUID();
  const longer = await call('post', `/holds/${made.body.id}/extend`, { token, key });
  expect(longer.status).toBe(200);
  expect(new Date(longer.body.expiresAtUtc) - new Date(made.body.expiresAtUtc)).toBeGreaterThan(590e3);
  // The same request again is answered, not counted; a new one is one too many.
  const again = await call('post', `/holds/${made.body.id}/extend`, { token, key });
  expect([again.status, again.body]).toEqual([200, longer.body]);
  const third = await call('post', `/holds/${made.body.id}/extend`, { token, key: randomUUID() });
  expect([third.status, third.body.error.details]).toEqual([409, { reason: 'EXTENSION_LIMIT' }]);
  const back = await call('delete', `/holds/${made.body.id}`, { token, key: randomUUID() });
  expect(back.status).toBe(200);
  expect(back.body.status).toBe('RELEASED');
  expect(await t.seatStates(show.id)).toEqual({});
});

describe('the Idempotency-Key', () => {
  test('repeating a hold gives the same answer and holds nothing twice; another body is refused', async () => {
    const show = await t.openShow();
    const token = await session();
    const key = randomUUID();
    const first = await hold(token, show, ['A1'], key);
    const again = await hold(token, show, ['A1'], key);
    expect(again.status).toBe(201);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.body).toEqual(first.body);
    expect((await hold(token, show, ['A2'], key)).body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await t.seatStates(show.id)).toEqual({ A1: first.body.id });
    // The same key of another guest is another key.
    expect((await hold(await session(), show, ['A3'], key)).status).toBe(201);
  });

  test('a price that changes between quote and claim is quoted again, inside one request', async () => {
    const show = await t.openShow();
    const { taxBreakup } = TAX;
    let changed = false;
    TAX.taxBreakup = async (...args) => {
      const out = await taxBreakup(...args);
      if (!changed) {
        changed = true;
        await als.exit(() =>
          asSystem(
            'UPDATE dbo.ShowPrice SET PricePaise = 25000 WHERE ShowId = :id AND SeatCategoryId = :gold',
            {
              id: show.id,
              gold: t.gold,
            },
          ),
        );
      }
      return out;
    };
    try {
      const key = randomUUID();
      const token = await session();
      const res = await hold(token, show, ['A1'], key);
      expect(res.status).toBe(201);
      expect(res.body.totalPaise).toBe(25000);
      expect((await hold(token, show, ['A1'], key)).body).toEqual(res.body);
    } finally {
      TAX.taxBreakup = taxBreakup;
    }
  });

  test('a full quota that still counts a hold that ran out is freed, inside one request', async () => {
    const show = await t.openShow();
    await t.quota(show.id, t.gold, { limit: 1 });
    const old = await hold(await session(), show, ['A1']);
    await t.runOut(old.body.id);
    // The place counts as free in both reads, as it does for the hold below.
    const status = (await call('get', `/shows/${show.id}/status`)).body;
    expect(status.categories.map((c) => c.soldOut)).toEqual([false, false]);
    const { items } = (await call('get', `/shows?cinemaId=${t.cinemaId}&date=${day(show)}`)).body;
    expect(items.find((s) => s.id === show.id).categories[0].seatsLeft).toBe(1);
    const res = await hold(await session(), show, ['A2']);
    expect(res.status).toBe(201);
    expect(await t.used(show.id, t.gold)).toBe(1);
  });

  test('the same request twice at once: one hold, and the other waits or gets the same answer', async () => {
    const show = await t.openShow();
    const token = await session();
    const key = randomUUID();
    const both = await Promise.all([1, 2].map(() => hold(token, show, ['A1'], key)));
    const made = both.find((r) => r.status === 201);
    for (const r of both.filter((x) => x.status !== 201))
      expect(r.body.error.code).toBe('IDEMPOTENCY_IN_PROGRESS');
    expect(await t.seatStates(show.id)).toEqual({ A1: made.body.id });
    const [{ n }] = await t.rows(
      'SELECT COUNT(*) AS n FROM dbo.SeatHold WHERE TenantId = :t AND ShowId = :id',
      {
        id: show.id,
      },
    );
    expect(n).toBe(1);
  });

  test('taken seats are 409 with their names, for the repeated request too', async () => {
    const show = await t.openShow();
    await hold(await session(), show, ['A1']);
    const token = await session();
    const key = randomUUID();
    const res = await hold(token, show, ['A1', 'A2'], key);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: 'SEATS_UNAVAILABLE',
      details: { seats: [{ label: 'A1' }] },
    });
    expect((await hold(token, show, ['A1', 'A2'], key)).body.error.code).toBe('SEATS_UNAVAILABLE');
  });
});

test('a guest pays: the same key starts once, only they see the payment, and it becomes a ticket', async () => {
  const own = { tenantId: t.A.id, publicId: randomUUID() };
  const sealed = createGatewaySecrets(env).first(
    { TenantId: own.tenantId, PublicId: own.publicId },
    cashfree.secretKey,
  );
  await asSystem(
    `INSERT INTO dbo.PaymentGatewayConfig (TenantId, PublicId, CompanyId, Provider, Environment, MerchantId, SecretEncrypted)
     SELECT :tenantId, :publicId, CompanyId, 'CASHFREE', 'SANDBOX', :appId, :secret FROM dbo.Cinema WHERE Id = :cinemaId`,
    { ...own, appId: cashfree.appId, secret: sealed.SecretEncrypted, cinemaId: t.cinemaId },
  );
  const show = await t.openShow();
  const token = await session();
  const { id } = (await hold(token, show, ['A1'])).body;
  const body = { name: 'Asha', mobile: '9876543210' };
  const key = randomUUID();
  const pay = (as) => call('post', `/holds/${id}/payment`, { token, key, body, ...as });
  const theirs = await session(host.B);
  const other = await session();
  expect((await pay({ token: other })).status).toBe(404);
  expect((await pay({ token: theirs, at: host.B })).status).toBe(404);
  const started = await pay();
  expect([started.status, started.body.bookingId]).toEqual([200, null]);
  const again = await pay();
  expect([again.headers['idempotent-replayed'], again.body]).toEqual(['true', started.body]);
  expect((await pay({ key: randomUUID() })).body).toEqual(started.body);
  expect(cashfree.calls.filter((c) => c === 'POST /orders')).toHaveLength(1);

  const path = `/payments/${started.body.paymentId}`;
  const statuses = [];
  for (const as of [{}, { token: other }, { token, at: host.B }, { token: theirs, at: host.B }])
    statuses.push((await call('get', path, as)).status);
  expect(statuses).toEqual([401, 404, 401, 404]);
  const waiting = await call('get', path, { token });
  expect(waiting.body).toMatchObject({ state: 'WAITING', amountPaise: GOLD_PAISE, bookingId: null });
  expect(waiting.body.checkout.mode).toBe('sandbox');
  const orderId = started.body.paymentId.toLowerCase();
  expect(cashfree.order(orderId).asked.order_meta.return_url).toBe(`http://${host.A}/payment/${orderId}`);
  cashfree.pay(orderId);
  await t.rows('UPDATE dbo.Payment SET LastCheckedAtUtc = NULL WHERE TenantId = :t');
  const { body: paid } = await call('get', path, { token });
  expect(paid).toMatchObject({ state: 'BOOKED', checkout: null });
  expect((await call('get', `/bookings/${paid.bookingId}`, { token })).body.status).toBe('CONFIRMED');
});

test('the gateway’s message makes the ticket, also when the customer never comes back', async () => {
  const token = await session();
  const { body: held } = await hold(token, await t.openShow(), ['A1']);
  const { body: started } = await call('post', `/holds/${held.id}/payment`, {
    token,
    key: randomUUID(),
    body: { name: 'Asha', mobile: '9876543210' },
  });
  const orderId = started.paymentId.toLowerCase();
  cashfree.pay(orderId);
  const [{ PublicId }] = await t.rows(
    'SELECT TOP 1 PublicId FROM dbo.PaymentGatewayConfig WHERE TenantId = :t AND IsActive = 1 ORDER BY Id DESC',
  );
  const { rawBody, headers } = cashfree.webhook({ type: 'X', data: { order: { order_id: orderId } } });
  const send = (body) =>
    request(app)
      .post(`/api/booking/webhooks/cashfree/${PublicId}`)
      .set({ ...headers, 'Content-Type': 'application/json' })
      .send(body);
  expect((await send(`${rawBody} `)).status).toBe(401);
  const res = await send(rawBody.toString());
  expect([res.status, res.body]).toEqual([200, { received: true }]);
  await app.locals.webhooks.idle();
  const { body: paid } = await call('get', `/payments/${started.paymentId}`, { token });
  expect(paid.state).toBe('BOOKED');
});

describe('separate companies and separate guests', () => {
  test('another company’s show, hold and session', async () => {
    const show = await t.openShow();
    const token = await session();
    const mine = (await hold(token, show, ['A1'])).body.id;
    const theirs = await session(host.B);
    // A token works on its own company's address only.
    expect((await call('get', `/holds/${mine}`, { token, at: host.B })).status).toBe(401);
    expect((await call('get', `/holds/${mine}`, { token: theirs })).status).toBe(401);
    const at = host.B;
    expect((await call('get', `/holds/${mine}`, { token: theirs, at })).status).toBe(404);
    expect((await call('delete', `/holds/${mine}`, { token: theirs, key: randomUUID(), at })).status).toBe(
      404,
    );
    expect(
      (
        await call('post', '/holds', {
          token: theirs,
          key: randomUUID(),
          at,
          body: { showId: show.id, seatIds: t.ids('A2') },
        })
      ).status,
    ).toBe(404);
    for (const path of ['layout', 'status'])
      expect((await call('get', `/shows/${show.id}/${path}`, { at })).status).toBe(404);
    const list = await call('get', `/shows?cinemaId=${t.cinemaId}&date=${day(show)}`, { at });
    expect(list.body).toMatchObject({ items: [], total: 0 });
    expect(await t.seatStates(show.id)).toEqual({ A1: mine });
  });

  test('another guest’s hold is 404', async () => {
    const show = await t.openShow();
    const mine = (await hold(await session(), show, ['A1'])).body.id;
    const other = await session();
    expect((await call('get', `/holds/${mine}`, { token: other })).status).toBe(404);
    expect((await call('delete', `/holds/${mine}`, { token: other, key: randomUUID() })).status).toBe(404);
    expect(await t.seatStates(show.id)).toEqual({ A1: mine });
  });

  test('a ticket is read by its buyer only, and names nobody', async () => {
    const show = await t.openShow();
    const token = await session();
    const held = (await hold(token, show, ['A1'])).body;
    const [{ Id }] = await t.rows('SELECT Id FROM dbo.SeatHold WHERE TenantId = :t AND PublicId = :id', {
      id: held.id,
    });
    const { publicId } = await t.booking.confirm(t.ctx, Id);
    const path = `/bookings/${publicId}`;
    const res = await call('get', path, { token });
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual([
      'bookingCode',
      'cancelledAtUtc',
      'confirmedAtUtc',
      'discountPaise',
      'id',
      'qr',
      'seats',
      'seller',
      'show',
      'status',
      'toPayPaise',
      'totalPaise',
      'voucherCode',
    ]);
    expect(res.body).toMatchObject({ id: publicId, status: 'CONFIRMED', totalPaise: GOLD_PAISE });
    expect(res.body.seats).toEqual(held.seats);
    const theirs = await session(host.B);
    const statuses = await Promise.all(
      [{}, { token, at: host.B }, { token: theirs, at: host.B }, { token: await session() }].map(
        async (as) => (await call('get', path, as)).status,
      ),
    );
    expect(statuses).toEqual([401, 401, 404, 404]);
    expect((await call('get', '/bookings/12', { token })).status).toBe(400);
  });

  test('a session that ran out, and one of a suspended company, are 401', async () => {
    const path = `/holds/${randomUUID()}`;
    const token = await session();
    const theirs = await session(host.B);
    await t.rows(
      'UPDATE dbo.GuestSession SET ExpiresAtUtc = DATEADD(MINUTE, -1, SYSUTCDATETIME()) WHERE TenantId = :t',
    );
    expect((await call('get', path, { token })).status).toBe(401);
    await asSystem("UPDATE dbo.Tenant SET Status = 'SUSPENDED' WHERE Id = :id", { id: t.B.id });
    try {
      // The address is still in the 45 second cache; the session check asks the database.
      expect((await call('get', path, { token: theirs, at: host.B })).status).toBe(401);
    } finally {
      await asSystem("UPDATE dbo.Tenant SET Status = 'ACTIVE' WHERE Id = :id", { id: t.B.id });
    }
  });
});

describe('the show list', () => {
  const list = async (query) => (await call('get', `/shows?${query}`)).body;

  test('prices and seats left: held seats and the quota count, an expired hold does not', async () => {
    const show = await t.openShow();
    await t.quota(show.id, t.silver, { limit: 2 });
    await hold(await session(), show, ['A1', 'A2', 'B1']);
    const gone = await hold(await session(), show, ['A3']);
    await t.runOut(gone.body.id);
    const { items } = await list(`cinemaId=${t.cinemaId}&date=${day(show)}`);
    const mine = items.find((s) => s.id === show.id);
    expect(mine).toMatchObject({
      cinema: { id: t.cinemaId, name: 'Core Cinema', timeZone: 'Asia/Kolkata' },
      screen: 'Screen 1',
      movie: { id: t.movieId, title: 'Film CORE' },
      businessDate: day(show),
      startsAtUtc: show.startsAtUtc,
      onSale: true,
      seatsLeft: 11,
    });
    const left = Object.fromEntries(mine.categories.map((c) => [c.name, [c.pricePaise, c.seatsLeft]]));
    expect(left).toEqual({ Gold: [GOLD_PAISE, 10], Silver: [SILVER_PAISE, 1] });
  });

  test('a category that opens later has its time and nothing left', async () => {
    const show = await t.openShow();
    await t.quota(show.id, t.gold, { opensAt: new Date(Date.now() + 36e5) });
    const { items } = await list(`movieId=${t.movieId}&date=${day(show)}`);
    const gold = items.find((s) => s.id === show.id).categories.find((c) => c.name === 'Gold');
    expect(gold.seatsLeft).toBe(0);
    expect(new Date(gold.opensAtUtc).getTime()).toBeGreaterThan(Date.now());
  });

  test('only shows on sale on this channel; by cinema and by film the same; pages keep the total', async () => {
    const shows = [await t.openShow(), await t.openShow(), await t.openShow()];
    const date = day(shows[2]);
    const closed = shows[2];
    const before = await list(`cinemaId=${t.cinemaId}&date=${date}&pageSize=50`);
    expect(before.items.map((s) => s.id)).toContain(closed.id);
    expect(before.items.map((s) => s.startsAtUtc)).toEqual(before.items.map((s) => s.startsAtUtc).toSorted());
    expect(await list(`movieId=${t.movieId}&date=${date}&pageSize=50`)).toEqual(before);
    expect(await list(`cinemaId=${t.cinemaId}&movieId=${t.movieId}&date=${date}&pageSize=50`)).toEqual(
      before,
    );
    expect((await list(`cinemaId=${t.cinemaId}&movieId=${t.movieId + 1000}&date=${date}`)).total).toBe(0);
    const past = await list(`cinemaId=${t.cinemaId}&date=${date}&pageSize=1&page=50`);
    expect(past).toMatchObject({ items: [], total: before.total });

    await t.rows(
      'UPDATE dbo.ShowSalesChannel SET IsOpen = 0 WHERE TenantId = :t AND ShowId = :id AND SalesChannelId = :web',
      {
        id: closed.id,
        web: t.web.id,
      },
    );
    const after = await list(`cinemaId=${t.cinemaId}&date=${date}&pageSize=50`);
    expect(after.items.map((s) => s.id)).toEqual(
      before.items.map((s) => s.id).filter((id) => id !== closed.id),
    );
    expect((await call('get', `/shows/${closed.id}/status`)).status).toBe(404);
  });

  test('the number of queries does not grow with the page', async () => {
    const [a] = [await t.openShow(), await t.openShow(), await t.openShow()];
    const count = async (pageSize) => {
      const counter = startQueryCounter(getSequelize());
      try {
        const res = await list(`cinemaId=${t.cinemaId}&date=${day(a)}&pageSize=${pageSize}`);
        return [res.items.length, counter.count];
      } finally {
        counter.stop();
      }
    };
    const [, one] = await count(1);
    const [, all] = await count(50);
    expect(all).toBe(one);
  });
});

test('layout and status belong together over HTTP, without signing in', async () => {
  const show = await t.openShow();
  await hold(await session(), show, ['A2']);
  const layout = (await call('get', `/shows/${show.id}/layout`)).body;
  const status = (await call('get', `/shows/${show.id}/status`)).body;
  expect(status.seats).toHaveLength(layout.seats.length);
  const letters = Object.fromEntries(layout.seats.map(([, , , , label], i) => [label, status.seats[i]]));
  expect(letters).toMatchObject({ A1: 'A', A2: 'T', B1: 'A' });
});

test('the clean-up deletes sessions that ran out and own nothing, in every company', async () => {
  const show = await t.openShow();
  const owner = await session();
  await hold(owner, show, ['A1']);
  await session();
  await session(host.B);
  const left = (at) =>
    asSystem(
      'SELECT COUNT(*) AS n FROM dbo.GuestSession WHERE TenantId IN (:ids) AND ExpiresAtUtc < SYSUTCDATETIME()',
      {
        ids: at,
      },
    ).then(([r]) => r.n);
  await asSystem(
    'UPDATE dbo.GuestSession SET ExpiresAtUtc = DATEADD(DAY, -1, SYSUTCDATETIME()) WHERE TenantId IN (:ids)',
    {
      ids: [t.A.id, t.B.id],
    },
  );
  await session(); // a live one stays
  const [{ owners }] = await asSystem(
    'SELECT COUNT(DISTINCT GuestSessionId) AS owners FROM dbo.SeatHold WHERE TenantId = :id',
    { id: t.A.id },
  );
  const out = await purge(
    PURGES.find((p) => p.name === 'purgeGuestSessions'),
    { batchSize: 2 },
  );
  expect(out.skipped).toBe(false);
  expect(out.checked).toBeGreaterThanOrEqual(2);
  expect([await left([t.A.id]), await left([t.B.id])]).toEqual([owners, 0]);
  // Those that stay are marked, so the next run has nothing to read.
  const again = await purge(PURGES.find((p) => p.name === 'purgeGuestSessions'));
  expect(again.checked).toBe(0);
  const [{ live }] = await asSystem(
    'SELECT COUNT(*) AS live FROM dbo.GuestSession WHERE TenantId = :id AND ExpiresAtUtc > SYSUTCDATETIME()',
    { id: t.A.id },
  );
  expect(live).toBe(1);
});
