'use strict';
// Giving seats back, holds that run out, and the seat map, on real SQL Server (docs/booking-engine.md).
const { closeDb, withTransaction, getSequelize } = require('@cbp/db');
const { als } = require('@cbp/db/cls');
const { startQueryCounter } = require('@cbp/db/test/queryCounter');
const { runBatches } = require('@cbp/common/jobs');
const { RELEASE_EXPIRED_HOLDS, endExpiredHolds } = require('../src');
const { coreSetup, refusal, GOLD_PAISE, SILVER_PAISE } = require('./coreSetup');

let t;
let hold;
const sweep = () => runBatches(RELEASE_EXPIRED_HOLDS, { batchSize: 500, maxBatches: 20 });
beforeAll(async () => {
  t = await coreSetup();
  hold = (seller, show, labels) =>
    t.booking.hold(t.ctx, seller, { showId: show.id, seatIds: t.ids(...labels) });
});
afterAll(() => closeDb());

describe('release', () => {
  test('seats and quota come back once, however often it is asked', async () => {
    const show = await t.openShow();
    await t.quota(show.id, t.gold, { limit: 5 });
    const buyer = await t.guest();
    const other = await hold(await t.guest(), show, ['A9']);
    const mine = await hold(buyer, show, ['A1', 'A2', 'B1']);
    const out = await Promise.all([1, 2, 3, 4].map(() => t.booking.release(t.ctx, buyer, mine.id)));
    expect(out.map((h) => h.status)).toEqual(Array(4).fill('RELEASED'));
    expect(await t.seatStates(show.id)).toEqual({ A9: other.id });
    expect(await t.used(show.id, t.gold)).toBe(1);
  });

  test('a hold that ran out ends as expired, also when it is released', async () => {
    const show = await t.openShow();
    const buyer = await t.guest();
    const mine = await hold(buyer, show, ['A1']);
    await t.runOut(mine.id);
    expect((await t.booking.release(t.ctx, buyer, mine.id)).status).toBe('EXPIRED');
    expect(await t.seatStates(show.id)).toEqual({});
  });

  test("only one's own: another guest's, another partner's and another company's hold is 404", async () => {
    const show = await t.openShow();
    const buyer = await t.guest();
    const pos = await t.partner('POS');
    const mine = await hold(buyer, show, ['A1']);
    const atCounter = await hold(pos, show, ['A2']);
    const tries = [
      [t.ctx, await t.guest(), mine.id],
      [t.ctx, pos, mine.id],
      [t.ctx, buyer, atCounter.id],
      [t.ctx, await t.partner('POS'), atCounter.id],
      [t.ctx, { ...pos, cinemaIds: [t.cinemaId + 1] }, atCounter.id],
      [t.ctxB, buyer, mine.id],
      [t.ctx, buyer, 'not-an-id'],
    ];
    for (const [ctx, seller, id] of tries) {
      expect((await refusal(t.booking.release(ctx, seller, id))).code).toBe('NOT_FOUND');
      expect((await refusal(t.booking.getHold(ctx, seller, id))).code).toBe('NOT_FOUND');
    }
    expect(await t.seatStates(show.id)).toEqual({ A1: mine.id, A2: atCounter.id });
  });

  test('a release never waits for the seats of another buyer', async () => {
    const show = await t.openShow();
    const web = await t.partner('ONLINE');
    const [a, b] = [await hold(web, show, ['A1', 'A3']), await hold(web, show, ['A2', 'A4'])];
    await withTransaction(t.ctx, async () => {
      await t.booking.release(t.ctx, web, a.id);
      // On its own connection, while the first one still has its locks.
      await als.exit(() => t.booking.release(t.ctx, web, b.id));
    });
    expect(await t.seatStates(show.id)).toEqual({});
  }, 20000);

  test('a seat blocked while it was held is still blocked afterwards', async () => {
    const show = await t.openShow();
    const web = await t.partner('ONLINE');
    const mine = await hold(web, show, ['A8']);
    await t.call('post', `/screens/${t.screenId}/seat-blocks`, {
      seatIds: t.ids('A8'),
      reason: 'BROKEN',
      fromUtc: show.startsAtUtc,
      toUtc: show.endsAtUtc,
    });
    await t.booking.release(t.ctx, web, mine.id);
    expect(await t.seatStates(show.id)).toEqual({});
    expect((await refusal(hold(web, show, ['A8']))).code).toBe('SEATS_UNAVAILABLE');
  });
});

describe('holds that ran out', () => {
  test('the sweeper ends them, gives back seats and quota, and leaves the others alone', async () => {
    await sweep(); // whatever other tests left
    const [one, two] = [await t.openShow(), await t.openShow()];
    await t.quota(one.id, t.gold, { limit: 6 });
    const web = await t.partner('ONLINE');
    const old = [
      await hold(web, one, ['A1', 'A2']),
      await hold(web, one, ['A3', 'B1']),
      await hold(web, two, ['A1']),
    ];
    const live = await hold(web, one, ['A5']);
    for (const h of old) await t.runOut(h.id);
    expect((await sweep()).expired).toBe(3);
    expect(await t.seatStates(one.id)).toEqual({ A5: live.id });
    expect(await t.seatStates(two.id)).toEqual({});
    expect(await t.used(one.id, t.gold)).toBe(1);
    expect((await t.booking.getHold(t.ctx, web, old[0].id)).status).toBe('EXPIRED');
    expect((await sweep()).expired).toBe(0);
  });

  test('a seat that ran out twice before a run is freed once, and only its show’s holds end when asked for one show', async () => {
    await sweep();
    const [one, two] = [await t.openShow(), await t.openShow()];
    await t.quota(one.id, t.gold, { limit: 6 });
    const web = await t.partner('ONLINE');
    const first = await hold(web, one, ['A1', 'A2']);
    await t.runOut(first.id);
    const second = await hold(web, one, ['A2', 'A3']);
    await t.runOut(second.id);
    const elsewhere = await hold(web, two, ['A1']);
    await t.runOut(elsewhere.id);
    expect(await withTransaction(t.ctx, () => endExpiredHolds(t.ctx, one.id))).toBe(2);
    expect(await t.seatStates(one.id)).toEqual({});
    expect(await t.used(one.id, t.gold)).toBe(0);
    expect((await sweep()).expired).toBe(1);
  });

  test('one run ends the holds of two companies, each with its own seats and quota', async () => {
    // What other suites, or a run that was stopped, left behind.
    await sweep();
    const other = await coreSetup();
    const held = [];
    for (const c of [t, other]) {
      const show = await c.openShow();
      await c.quota(show.id, c.gold, { limit: 5 });
      const input = { showId: show.id, seatIds: c.ids('A1', 'A2') };
      const old = await c.booking.hold(c.ctx, await c.partner('ONLINE'), input);
      await c.runOut(old.id);
      held.push([c, show]);
    }
    expect((await sweep()).expired).toBe(2);
    for (const [c, show] of held) {
      expect(await c.seatStates(show.id)).toEqual({});
      expect(await c.used(show.id, c.gold)).toBe(0);
    }
  }, 60000);

  test('2 of its 3 seats were taken by others: 1 seat freed, 3 places given back', async () => {
    const show = await t.openShow();
    await t.quota(show.id, t.gold, { limit: 10 });
    const web = await t.partner('ONLINE');
    const old = await hold(web, show, ['A1', 'A2', 'A3']);
    await t.runOut(old.id);
    const next = await hold(web, show, ['A1', 'A2']);
    expect(await t.used(show.id, t.gold)).toBe(5);
    await sweep();
    expect(await t.seatStates(show.id)).toEqual({ A1: next.id, A2: next.id });
    expect(await t.used(show.id, t.gold)).toBe(2);
  });

  test('sweeper, release and a new buyer at the same moment: everything comes back exactly once', async () => {
    const show = await t.openShow();
    await t.quota(show.id, t.gold, { limit: 10 });
    const web = await t.partner('ONLINE');
    for (let round = 0; round < 8; round += 1) {
      const old = await hold(web, show, ['A1', 'A2', 'A3']);
      await t.runOut(old.id);
      const [next] = await Promise.all([
        hold(web, show, ['A2', 'A4']),
        sweep(),
        t.booking.release(t.ctx, web, old.id),
        sweep(),
      ]);
      // A sweep may have skipped the hold while the release had it, never the other way round.
      expect(await t.seatStates(show.id)).toEqual({ A2: next.id, A4: next.id });
      expect(await t.used(show.id, t.gold)).toBe(2);
      await t.booking.release(t.ctx, web, next.id);
      expect(await t.used(show.id, t.gold)).toBe(0);
    }
  });
});

test('taken off sale and opened again with a hold that ran out left over: nothing breaks later', async () => {
  const show = await t.openShow();
  await t.quota(show.id, t.gold, { limit: 5 });
  const web = await t.partner('ONLINE');
  const old = await hold(web, show, ['A1', 'A2', 'A3']);
  await t.runOut(old.id);
  // Somebody else takes the same seats and gives them back: the first hold is ACTIVE without a seat.
  await t.booking.release(t.ctx, web, (await hold(web, show, ['A1', 'A2', 'A3'])).id);
  const draft = await t.call('post', `/shows/${show.id}/take-off-sale`, { rowVersion: show.rowVersion });
  expect((await t.booking.getHold(t.ctx, web, old.id)).status).toBe('EXPIRED');
  const again = await t.call('post', `/shows/${show.id}/open`, { rowVersion: draft.rowVersion });
  await t.quota(show.id, t.gold, { limit: 5 });
  await sweep();
  expect(await t.used(show.id, t.gold)).toBe(0);
  const live = await hold(web, show, ['A1']);
  expect(
    (await refusal(t.call('post', `/shows/${show.id}/take-off-sale`, { rowVersion: again.rowVersion }))).code,
  ).toContain('SEATS_SOLD');
  expect(await t.seatStates(show.id)).toEqual({ A1: live.id });
});

describe('seat map', () => {
  test("every letter belongs to the same seat in the layout; the status doesn't say who has it", async () => {
    const show = await t.openShow();
    const buyer = await t.guest();
    const gone = await hold(await t.partner('ONLINE'), show, ['A7']);
    await t.runOut(gone.id);
    await hold(buyer, show, ['A2', 'B3']);
    await t.rows(
      'UPDATE dbo.ShowSeat SET BlockedOnline = 1 WHERE TenantId = :t AND ShowId = :s AND SeatId = :a4',
      {
        s: show.id,
        a4: t.ids('A4')[0],
      },
    );
    await t.call('post', `/screens/${t.screenId}/seat-blocks`, {
      seatIds: t.ids('A5'),
      reason: 'BROKEN',
      fromUtc: show.startsAtUtc,
      toUtc: show.endsAtUtc,
    });
    const layout = await t.booking.showLayout(t.ctx, buyer, show.id);
    expect(layout.grid).toEqual({ rows: 2, cols: 12 });
    expect(layout.categories.map((c) => c.name)).toEqual(['Gold', 'Silver']);
    expect(layout.seats).toHaveLength(18);
    expect(layout.seats.find((s) => s[4] === 'B3')).toEqual([t.ids('B3')[0], 2, 1, 1, 'B3']);
    const [a11, a12] = t.ids('A11', 'A12');
    expect(layout.couples).toEqual({ [a11]: 1, [a12]: 1 });
    expect(layout.seatTypes).toEqual({ [a11]: 'COUPLE', [a12]: 'COUPLE' });

    const letters = async (seller) => {
      const { seats } = await t.booking.showStatus(t.ctx, seller, show.id);
      expect(seats).toHaveLength(18);
      return Object.fromEntries(layout.seats.map((s, i) => [s[4], seats[i]]).filter(([, l]) => l !== 'A'));
    };
    expect(await letters(buyer)).toEqual({ A2: 'T', B3: 'T', A4: 'T', A5: 'T' });
    expect(await letters(await t.partner('POS'))).toEqual({ A2: 'T', B3: 'T', A5: 'B' });
    await t.rows('UPDATE dbo.Cinema SET ShowBrokenSeatsOnline = 1 WHERE TenantId = :t');
    expect(await letters(buyer)).toEqual({ A2: 'T', B3: 'T', A4: 'T', A5: 'B' });
  });

  test('prices, and whether a category is open on this channel or its quota is used up', async () => {
    const show = await t.openShow();
    const opensAt = new Date(Date.now() + 36e5);
    await t.quota(show.id, t.gold, { limit: 1 });
    await t.quota(show.id, t.silver, { opensAt });
    const buyer = await t.guest();
    await hold(buyer, show, ['A1']);
    expect(await t.booking.showStatus(t.ctx, buyer, show.id)).toMatchObject({
      onSale: true,
      categories: [
        { seatCategoryId: t.gold, pricePaise: GOLD_PAISE, opensAtUtc: null, soldOut: true },
        {
          seatCategoryId: t.silver,
          pricePaise: SILVER_PAISE,
          opensAtUtc: opensAt.toISOString(),
          soldOut: false,
        },
      ],
    });
    const pos = await t.booking.showStatus(t.ctx, await t.partner('POS'), show.id);
    expect(pos.categories.map((c) => [c.opensAtUtc, c.soldOut])).toEqual([
      [null, false],
      [null, false],
    ]);
  });

  test('404 for another company, another cinema, a closed channel and a draft; a fixed number of queries', async () => {
    const show = await t.openShow();
    const buyer = await t.guest();
    const pos = await t.partner('POS');
    const counter = startQueryCounter(getSequelize());
    try {
      await t.booking.showLayout(t.ctx, buyer, show.id);
      // Show, channel, grid, categories, seats: the same for a show of any size.
      expect(counter.queries.filter((q) => /^\s*SELECT/i.test(q))).toHaveLength(5);
    } finally {
      counter.stop();
    }
    for (const read of [t.booking.showLayout, t.booking.showStatus]) {
      expect((await refusal(read(t.ctxB, buyer, show.id))).code).toBe('NOT_FOUND');
      expect((await refusal(read(t.ctx, { ...pos, cinemaIds: [] }, show.id))).code).toBe('NOT_FOUND');
    }
    await t.rows(
      'UPDATE dbo.ShowSalesChannel SET IsOpen = 0 WHERE TenantId = :t AND ShowId = :s AND SalesChannelId = :c',
      { s: show.id, c: t.web.id },
    );
    expect((await refusal(t.booking.showStatus(t.ctx, buyer, show.id))).code).toBe('NOT_FOUND');
    expect((await t.booking.showStatus(t.ctx, pos, show.id)).onSale).toBe(true);
    await t.call('post', `/shows/${show.id}/take-off-sale`, { rowVersion: show.rowVersion });
    expect((await refusal(t.booking.showLayout(t.ctx, pos, show.id))).code).toBe('NOT_FOUND');
  });
});
