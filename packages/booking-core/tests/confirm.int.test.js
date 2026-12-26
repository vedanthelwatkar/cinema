'use strict';
// Turning a hold into a booking, on real SQL Server (docs/booking-engine.md → Confirm).
// Codes to give out before the real, random ones. Before the requires: nothing moves a mock up here.
const mockCodes = [];
jest.mock('../src/ticket', () => {
  const real = jest.requireActual('../src/ticket');
  return { ...real, newBookingCode: () => mockCodes.shift() ?? real.newBookingCode() };
});

const { setTimeout: sleep } = require('node:timers/promises');
const { closeDb, withTransaction, getSequelize } = require('@cbp/db');
const { startQueryCounter } = require('@cbp/db/test/queryCounter');
const { logger } = require('@cbp/common/logger');
const { runBatches } = require('@cbp/common/jobs');
const { RELEASE_EXPIRED_HOLDS, NoBookingError } = require('../src');
const { coreSetup, refusal, GOLD_PAISE, SILVER_PAISE } = require('./coreSetup');

const GSTIN = '27CORES1234S1Z';
let t;
let web;
const hold = (seller, show, labels) =>
  t.booking.hold(t.ctx, seller, { showId: show.id, seatIds: t.ids(...labels) });
const idOf = async (publicId) =>
  (await t.rows('SELECT Id FROM dbo.SeatHold WHERE TenantId = :t AND PublicId = :publicId', { publicId }))[0]
    .Id;
const confirm = async (made, ...rest) => t.booking.confirm(t.ctx, await idOf(made.id), ...rest);
/** Why there is no booking, or 'BOOKED'. */
const outcome = (promise) =>
  promise.then(
    () => 'BOOKED',
    (err) => (err instanceof NoBookingError ? err.outcome : Promise.reject(err)),
  );
const bookings = (show) =>
  t.rows('SELECT * FROM dbo.Booking WHERE TenantId = :t AND ShowId = :showId', { showId: show.id });
const sweep = () => runBatches(RELEASE_EXPIRED_HOLDS, { batchSize: 500, maxBatches: 20 });
const endShow = (show) =>
  t.rows(
    `UPDATE dbo.Show SET StartsAtUtc = DATEADD(HOUR, -4, SYSUTCDATETIME()), EndsAtUtc = DATEADD(MINUTE, -1, SYSUTCDATETIME())
      WHERE TenantId = :t AND Id = :showId`,
    { showId: show.id },
  );
const cancelShow = async (show, cancelBookings = true) => {
  const { rowVersion } = await t.call('get', `/shows/${show.id}`);
  return t.call('post', `/shows/${show.id}/cancel`, { rowVersion, cancelBookings });
};

beforeAll(async () => {
  t = await coreSetup();
  web = await t.partner('ONLINE');
});
afterEach(() => jest.restoreAllMocks());
afterAll(() => closeDb());

test('a paid hold becomes a ticket: seats, price and tax as they were held, the seller and the buyer', async () => {
  const show = await t.openShow();
  await t.quota(show.id, t.gold, { limit: 5 });
  const buyer = await t.guest();
  const held = await hold(buyer, show, ['A1', 'B1']);
  await t.rows(
    `UPDATE dbo.SeatHold SET CustomerName = N'आशा', CustomerMobile = '9876543210' WHERE TenantId = :t AND PublicId = :id`,
    { id: held.id },
  );
  const made = await confirm(held);
  expect(made.created).toBe(true);
  const ticket = await t.booking.getBooking(t.ctx, buyer, made.publicId);
  expect(ticket).toMatchObject({
    id: made.publicId,
    bookingCode: expect.stringMatching(/^[0-9A-HJKMNP-TV-Z]{10}$/),
    status: 'CONFIRMED',
    cancelledAtUtc: null,
    totalPaise: GOLD_PAISE + SILVER_PAISE,
    show: {
      id: show.id,
      cinema: 'Core Cinema',
      screen: 'Screen 1',
      startsAtUtc: show.startsAtUtc,
      timeZone: 'Asia/Kolkata',
    },
    seller: { legalName: 'Core Co' },
  });
  expect(ticket.qr.startsWith(`${ticket.bookingCode}.`)).toBe(true);
  expect(ticket.seats).toEqual(held.seats);
  expect(await t.seatStates(show.id)).toEqual({ A1: 'BOOKED', B1: 'BOOKED' });
  expect((await t.booking.getHold(t.ctx, buyer, held.id)).status).toBe('CONVERTED');
  expect(await t.used(show.id, t.gold)).toBe(1);
  expect((await bookings(show))[0]).toMatchObject({ CustomerName: 'आशा', CustomerMobile: '9876543210' });
});

test('the seller’s GSTIN: the cinema’s own, else the company’s main one in that state, else none', async () => {
  const show = await t.openShow();
  const sold = [];
  const sellerOf = async (publicId) => (await t.booking.getBooking(t.ctx, web, publicId)).seller.gstin;
  const gstin = async (label) => {
    const made = await confirm(await hold(web, show, [label]));
    const seller = await sellerOf(made.publicId);
    sold.push([made.publicId, seller]);
    // One booking for one hold, however many GSTINs the company has.
    expect(await bookings(show)).toHaveLength(sold.length);
    return seller;
  };
  // Registered in another state only: not the seller here.
  await t.rows(
    `INSERT INTO dbo.CompanyGst (TenantId, CompanyId, StateId, Gstin, RegistrationType, IsMain)
     SELECT ci.TenantId, ci.CompanyId, s.StateId, :other, 'REGULAR', 1
       FROM dbo.Cinema ci CROSS APPLY (SELECT TOP 1 StateId FROM Master.State WHERE StateId <> ci.StateId ORDER BY StateId) s
      WHERE ci.TenantId = :t AND ci.Id = :id`,
    { other: `${GSTIN}C`, id: t.cinemaId },
  );
  expect(await gstin('A1')).toBeNull();
  const own = `${GSTIN}A`;
  const [companys, second] = [`${GSTIN}B`, `${GSTIN}D`];
  // Two active ones in the cinema's state (D144).
  await t.rows(
    `INSERT INTO dbo.CompanyGst (TenantId, CompanyId, StateId, Gstin, RegistrationType, IsMain)
     SELECT ci.TenantId, ci.CompanyId, ci.StateId, v.Gstin, 'REGULAR', v.IsMain
       FROM dbo.Cinema ci CROSS JOIN (VALUES (:second, 0), (:companys, 1)) v (Gstin, IsMain)
      WHERE ci.TenantId = :t AND ci.Id = :id`,
    { companys, second, id: t.cinemaId },
  );
  expect(await gstin('A2')).toBe(companys);
  await t.rows('UPDATE dbo.CompanyGst SET IsActive = 0 WHERE TenantId = :t AND Gstin IN (:both)', {
    both: [companys, second],
  });
  expect(await gstin('A4')).toBeNull();
  await t.rows('UPDATE dbo.Cinema SET GstinOverride = :own WHERE TenantId = :t AND Id = :id', {
    own,
    id: t.cinemaId,
  });
  await t.rows('UPDATE dbo.CompanyGst SET IsActive = 1 WHERE TenantId = :t AND Gstin IN (:both)', {
    both: [companys, second],
  });
  expect(await gstin('A3')).toBe(own);
  // The earlier bookings keep the GSTIN they were sold with.
  for (const [publicId, seller] of sold) expect(await sellerOf(publicId)).toBe(seller);
});

test('confirmed many times at once: one booking, and only one says it made it', async () => {
  const show = await t.openShow();
  const held = await hold(web, show, ['A1', 'A2']);
  const record = jest.fn(async () => {});
  const all = await Promise.all(Array.from({ length: 5 }, () => confirm(held, record)));
  expect(all.filter((b) => b.created)).toHaveLength(1);
  expect(new Set(all.map((b) => b.publicId)).size).toBe(1);
  expect(record).toHaveBeenCalledTimes(1);
  expect(await bookings(show)).toHaveLength(1);
});

test('the payment can’t be written: no booking, and the seats are still held', async () => {
  const show = await t.openShow();
  const held = await hold(web, show, ['A1']);
  const broken = async () => {
    throw new Error('payment row');
  };
  await expect(confirm(held, broken)).rejects.toThrow('payment row');
  expect(await bookings(show)).toEqual([]);
  expect(await t.seatStates(show.id)).toEqual({ A1: held.id });
  expect((await confirm(held)).created).toBe(true);
});

test('every price and tax column is copied into its own', async () => {
  const show = await t.openShow();
  const held = await hold(web, show, ['A1', 'B1']);
  const id = await idOf(held.id);
  // Told apart: the test's tax has the same CGST and SGST.
  await t.rows(
    'UPDATE dbo.SeatHoldSeat SET CgstPaise = CgstPaise + 1, SgstPaise = SgstPaise - 1 WHERE TenantId = :t AND HoldId = :id',
    { id },
  );
  const { bookingId } = await confirm(held);
  const OWN = ['Id', 'HoldId', 'BookingId', 'Status', 'CreatedAtUtc', 'UpdatedAtUtc'];
  const lines = async (table, column, value) =>
    (
      await t.rows(`SELECT * FROM dbo.${table} WHERE TenantId = :t AND ${column} = :value ORDER BY SeatId`, {
        value,
      })
    ).map((line) => Object.fromEntries(Object.entries(line).filter(([name]) => !OWN.includes(name))));
  const booked = await lines('BookingSeat', 'BookingId', bookingId);
  const quoted = await lines('SeatHoldSeat', 'HoldId', id);
  expect(booked).toHaveLength(2);
  expect(booked).toEqual(quoted.map((line) => expect.objectContaining({ ...line, ShowId: show.id })));
});

test('a booking code that exists already is made again', async () => {
  const show = await t.openShow();
  const [first, second] = [await hold(web, show, ['A1']), await hold(web, show, ['A2'])];
  mockCodes.push('AAAAAAAAAA', 'AAAAAAAAAA');
  await confirm(first);
  expect((await confirm(second)).created).toBe(true);
  expect(mockCodes).toEqual([]);
  expect(new Set((await bookings(show)).map((b) => b.BookingCode)).size).toBe(2);
});

describe('a hold that ran out', () => {
  test('its seats are still free: a booking', async () => {
    const show = await t.openShow();
    const held = await hold(web, show, ['A1', 'A2']);
    await t.runOut(held.id);
    expect((await confirm(held)).created).toBe(true);
    await sweep();
    expect(await t.seatStates(show.id)).toEqual({ A1: 'BOOKED', A2: 'BOOKED' });
  });

  test('somebody else holds one of them: no booking, and theirs is untouched', async () => {
    const show = await t.openShow();
    const held = await hold(web, show, ['A1', 'A2']);
    await t.runOut(held.id);
    const next = await hold(await t.guest(), show, ['A2']);
    expect(await outcome(confirm(held))).toBe('SEATS_LOST');
    expect(await t.seatStates(show.id)).toEqual({ A1: held.id, A2: next.id });
    expect((await confirm(next)).created).toBe(true);
    // Bought by now, which is nothing broken: no alarm.
    const alarm = jest.spyOn(logger, 'error');
    expect(await outcome(confirm(held))).toBe('SEATS_LOST');
    expect(alarm).not.toHaveBeenCalled();
    expect(await bookings(show)).toHaveLength(1);
  });

  test('swept or released: no booking', async () => {
    const show = await t.openShow();
    const [swept, released] = [await hold(web, show, ['A1']), await hold(web, show, ['A2'])];
    await t.runOut(swept.id);
    await sweep();
    await t.booking.release(t.ctx, web, released.id);
    expect(await outcome(confirm(swept))).toBe('HOLD_ENDED');
    expect(await outcome(confirm(released))).toBe('HOLD_ENDED');
    expect(await t.seatStates(show.id)).toEqual({});
  });
});

describe('the show', () => {
  test('sale closed meanwhile: a booking; over: none, but a booking made in time is still found', async () => {
    const show = await t.openShow();
    const [first, second, late] = [
      await hold(web, show, ['A1']),
      await hold(web, show, ['A2']),
      await hold(web, show, ['A3']),
    ];
    const made = await confirm(first);
    await t.rows("UPDATE dbo.Show SET Status = 'CLOSED' WHERE TenantId = :t AND Id = :showId", {
      showId: show.id,
    });
    expect((await confirm(second)).created).toBe(true);
    await endShow(show);
    expect(await outcome(confirm(late))).toBe('SHOW_OVER');
    expect(await confirm(first)).toEqual({ ...made, created: false });
  });

  test('cancelled: no booking', async () => {
    const show = await t.openShow();
    const held = await hold(web, show, ['A1']);
    await cancelShow(show);
    expect(await outcome(confirm(held))).toBe('SHOW_CANCELLED');
    expect(await refusal(confirm(held))).toMatchObject({ code: 'SHOW_NOT_OPEN' });
  });
});

describe('at the same moment', () => {
  test('as a release and the sweeper: one of them wins whole, and the quota is right', async () => {
    for (let round = 0; round < 6; round += 1) {
      const show = await t.openShow();
      await t.quota(show.id, t.gold, { limit: 5 });
      const held = await hold(web, show, ['A1', 'A2']);
      if (round % 2) await t.runOut(held.id);
      const [won] = await Promise.all([
        outcome(confirm(held)),
        round % 2 ? sweep() : t.booking.release(t.ctx, web, held.id),
      ]);
      const booked = won === 'BOOKED';
      expect(['BOOKED', 'HOLD_ENDED']).toContain(won);
      expect(await t.seatStates(show.id)).toEqual(booked ? { A1: 'BOOKED', A2: 'BOOKED' } : {});
      expect(await bookings(show)).toHaveLength(booked ? 1 : 0);
      expect(await t.used(show.id, t.gold)).toBe(booked ? 2 : 0);
    }
  });

  test('as cancelling the show: never a confirmed booking on a cancelled show', async () => {
    for (let round = 0; round < 4; round += 1) {
      const show = await t.openShow();
      const held = await hold(web, show, ['A1']);
      // Without agreeing to cancel bookings, staff are refused when the booking was first.
      const agreed = round % 2 === 0;
      const [won, refused] = await Promise.all([
        outcome(confirm(held)),
        cancelShow(show, agreed).then(
          () => false,
          (err) => /HAS_BOOKINGS/.test(err.message) || Promise.reject(err),
        ),
      ]);
      expect(['BOOKED', 'SHOW_CANCELLED']).toContain(won);
      expect(refused).toBe(won === 'BOOKED' && !agreed);
      const booked = refused ? ['CONFIRMED'] : ['CANCELLED'];
      expect((await bookings(show)).map((b) => b.Status)).toEqual(won === 'BOOKED' ? booked : []);
      expect(await t.seatStates(show.id)).toEqual(refused ? { A1: 'BOOKED' } : {});
    }
  });

  /** Is it still waiting, half a second on? */
  const waits = async (promise) =>
    (await Promise.race([promise.then(() => 'done'), sleep(500).then(() => 'waiting')])) === 'waiting';
  const gate = () => {
    let open;
    const opened = new Promise((resolve) => {
      open = resolve;
    });
    return { open, opened };
  };

  test('a cancel that comes during a confirm waits for it, and sees the booking', async () => {
    const show = await t.openShow();
    const held = await hold(web, show, ['A1']);
    const [inside, go] = [gate(), gate()];
    const confirming = confirm(held, async () => {
      inside.open();
      await go.opened;
    });
    await Promise.race([inside.opened, confirming]);
    const cancelling = cancelShow(show);
    const waited = await waits(cancelling);
    go.open();
    expect(waited).toBe(true);
    expect((await confirming).created).toBe(true);
    await cancelling;
    expect((await bookings(show)).map((b) => b.Status)).toEqual(['CANCELLED']);
  });

  test('a confirm that comes during a cancel waits for it, and gives no booking', async () => {
    const show = await t.openShow();
    const held = await hold(web, show, ['A1']);
    const [inside, go] = [gate(), gate()];
    const cancelling = withTransaction(t.ctx, async () => {
      await t.rows(
        "UPDATE dbo.Show SET Status = 'CANCELLED', CancelledAtUtc = SYSUTCDATETIME() OUTPUT INSERTED.Id WHERE TenantId = :t AND Id = :showId",
        { showId: show.id },
      );
      inside.open();
      await go.opened;
    });
    await Promise.race([inside.opened, cancelling]);
    const confirming = outcome(confirm(held));
    const waited = await waits(confirming);
    go.open();
    await cancelling;
    expect(waited).toBe(true);
    expect(await confirming).toBe('SHOW_CANCELLED');
    expect(await bookings(show)).toEqual([]);
  });

  test('as many other buyers of the show: everybody gets the own seats', async () => {
    const show = await t.openShow();
    const labels = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'B1', 'B2', 'B3', 'B4'];
    const held = [];
    for (const label of labels) held.push(await hold(web, show, [label]));
    const made = await Promise.all(held.map((h) => confirm(h)));
    expect(made.every((b) => b.created)).toBe(true);
    expect(new Set((await bookings(show)).map((b) => b.BookingCode)).size).toBe(labels.length);
  });
});

test('a seat that was sold although ShowSeat said it was held: refused, and somebody is told', async () => {
  const show = await t.openShow();
  await confirm(await hold(web, show, ['A1']));
  // What no code of ours does: the seat looks free again while its booking stands.
  await t.rows(
    "UPDATE dbo.ShowSeat SET Status = 'AVAILABLE', BookingId = NULL WHERE TenantId = :t AND ShowId = :showId",
    { showId: show.id },
  );
  const alarm = jest.spyOn(logger, 'error').mockReturnValue(logger);
  const again = await hold(web, show, ['A1']);
  expect(await outcome(confirm(again))).toBe('SEATS_LOST');
  expect(alarm).toHaveBeenCalledWith(
    'a held seat is booked already',
    expect.objectContaining({ showId: show.id }),
  );
  expect(await bookings(show)).toHaveLength(1);
});

test('only one’s own: another guest’s, partner’s and company’s booking is 404', async () => {
  const show = await t.openShow();
  const buyer = await t.guest();
  const held = await hold(buyer, show, ['A1']);
  const { publicId } = await confirm(held);
  const atCounter = await t.partner('POS');
  const sold = (await confirm(await hold(atCounter, show, ['A2']))).publicId;
  for (const [ctx, seller, id] of [
    [t.ctx, await t.guest(), publicId],
    [t.ctx, web, publicId],
    [t.ctx, buyer, sold],
    [t.ctx, { ...atCounter, cinemaIds: [t.cinemaId + 1] }, sold],
    [t.ctxB, buyer, publicId],
    [t.ctx, buyer, 'not-an-id'],
  ])
    expect((await refusal(t.booking.getBooking(ctx, seller, id))).code).toBe('NOT_FOUND');
  // Another company can't confirm it either: for them there is no such hold.
  await expect(t.booking.confirm(t.ctxB, await idOf(held.id))).rejects.toThrow('of this company');
});

test('a booking of many seats takes as many queries as one of one seat', async () => {
  const show = await t.openShow();
  const queries = async (labels) => {
    const id = await idOf((await hold(web, show, labels)).id);
    const counter = startQueryCounter(getSequelize());
    const { publicId } = await withTransaction(t.ctx, () => t.booking.confirm(t.ctx, id));
    await t.booking.getBooking(t.ctx, web, publicId);
    return counter.stop();
  };
  expect(await queries(['A1', 'A2', 'A3', 'A4', 'A5', 'A6'])).toBe(await queries(['B1']));
});
