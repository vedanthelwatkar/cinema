'use strict';
// Holding seats on real SQL Server (docs/booking-engine.md → Hold): races, prices, channels and quotas.
const { closeDb, withTransaction, getSequelize } = require('@cbp/db');
const { als } = require('@cbp/db/cls');
const { startQueryCounter } = require('@cbp/db/test/queryCounter');
const { coreSetup, refusal, TAX, GOLD_PAISE, SILVER_PAISE } = require('./coreSetup');

// 200 buyers share a few connections here: waiting for one is not what these tests are about.
process.env.DB_POOL_ACQUIRE_MS = '30000';

let t;
let hold;
/** One company setting; the address limit is never below the seats of one booking (D128). */
const setting = (key, value) =>
  t.rows(
    'UPDATE dbo.TenantSetting SET Value = :value WHERE TenantId = :t AND [Key] = :key; IF @@ROWCOUNT = 0 INSERT INTO dbo.TenantSetting (TenantId, [Key], Value) VALUES (:t, :key, :value);',
    { key, value },
  );
const limits = async (booking, address) => {
  await setting('MAX_SEATS_PER_BOOKING', booking);
  await setting('MAX_HELD_SEATS_PER_ADDRESS', address);
};
beforeAll(async () => {
  t = await coreSetup();
  hold = (seller, show, labels, run) =>
    t.booking.hold(t.ctx, seller, { showId: show.id, seatIds: t.ids(...labels) }, run);
});
afterAll(() => closeDb());

describe('no double booking', () => {
  test('200 buyers at once for one seat: exactly one gets it', async () => {
    const show = await t.openShow();
    const pos = await t.partner('POS');
    const web = await t.partner('ONLINE');
    const results = await Promise.all(
      Array.from({ length: 200 }, (_, i) =>
        hold(i % 2 ? pos : web, show, ['A1']).then(
          (h) => ({ id: h.id }),
          (err) => ({ code: err.code ?? err.message }),
        ),
      ),
    );
    const winners = results.filter((r) => r.id);
    expect(winners).toHaveLength(1);
    expect(results.filter((r) => r.code === 'SEATS_UNAVAILABLE')).toHaveLength(199);
    expect(await t.seatStates(show.id)).toEqual({ A1: winners[0].id });
    // The losers left nothing behind.
    const [{ n }] = await t.rows(
      'SELECT COUNT(*) AS n FROM dbo.SeatHold WHERE TenantId = :t AND ShowId = :s',
      {
        s: show.id,
      },
    );
    expect(n).toBe(1);
  });

  test('overlapping holds of several seats: whole or not at all, never two owners', async () => {
    const show = await t.openShow();
    await t.quota(show.id, t.gold, { limit: 9 });
    const web = await t.partner('ONLINE');
    const row = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9'];
    const asks = Array.from({ length: 40 }, (_, i) => [0, 1, 2].map((k) => row[(i * 2 + k) % 9]));
    const got = (
      await Promise.all(
        asks.map((labels) =>
          hold(web, show, labels).then(
            (h) => [h.id, labels],
            (err) => {
              expect(err.code ?? err.message).toBe('SEATS_UNAVAILABLE');
              return null;
            },
          ),
        ),
      )
    ).filter(Boolean);
    expect(got.length).toBeGreaterThan(0);
    const expected = got.flatMap(([id, labels]) => labels.map((l) => [l, id]));
    expect(new Set(expected.map(([l]) => l)).size).toBe(expected.length);
    expect(await t.seatStates(show.id)).toEqual(Object.fromEntries(expected));
    expect(await t.used(show.id, t.gold)).toBe(expected.length);
  });

  test('one seat taken: nothing is held, and the refusal names that seat only', async () => {
    const show = await t.openShow();
    const web = await t.partner('ONLINE');
    const first = await hold(web, show, ['A2']);
    expect(await refusal(hold(web, show, ['A1', 'A2', 'A3']))).toEqual({
      code: 'SEATS_UNAVAILABLE',
      details: { seats: [{ seatId: t.ids('A2')[0], label: 'A2' }] },
    });
    expect(await t.seatStates(show.id)).toEqual({ A2: first.id });
  });

  test('the seat of a hold that ran out can be taken before the sweeper came', async () => {
    const show = await t.openShow();
    const web = await t.partner('ONLINE');
    const old = await hold(web, show, ['A1']);
    await t.runOut(old.id);
    const next = await hold(web, show, ['A1']);
    expect(await t.seatStates(show.id)).toEqual({ A1: next.id });
    expect((await t.booking.getHold(t.ctx, web, old.id)).status).toBe('EXPIRED');
  });
});

describe('what a hold stores', () => {
  test('price, tax and total per seat, and the same answer when it is read again', async () => {
    const show = await t.openShow();
    const buyer = await t.guest();
    const before = Date.now();
    const made = await hold(buyer, show, ['B1', 'A1', 'A2']);
    expect(made).toMatchObject({
      showId: show.id,
      status: 'ACTIVE',
      totalPaise: 2 * GOLD_PAISE + SILVER_PAISE,
    });
    expect(made.seats.map((s) => [s.label, s.category, s.pricePaise, s.payablePaise])).toEqual([
      ['A1', 'Gold', GOLD_PAISE, GOLD_PAISE],
      ['A2', 'Gold', GOLD_PAISE, GOLD_PAISE],
      ['B1', 'Silver', SILVER_PAISE, SILVER_PAISE],
    ]);
    expect(made.seats[0].breakup).toEqual({
      netPaise: 16950,
      cgstPaise: 1525,
      sgstPaise: 1525,
      serviceChargePaise: 0,
      tmcPaise: 0,
      cessPaise: 0,
      lbetPaise: 0,
    });
    // 600 seconds, counted by the database in UTC.
    const seconds = (new Date(made.expiresAtUtc).getTime() - before) / 1000;
    expect(Math.abs(seconds - 600)).toBeLessThan(60);
    const [same] = await t.rows(
      `SELECT COUNT(*) AS n FROM dbo.ShowSeat ss JOIN dbo.SeatHold h ON h.TenantId = ss.TenantId AND h.Id = ss.HoldId
        WHERE h.TenantId = :t AND h.PublicId = :id AND ss.ShowId = h.ShowId AND ss.HoldExpiresAtUtc = h.ExpiresAtUtc`,
      { id: made.id },
    );
    expect(same.n).toBe(3);
    expect(await t.booking.getHold(t.ctx, buyer, made.id)).toEqual(made);
  });

  test("the partner's own hold time wins over the company's", async () => {
    const show = await t.openShow();
    const web = { ...(await t.partner('ONLINE')), holdTtlSeconds: 1200 };
    const made = await hold(web, show, ['A1']);
    expect((new Date(made.expiresAtUtc).getTime() - Date.now()) / 1000).toBeGreaterThan(1000);
  });

  test('the same number of statements for 1 seat and for 10; tax asked once per price', async () => {
    const show = await t.openShow();
    const web = await t.partner('ONLINE');
    const counter = startQueryCounter(getSequelize());
    const run = async (labels) => {
      counter.reset();
      TAX.calls = 0;
      await hold(web, show, labels);
      return [counter.count, TAX.calls];
    };
    try {
      const one = await run(['A1']);
      const nine = await run(['A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9', 'A10']);
      expect(nine).toEqual(one);
      expect(one[1]).toBe(1);
    } finally {
      counter.stop();
    }
  });
});

describe('one hold per guest and show', () => {
  test('a new one replaces the old one: seats and quota move, and a shared seat stays', async () => {
    const show = await t.openShow();
    await t.quota(show.id, t.gold, { limit: 3 });
    const buyer = await t.guest();
    const first = await hold(buyer, show, ['A1', 'A2', 'A3']);
    const second = await hold(buyer, show, ['A3', 'A4', 'B1']);
    expect(await t.seatStates(show.id)).toEqual({ A3: second.id, A4: second.id, B1: second.id });
    expect(await t.used(show.id, t.gold)).toBe(2);
    expect((await t.booking.getHold(t.ctx, buyer, first.id)).status).toBe('RELEASED');
  });

  test('a refused new hold leaves the old one as it was', async () => {
    const show = await t.openShow();
    const buyer = await t.guest();
    const other = await hold(await t.guest(), show, ['A5']);
    const mine = await hold(buyer, show, ['A1', 'A2']);
    expect(await refusal(hold(buyer, show, ['A1', 'A5']))).toEqual({
      code: 'SEATS_UNAVAILABLE',
      details: { seats: [{ seatId: t.ids('A5')[0], label: 'A5' }] },
    });
    expect(await t.seatStates(show.id)).toEqual({ A1: mine.id, A2: mine.id, A5: other.id });
  });

  test('five first holds at the same moment: one is left, with its own seats only', async () => {
    const show = await t.openShow();
    const buyer = await t.guest();
    const pairs = [1, 3, 5, 7, 9].map((n) => [`A${n}`, `A${n + 1}`]);
    const made = (await Promise.allSettled(pairs.map((labels) => hold(buyer, show, labels)))).flatMap((r) => {
      if (r.status === 'fulfilled') return [r.value];
      expect(r.reason.details).toEqual({ reason: 'HOLD_IN_PROGRESS' });
      return [];
    });
    const states = await t.seatStates(show.id);
    const [left] = new Set(Object.values(states));
    expect(Object.values(states)).toEqual([left, left]);
    expect(made.map((h) => h.id)).toContain(left);
    const active = await t.rows(
      "SELECT PublicId FROM dbo.SeatHold WHERE TenantId = :t AND ShowId = :s AND Status = 'ACTIVE'",
      { s: show.id },
    );
    expect(active.map((h) => h.PublicId)).toEqual([left]);
  });

  test('not while its payment may still arrive', async () => {
    const show = await t.openShow();
    const buyer = await t.guest();
    const mine = await hold(buyer, show, ['A1']);
    await t.rows(
      'UPDATE dbo.SeatHold SET PaymentStartedAtUtc = SYSUTCDATETIME() WHERE TenantId = :t AND PublicId = :id',
      { id: mine.id },
    );
    expect(await refusal(hold(buyer, show, ['A2']))).toEqual({
      code: 'CONFLICT',
      details: { reason: 'PAYMENT_IN_PROGRESS' },
    });
    expect(await t.seatStates(show.id)).toEqual({ A1: mine.id });
  });

  test('a session holds at most 20 seats, and one address at most 40 in a show', async () => {
    const tooMany = { code: 'CONFLICT', details: { reason: 'TOO_MANY_HELD' } };
    const buyer = await t.guest();
    const ten = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9', 'A10'];
    await hold(buyer, await t.openShow(), ten);
    await hold(buyer, await t.openShow(), ten);
    expect(await refusal(hold(buyer, await t.openShow(), ['A1']))).toEqual(tooMany);

    const show = await t.openShow();
    await limits('3', '3');
    await hold(await t.guest('same-address'), show, ['A1', 'A2']);
    expect(await refusal(hold(await t.guest('same-address'), show, ['A3', 'A4']))).toEqual(tooMany);
    await hold(await t.guest('another-address'), show, ['A3', 'A4']);
    await limits('10', '40');
  });

  test('one booking always fits the address limit, however low that is set', async () => {
    await limits('10', '3');
    try {
      const show = await t.openShow();
      const row = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9', 'A10'];
      await hold(await t.guest('group'), show, row);
      expect((await refusal(hold(await t.guest('group'), show, ['B1']))).details).toEqual({
        reason: 'TOO_MANY_HELD',
      });
    } finally {
      await limits('10', '40');
    }
  });
});

describe('limits when requests arrive together (D123)', () => {
  const reasons = (results) => [
    ...new Set(results.filter((r) => r.status === 'rejected').map((r) => r.reason.details?.reason)),
  ];

  test('many sessions of one address never hold more than the limit in a show', async () => {
    await limits('6', '6');
    try {
      const show = await t.openShow();
      const pairs = ['A1 A2', 'A3 A4', 'A5 A6', 'A7 A8', 'A9 A10', 'B1 B2', 'B3 B4', 'B5 B6'];
      const buyers = await Promise.all(pairs.map(() => t.guest('one-address')));
      const results = await Promise.allSettled(pairs.map((p, i) => hold(buyers[i], show, p.split(' '))));
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
      expect(reasons(results)).toEqual(['TOO_MANY_HELD']);
      expect(Object.keys(await t.seatStates(show.id))).toHaveLength(6);
    } finally {
      await limits('10', '40');
    }
  });

  test('one session never holds more than its limit over all shows', async () => {
    const buyer = await t.guest();
    const shows = [];
    for (let i = 0; i < 5; i += 1) shows.push(await t.openShow());
    const eight = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8'];
    const results = await Promise.allSettled(shows.map((s) => hold(buyer, s, eight)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
    expect(reasons(results)).toEqual(['TOO_MANY_HELD']);
  });

  test('asking again doesn’t keep the seats for ever: two hold times an hour, released or not', async () => {
    const show = await t.openShow();
    const buyer = await t.guest();
    /** The hold began earlier and still runs. */
    const began = (id, minutes) =>
      t.rows(
        'UPDATE dbo.SeatHold SET CreatedAtUtc = DATEADD(MINUTE, :offset, SYSUTCDATETIME()) WHERE TenantId = :t AND PublicId = :id',
        { id, offset: -minutes },
      );
    const first = await hold(buyer, show, ['A1']);
    await began(first.id, 7);
    const second = await hold(buyer, show, ['A1']); // 7 of 20 minutes used: a whole one still fits
    expect((new Date(second.expiresAtUtc) - Date.now()) / 1000).toBeGreaterThan(550);
    await began(second.id, 10);
    const third = await hold(buyer, show, ['A1']); // 17 used
    expect((new Date(third.expiresAtUtc) - Date.now()) / 1000).toBeLessThan(200);
    await began(third.id, 3);
    await t.booking.release(t.ctx, buyer, third.id);
    expect(await refusal(hold(buyer, show, ['A1']))).toEqual({
      code: 'CONFLICT',
      details: { reason: 'HELD_TOO_LONG' },
    });
    await hold(buyer, await t.openShow(), ['A1']); // another show has its own time
    await hold(await t.guest(), show, ['A1']);
  });

  test('a buyer who can’t get the locks is refused after 2 seconds, not kept waiting', async () => {
    const show = await t.openShow();
    const [first, second] = [await t.guest('shared'), await t.guest('shared')];
    // The second buyer is started out here, so it never runs in the first one's transaction.
    let holdsTheLocks;
    let waited;
    const other = new Promise((resolve) => (holdsTheLocks = resolve)).then(async () => {
      const from = Date.now();
      const refused = await refusal(hold(second, show, ['A2']));
      waited = Date.now() - from;
      return refused;
    });
    await hold(first, show, ['A1'], (fn) =>
      withTransaction(t.ctx, async () => {
        const out = await fn();
        holdsTheLocks();
        expect(await other).toEqual({ code: 'SERVICE_BUSY', details: { reason: 'HOLD_IN_PROGRESS' } });
        return out;
      }),
    );
    expect(waited).toBeGreaterThan(1500);
    expect(waited).toBeLessThan(4500);
    await hold(second, show, ['A2']);
  });
});

describe('prices and staff changes', () => {
  /** Runs `change` once, between the quote and the first claim. */
  const between = (change) => {
    let done = false;
    return async (fn) => {
      if (!done) {
        done = true;
        await change();
      }
      return withTransaction(t.ctx, fn);
    };
  };
  const setPrice = (show, pricePaise) =>
    t.rows(
      'UPDATE dbo.ShowPrice SET PricePaise = :p WHERE TenantId = :t AND ShowId = :s AND SeatCategoryId = :c',
      { p: pricePaise, s: show.id, c: t.gold },
    );

  test('the price changed after the quote: quoted again, once', async () => {
    const show = await t.openShow();
    const web = await t.partner('ONLINE');
    const made = await hold(
      web,
      show,
      ['A1'],
      between(() => setPrice(show, 30000)),
    );
    expect(made.totalPaise).toBe(30000);
    let price = 40000;
    const always = async (fn) => {
      await setPrice(show, (price += 100));
      return withTransaction(t.ctx, fn);
    };
    expect((await refusal(hold(web, show, ['A2'], always))).code).toBe('PRICE_MISMATCH');
    expect(await t.seatStates(show.id)).toEqual({ A1: made.id });
  });

  test('opened again at the same price: taxed again', async () => {
    const show = await t.openShow();
    TAX.calls = 0;
    await hold(
      await t.partner('ONLINE'),
      show,
      ['A1'],
      between(() =>
        t.rows('UPDATE dbo.Show SET OpenedAtUtc = SYSUTCDATETIME() WHERE TenantId = :t AND Id = :s', {
          s: show.id,
        }),
      ),
    );
    expect(TAX.calls).toBe(2);
  });

  test('closed, or its channel closed, after the quote: refused', async () => {
    const show = await t.openShow();
    const web = await t.partner('ONLINE');
    const closeChannel = () =>
      t.rows(
        'UPDATE dbo.ShowSalesChannel SET IsOpen = 0 WHERE TenantId = :t AND ShowId = :s AND SalesChannelId = :c',
        { s: show.id, c: t.web.id },
      );
    expect(await refusal(hold(web, show, ['A1'], between(closeChannel)))).toEqual({
      code: 'CONFLICT',
      details: { reason: 'CHANNEL_CLOSED' },
    });
    const close = () => t.call('post', `/shows/${show.id}/close`, { rowVersion: show.rowVersion });
    expect((await refusal(hold(await t.partner('POS'), show, ['A1'], between(close)))).code).toBe(
      'SHOW_NOT_OPEN',
    );
    expect(await t.seatStates(show.id)).toEqual({});
  });

  test('cancelling a show waits for a hold in progress, and then ends it', async () => {
    const show = await t.openShow();
    let cancelled;
    const web = await t.partner('ONLINE');
    const made = await hold(web, show, ['A1'], (fn) =>
      withTransaction(t.ctx, async () => {
        const out = await fn();
        // On its own connection, and not awaited: it can't get past the show row before this transaction ends.
        cancelled = als.exit(() =>
          refusal(t.call('post', `/shows/${show.id}/cancel`, { rowVersion: show.rowVersion })),
        );
        let ended = false;
        cancelled.then(() => (ended = true));
        await new Promise((r) => setTimeout(r, 1000));
        expect(ended).toBe(false);
        return out;
      }),
    );
    expect((await cancelled).code).toBe('NONE');
    expect((await t.booking.getHold(t.ctx, web, made.id)).status).toBe('RELEASED');
    expect(await t.seatStates(show.id)).toEqual({});
  });

  test('quote refuses to run inside a transaction, claim outside one', async () => {
    const show = await t.openShow();
    const input = { showId: show.id, seatIds: t.ids('A1') };
    const web = await t.partner('ONLINE');
    await expect(withTransaction(t.ctx, () => t.booking.quote(t.ctx, web, input))).rejects.toThrow(
      /before the transaction/,
    );
    const quoted = await t.booking.quote(t.ctx, web, input);
    await expect(t.booking.claim(t.ctx, web, quoted)).rejects.toThrow(/inside the transaction/);
  });
});

describe('when and where a show sells', () => {
  const set = (show, sql) => t.rows(sql, { s: show.id });

  test('each reason a show is not on sale, online and at the box office', async () => {
    const online = await t.partner('ONLINE');
    const pos = await t.partner('POS');
    const cases = [
      // [change, online, box office]
      ['BookingOpensAtUtc = DATEADD(HOUR, 1, SYSUTCDATETIME())', 'SHOW_NOT_OPEN', 'SHOW_NOT_OPEN'],
      ["Status = 'CLOSED'", 'SHOW_NOT_OPEN', 'SHOW_NOT_OPEN'],
      [
        'StartsAtUtc = DATEADD(HOUR, -5, SYSUTCDATETIME()), EndsAtUtc = DATEADD(MINUTE, -1, SYSUTCDATETIME())',
        'SHOW_NOT_OPEN',
        'SHOW_NOT_OPEN',
      ],
      // 5 minutes before the start, with online booking closing 10 minutes before it.
      [
        'StartsAtUtc = DATEADD(MINUTE, 5, SYSUTCDATETIME()), EndsAtUtc = DATEADD(MINUTE, 140, SYSUTCDATETIME()), BookingClosesMinutes = -10',
        'SHOW_NOT_OPEN',
        'NONE',
      ],
      // It started 40 minutes ago and online booking goes on for an hour (D126).
      [
        'StartsAtUtc = DATEADD(MINUTE, -40, SYSUTCDATETIME()), EndsAtUtc = DATEADD(MINUTE, 90, SYSUTCDATETIME()), BookingClosesMinutes = 60',
        'NONE',
        'NONE',
      ],
    ];
    for (const [change, web, boxOffice] of cases) {
      const show = await t.openShow();
      await set(show, 'UPDATE dbo.Show SET ' + change + ' WHERE TenantId = :t AND Id = :s');
      expect([change, (await refusal(hold(online, show, ['A1']))).code]).toEqual([change, web]);
      expect([change, (await refusal(hold(pos, show, ['A2']))).code]).toEqual([change, boxOffice]);
    }
  });

  test('a film refused on the channel, or a channel that is off, sells nothing', async () => {
    const closed = { code: 'CONFLICT', details: { reason: 'CHANNEL_CLOSED' } };
    const show = await t.openShow();
    const web = await t.partner('ONLINE');
    await t.rows(
      'INSERT INTO dbo.MovieSalesChannel (TenantId, MovieId, SalesChannelId, IsAllowed) VALUES (:t, :m, :c, 0)',
      { m: t.movieId, c: t.web.id },
    );
    try {
      expect(await refusal(hold(web, show, ['A1']))).toEqual(closed);
    } finally {
      await t.rows('DELETE FROM dbo.MovieSalesChannel WHERE TenantId = :t AND MovieId = :m', {
        m: t.movieId,
      });
    }
    await t.rows('UPDATE Master.SalesChannel SET IsActive = 0 WHERE TenantId = :t AND SalesChannelId = :c', {
      c: t.web.id,
    });
    try {
      expect(await refusal(hold(web, show, ['A1']))).toEqual(closed);
    } finally {
      await t.rows(
        'UPDATE Master.SalesChannel SET IsActive = 1 WHERE TenantId = :t AND SalesChannelId = :c',
        {
          c: t.web.id,
        },
      );
    }
    expect((await refusal(hold(web, show, ['A1']))).code).toBe('NONE');
  });

  test("a seller on the other side than its channel's sells nothing", async () => {
    const show = await t.openShow();
    const closed = { code: 'CONFLICT', details: { reason: 'CHANNEL_CLOSED' } };
    const online = await t.partner('ONLINE');
    const pos = await t.partner('POS');
    expect(await refusal(hold({ ...online, side: 'POS' }, show, ['A1']))).toEqual(closed);
    expect(await refusal(hold({ ...pos, side: 'ONLINE' }, show, ['A1']))).toEqual(closed);
  });

  test('blocked seats: per side by a rule, on no side by a seat block', async () => {
    const show = await t.openShow();
    const online = await t.partner('ONLINE');
    const pos = await t.partner('POS');
    const [a1, a2] = t.ids('A1', 'A2');
    await t.rows(
      `UPDATE dbo.ShowSeat SET BlockedOnline = 1 WHERE TenantId = :t AND ShowId = :s AND SeatId = :a1;
       UPDATE dbo.ShowSeat SET BlockedPos = 1 WHERE TenantId = :t AND ShowId = :s AND SeatId = :a2;`,
      { s: show.id, a1, a2 },
    );
    expect((await refusal(hold(online, show, ['A1']))).code).toBe('SEATS_UNAVAILABLE');
    expect((await refusal(hold(pos, show, ['A2']))).code).toBe('SEATS_UNAVAILABLE');
    await hold(pos, show, ['A1']);
    await hold(online, show, ['A2']);
    await t.call('post', `/screens/${t.screenId}/seat-blocks`, {
      seatIds: t.ids('A3'),
      reason: 'BROKEN',
      fromUtc: show.startsAtUtc,
      toUtc: show.endsAtUtc,
    });
    for (const seller of [online, pos])
      expect(await refusal(hold(seller, show, ['A3']))).toEqual({
        code: 'SEATS_UNAVAILABLE',
        details: { seats: [{ seatId: t.ids('A3')[0], label: 'A3' }] },
      });
  });

  test('half a couple seat, seats of nowhere, one seat twice, too many', async () => {
    const show = await t.openShow();
    const web = await t.partner('ONLINE');
    expect(await refusal(hold(web, show, ['A10', 'A11']))).toEqual({
      code: 'UNPROCESSABLE',
      details: { reason: 'COUPLE_SEATS', seats: ['A11'] },
    });
    const ask = (seatIds) =>
      refusal(t.booking.hold(t.ctx, web, { showId: show.id, seatIds })).then((r) => r.code);
    expect(await ask([2147483000])).toBe('VALIDATION_ERROR');
    expect(await ask([...t.ids('A1'), ...t.ids('A1')])).toBe('VALIDATION_ERROR');
    expect(await ask([])).toBe('VALIDATION_ERROR');
    expect(await ask(t.ids('A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9', 'A10', 'B1'))).toBe(
      'VALIDATION_ERROR',
    );
    await hold(web, show, ['A11', 'A12']);
    const group = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9', 'A10', 'B1'];
    expect((await hold(await t.partner('POS'), show, group)).seats).toHaveLength(11);
  });
});

describe('online quotas', () => {
  test('no more than the limit, also under load; the box office is not counted', async () => {
    const show = await t.openShow();
    await t.quota(show.id, t.gold, { limit: 4 });
    const web = await t.partner('ONLINE');
    const labels = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8'];
    const got = await Promise.all(labels.map((l) => refusal(hold(web, show, [l]))));
    expect(got.filter((r) => r.code === 'NONE')).toHaveLength(4);
    expect(got.filter((r) => r.details?.reason === 'QUOTA')).toHaveLength(4);
    expect(await t.used(show.id, t.gold)).toBe(4);
    await hold(web, show, ['B1']);
    await hold(await t.partner('POS'), show, ['A9', 'A10']);
    expect(await t.used(show.id, t.gold)).toBe(4);
  });

  test('a hold that ran out and still fills the quota does not stop the next buyer', async () => {
    const show = await t.openShow();
    await t.quota(show.id, t.gold, { limit: 2 });
    const web = await t.partner('ONLINE');
    const old = await hold(web, show, ['A1', 'A2']);
    await t.runOut(old.id);
    const next = await hold(web, show, ['A3', 'A4']);
    expect(await t.seatStates(show.id)).toEqual({ A3: next.id, A4: next.id });
    expect(await t.used(show.id, t.gold)).toBe(2);
  });

  test('a limit of 0 sells nothing online, and the box office still sells', async () => {
    const show = await t.openShow();
    await t.quota(show.id, t.gold, { limit: 0 });
    expect((await refusal(hold(await t.partner('ONLINE'), show, ['A1']))).details?.reason).toBe('QUOTA');
    expect(await t.seatStates(show.id)).toEqual({});
    await hold(await t.partner('POS'), show, ['A1']);
    expect(await t.used(show.id, t.gold)).toBe(0);
  });

  test('changing to a category that is full leaves the own hold and its places as they were', async () => {
    const show = await t.openShow();
    await t.quota(show.id, t.gold, { limit: 5 });
    await t.quota(show.id, t.silver, { limit: 1 });
    await hold(await t.guest(), show, ['B1']);
    const buyer = await t.guest();
    const mine = await hold(buyer, show, ['A1', 'A2']);
    expect((await refusal(hold(buyer, show, ['B2']))).details?.reason).toBe('QUOTA');
    expect(await t.seatStates(show.id)).toMatchObject({ A1: mine.id, A2: mine.id });
    expect((await t.booking.getHold(t.ctx, buyer, mine.id)).status).toBe('ACTIVE');
    expect(await t.used(show.id, t.gold)).toBe(2);
    expect(await t.used(show.id, t.silver)).toBe(1);
  });

  test('a category that opens later is refused until then, and without a limit nothing is counted', async () => {
    const show = await t.openShow();
    await t.quota(show.id, t.gold, { opensAt: new Date(Date.now() + 36e5) });
    await t.quota(show.id, t.silver, { opensAt: new Date(Date.now() - 36e5) });
    const web = await t.partner('ONLINE');
    expect((await refusal(hold(web, show, ['A1']))).details).toMatchObject({
      reason: 'NOT_OPEN_YET',
      categories: [{ seatCategoryId: t.gold }],
    });
    await hold(web, show, ['B1']);
    expect(await t.used(show.id, t.silver)).toBe(0);
  });
});

describe('who may do what', () => {
  test("another company's show, and a cinema the partner may not use, are 404", async () => {
    const show = await t.openShow();
    const input = { showId: show.id, seatIds: t.ids('A1') };
    const [{ id: channelB }] = await t.rows(
      "SELECT SalesChannelId AS id FROM Master.SalesChannel WHERE TenantId = :t AND SalesChannelCode = 'WEB'",
      {},
      t.ctxB,
    );
    const stranger = await t.guest('b', t.ctxB, channelB);
    expect((await refusal(t.booking.hold(t.ctxB, stranger, input))).code).toBe('NOT_FOUND');
    for (const cinemaIds of [[], [t.cinemaId + 1], undefined])
      expect(
        (await refusal(t.booking.hold(t.ctx, { ...(await t.partner('POS')), cinemaIds }, input))).code,
      ).toBe('NOT_FOUND');
    await t.booking.hold(t.ctx, await t.partner('POS', [t.cinemaId]), input);
  });
});

describe('ten more minutes', () => {
  const left = (made) => (new Date(made.expiresAtUtc) - Date.now()) / 1000;
  const more = (seller, id, as = t.ctx) => t.booking.extend(as, seller, id);
  const extensions = (partnerId, n) =>
    t.rows('UPDATE dbo.Partner SET MaxHoldExtensions = :n WHERE TenantId = :t AND Id = :partnerId', {
      partnerId,
      n,
    });

  test('a visitor once: the hold and every seat of it run ten minutes longer', async () => {
    const show = await t.openShow();
    const buyer = await t.guest();
    const mine = await hold(buyer, show, ['A1', 'A2']);
    const longer = await more(buyer, mine.id);
    expect(new Date(longer.expiresAtUtc) - new Date(mine.expiresAtUtc)).toBeGreaterThan(590e3);
    expect(left(longer)).toBeLessThan(1230);
    expect({ ...longer, expiresAtUtc: null }).toEqual({ ...mine, expiresAtUtc: null });
    const [same] = await t.rows(
      `SELECT COUNT(*) AS n FROM dbo.ShowSeat ss JOIN dbo.SeatHold h ON h.TenantId = ss.TenantId AND h.Id = ss.HoldId
        WHERE h.TenantId = :t AND h.PublicId = :id AND ss.ShowId = h.ShowId AND ss.HoldExpiresAtUtc = h.ExpiresAtUtc`,
      { id: mine.id },
    );
    expect(same.n).toBe(2);
    expect(await refusal(more(buyer, mine.id))).toEqual({
      code: 'CONFLICT',
      details: { reason: 'EXTENSION_LIMIT' },
    });
  });

  test('a partner as often as it may, also when it asks several times at once', async () => {
    const show = await t.openShow();
    const pos = await t.partner('POS');
    await extensions(pos.partnerId, 2);
    const mine = await hold(pos, show, ['A1']);
    const all = await Promise.all([1, 2, 3, 4].map(() => refusal(more(pos, mine.id))));
    expect(all.map((r) => r.details?.reason ?? r.code).sort()).toEqual([
      'EXTENSION_LIMIT',
      'EXTENSION_LIMIT',
      'NONE',
      'NONE',
    ]);
    const now = await t.booking.getHold(t.ctx, pos, mine.id);
    expect(Math.abs(left(now) - 1800)).toBeLessThan(60);
  });

  test('not a hold that ran out, was given back, is being paid, or is of somebody else', async () => {
    const show = await t.openShow();
    const buyer = await t.guest();
    const mine = await hold(buyer, show, ['A1']);
    expect((await refusal(more(await t.guest(), mine.id))).code).toBe('NOT_FOUND');
    expect((await refusal(more(buyer, mine.id, t.ctxB))).code).toBe('NOT_FOUND');
    await t.runOut(mine.id);
    expect((await refusal(more(buyer, mine.id))).code).toBe('HOLD_EXPIRED');
    // Somebody else has the seat now, and keeps it.
    const other = await t.guest();
    const theirs = await hold(other, show, ['A1']);
    expect((await refusal(more(buyer, mine.id))).code).toBe('HOLD_EXPIRED');
    expect(await t.seatStates(show.id)).toEqual({ A1: theirs.id });
    await t.rows(
      'UPDATE dbo.SeatHold SET PaymentStartedAtUtc = SYSUTCDATETIME() WHERE TenantId = :t AND PublicId = :id',
      { id: theirs.id },
    );
    expect((await refusal(more(other, theirs.id))).details).toEqual({ reason: 'PAYMENT_IN_PROGRESS' });
    const given = await hold(buyer, show, ['A2']);
    await t.booking.release(t.ctx, buyer, given.id);
    expect((await refusal(more(buyer, given.id))).code).toBe('HOLD_EXPIRED');
  });

  test('giving seats back and asking for more time at the same moment: never held without a hold', async () => {
    const show = await t.openShow();
    const buyer = await t.guest();
    const mine = await hold(buyer, show, ['A1', 'A2']);
    await Promise.all([refusal(more(buyer, mine.id)), t.booking.release(t.ctx, buyer, mine.id)]);
    expect(await t.seatStates(show.id)).toEqual({});
    expect((await t.booking.getHold(t.ctx, buyer, mine.id)).status).toBe('RELEASED');
  });
});

test('a 3D show sells at its price and the 3D extra together; another show at its price alone', async () => {
  const extra = 5000;
  const prices = [
    { seatCategoryId: t.gold, pricePaise: GOLD_PAISE, price3dPaise: extra },
    { seatCategoryId: t.silver, pricePaise: SILVER_PAISE, price3dPaise: 0 },
  ];
  const show = await t.openShow({ prices });
  const buyer = await t.guest();
  expect((await hold(buyer, show, ['A1'])).totalPaise).toBe(GOLD_PAISE);
  const setFormat = (is3D) =>
    t.rows(
      `UPDATE sh SET MovieFormatId = (SELECT MIN(f.Id) FROM dbo.MovieFormat f WHERE f.Is3D = :is3D)
         FROM dbo.Show sh WHERE sh.TenantId = :t AND sh.Id = :id`,
      { id: show.id, is3D },
    );
  await setFormat(1);
  const made = await hold(buyer, show, ['A1', 'B1']);
  expect(made.totalPaise).toBe(GOLD_PAISE + extra + SILVER_PAISE);
});
