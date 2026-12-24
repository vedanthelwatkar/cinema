'use strict';
// Cancelling a show, or taking it off sale, when seats are held or sold, on real SQL Server
// (docs/booking-engine.md → Cancelling a show). Bookings are written by the fixture until confirm exists.
const { closeDb, withTransaction } = require('@cbp/db');
const { runBatches } = require('@cbp/common/jobs');
const { takeSeats } = require('../../../scripts/integration/fixtures');
const { RELEASE_EXPIRED_HOLDS, countBookings, endShowSales } = require('../src');
const { coreSetup, refusal } = require('./coreSetup');

let t;
let hold;
beforeAll(async () => {
  t = await coreSetup();
  hold = (seller, show, labels) =>
    t.booking.hold(t.ctx, seller, { showId: show.id, seatIds: t.ids(...labels) });
});
afterAll(() => closeDb());

const act = (show, name, extra) =>
  t.call('post', `/shows/${show.id}/${name}`, { rowVersion: show.rowVersion, ...extra });
const sell = (show, ...labels) =>
  takeSeats(t.ctx, { showId: show.id, seatIds: t.ids(...labels), booked: true });
const bookings = (show) =>
  t.rows(
    `SELECT b.Status, b.CancelReason, b.CancelledBy,
            (SELECT COUNT(*) FROM dbo.BookingSeat s WHERE s.TenantId = b.TenantId AND s.BookingId = b.Id AND s.Status = b.Status) AS Seats
       FROM dbo.Booking b WHERE b.TenantId = :t AND b.ShowId = :s ORDER BY b.Id`,
    { s: show.id },
  );
const seatRows = async (show) =>
  (
    await t.rows('SELECT COUNT(*) AS n FROM dbo.ShowSeat WHERE TenantId = :t AND ShowId = :s', { s: show.id })
  )[0].n;

test('a show with bookings: asked first, then bookings, holds, quota and seats all end; another show is untouched', async () => {
  const [show, other] = [await t.openShow(), await t.openShow()];
  await t.quota(show.id, t.gold, { limit: 8 });
  await sell(show, 'A1', 'A2');
  await sell(show, 'B1');
  await sell(other, 'A1');
  const web = await t.partner('ONLINE');
  const [live, old] = [await hold(web, show, ['A3']), await hold(web, show, ['A4', 'A5'])];
  await t.runOut(old.id);

  const asked = await refusal(act(show, 'cancel'));
  expect(asked.code).toMatch(/409.*HAS_BOOKINGS.*"bookings":2/);
  expect((await t.booking.getHold(t.ctx, web, live.id)).status).toBe('ACTIVE');
  expect(await t.used(show.id, t.gold)).toBe(3);

  const done = await act(show, 'cancel', { cancelBookings: true });
  expect(done).toMatchObject({ status: 'CANCELLED', screenLayoutId: show.screenLayoutId });
  const gone = { Status: 'CANCELLED', CancelReason: 'Show cancelled', CancelledBy: `staff:${t.A.adminId}` };
  expect(await bookings(show)).toEqual([
    { ...gone, Seats: 2 },
    { ...gone, Seats: 1 },
  ]);
  expect((await t.booking.getHold(t.ctx, web, live.id)).status).toBe('RELEASED');
  expect((await t.booking.getHold(t.ctx, web, old.id)).status).toBe('EXPIRED');
  expect(await t.seatStates(show.id)).toEqual({});
  expect(await seatRows(show)).toBe(18);
  expect(await t.used(show.id, t.gold)).toBe(0);
  expect((await bookings(other)).map((b) => b.Status)).toEqual(['CONFIRMED']);
  expect(Object.keys(await t.seatStates(other.id))).toEqual(['A1']);
  // Nothing is left for the expiry job to give back a second time.
  await runBatches(RELEASE_EXPIRED_HOLDS, { batchSize: 500, maxBatches: 20 });
  expect(await t.used(show.id, t.gold)).toBe(0);
});

test('only held seats: cancelling ends the hold and the show gives up its seats and layout', async () => {
  const show = await t.openShow();
  const buyer = await t.guest();
  const mine = await hold(buyer, show, ['A1']);
  expect((await refusal(act(show, 'take-off-sale'))).code).toContain('SEATS_SOLD');
  expect(await act(show, 'cancel')).toMatchObject({ status: 'CANCELLED', screenLayoutId: null });
  expect(await seatRows(show)).toBe(0);
  expect((await t.booking.getHold(t.ctx, buyer, mine.id)).status).toBe('RELEASED');
  expect((await refusal(hold(buyer, show, ['A1']))).code).toBe('SHOW_NOT_OPEN');
});

test('a show whose only booking was cancelled is never a draft again and keeps its seats', async () => {
  const show = await t.openShow();
  const { bookingId } = await sell(show, 'A1');
  await t.rows(
    `UPDATE dbo.Booking SET Status = 'CANCELLED', CancelledAtUtc = SYSUTCDATETIME() WHERE TenantId = :t AND Id = :b;
     UPDATE dbo.BookingSeat SET Status = 'CANCELLED' WHERE TenantId = :t AND BookingId = :b;
     UPDATE dbo.ShowSeat SET Status = 'AVAILABLE', BookingId = NULL WHERE TenantId = :t AND ShowId = :s;`,
    { b: bookingId, s: show.id },
  );
  expect((await refusal(act(show, 'take-off-sale'))).code).toMatch(/HAS_BOOKINGS.*"bookings":1/);
  expect((await act(show, 'cancel')).screenLayoutId).toBe(show.screenLayoutId);
  expect(await seatRows(show)).toBe(18);
});

test('cancelling while many people buy: no seat stays held on the cancelled show', async () => {
  for (let round = 0; round < 3; round += 1) {
    const show = await t.openShow();
    await sell(show, 'B6');
    const web = await t.partner('ONLINE');
    const buys = Array.from({ length: 10 }, (_, i) => refusal(hold(web, show, [`A${i + 1}`])));
    const [cancelled, ...bought] = await Promise.all([
      act(show, 'cancel', { cancelBookings: true }),
      ...buys,
    ]);
    expect(cancelled.status).toBe('CANCELLED');
    for (const b of bought) expect(['NONE', 'SHOW_NOT_OPEN']).toContain(b.code);
    expect(await t.seatStates(show.id)).toEqual({});
    const [{ n }] = await t.rows(
      "SELECT COUNT(*) AS n FROM dbo.SeatHold WHERE TenantId = :t AND ShowId = :s AND Status = 'ACTIVE'",
      { s: show.id },
    );
    expect(n).toBe(0);
  }
}, 60000);

test("another company can't cancel the show or its bookings", async () => {
  const show = await t.openShow();
  await sell(show, 'A1');
  await withTransaction(t.ctxB, async () => {
    expect(await countBookings(t.ctxB, show.id)).toEqual({ total: 0, confirmed: 0 });
    expect(await endShowSales(t.ctxB, show.id, { by: 'staff:1', reason: 'x' })).toEqual({
      holds: 0,
      bookings: 0,
      seats: 0,
    });
  });
  expect((await bookings(show)).map((b) => b.Status)).toEqual(['CONFIRMED']);
});
