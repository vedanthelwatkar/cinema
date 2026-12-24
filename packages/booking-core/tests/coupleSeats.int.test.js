'use strict';
// A couple seat is blocked, closed by a seat rule and released as a pair (D122): half a pair would look free on
// the seat map and in the show list, and be refused to everyone. A11 and A12 are the couple of coreSetup.
const { closeDb } = require('@cbp/db');
const { coreSetup, refusal } = require('./coreSetup');

let t;
beforeAll(async () => {
  t = await coreSetup();
});
afterAll(() => closeDb());

const blocksPath = () => `/screens/${t.screenId}/seat-blocks`;
const block = (show, labels, reason = 'BROKEN') =>
  t.call('post', blocksPath(), {
    seatIds: t.ids(...labels),
    reason,
    fromUtc: show.startsAtUtc,
    toUtc: show.endsAtUtc,
  });
/** The labels a seller can't have. */
async function gone(seller, show) {
  const { seats } = await t.booking.showLayout(t.ctx, seller, show.id);
  const status = await t.booking.showStatus(t.ctx, seller, show.id);
  return seats.filter((_, i) => status.seats[i] !== 'A').map((s) => s[4]);
}
const active = async () => (await t.call('get', `${blocksPath()}?active=true`)).items;

test('blocking or releasing one half does both; other seats and other reasons stay as they are', async () => {
  const show = await t.openShow();
  const buyer = await t.guest();
  const made = await block(show, ['A11', 'A1']);
  expect(made.items.map((b) => b.seatLabel).sort()).toEqual(['A1', 'A11', 'A12']);
  await block(show, ['A12'], 'VIP');
  expect(await gone(buyer, show)).toEqual(['A1', 'A11', 'A12']);

  // The half that was not asked for is the one released.
  const other = made.items.find((b) => b.seatLabel === 'A12');
  await t.call('post', `${blocksPath()}/${other.id}/release`);
  const left = await active();
  expect(left.map((b) => [b.seatLabel, b.reason]).sort()).toEqual([
    ['A1', 'BROKEN'],
    ['A11', 'VIP'],
    ['A12', 'VIP'],
  ]);
  expect(await gone(buyer, show)).toEqual(['A1', 'A11', 'A12']);

  const vip = left.find((b) => b.reason === 'VIP');
  expect(await t.call('post', `${blocksPath()}/release`, { blockIds: [vip.id] })).toEqual({ released: 2 });
  expect(await gone(buyer, show)).toEqual(['A1']);
  const pair = { showId: show.id, seatIds: t.ids('A11', 'A12') };
  expect((await refusal(t.booking.hold(t.ctx, buyer, pair))).code).toBe('NONE');
});

test('a seat rule for one half closes both on that side only', async () => {
  const path = `/cinemas/${t.cinemaId}/seat-channel-rules`;
  const { rowVersion } = await t.call('get', path);
  const rule = {
    screenId: t.screenId,
    seatCategoryId: null,
    seatLabel: 'A12',
    blockFor: 'ONLINE',
    note: null,
  };
  await t.call('put', path, { rowVersion, items: [rule] });
  const show = await t.openShow();
  expect(await gone(await t.guest(), show)).toEqual(['A11', 'A12']);
  expect(await gone(await t.partner('POS'), show)).toEqual([]);
});

test('a new layout that makes a pair of one blocked and one free chair is refused until both are blocked', async () => {
  const show = await t.openShow();
  const { layoutId } = await t.booking.showLayout(t.ctx, await t.guest(), show.id);
  const layouts = `/screens/${t.screenId}/layouts`;
  const old = await t.call('get', `${layouts}/${layoutId}`);
  const pair = (s) => (['A9', 'A10'].includes(s.label) ? { ...s, type: 'COUPLE', coupleGroup: 2 } : s);
  const draft = await t.call('put', `${layouts}/draft`, {
    rowVersion: null,
    grid: old.grid,
    seats: old.seats.map(({ id: _id, ...s }) => pair(s)),
  });
  const forever = (label) =>
    t.call('post', blocksPath(), {
      seatIds: t.ids(label),
      reason: 'BROKEN',
      fromUtc: new Date().toISOString(),
      toUtc: null,
    });
  const effectiveFrom = new Date(Date.now() + 60 * 864e5).toISOString().slice(0, 10);
  const publish = () =>
    t.call('post', `${layouts}/draft/publish`, { rowVersion: draft.rowVersion, effectiveFrom });
  await forever('A9');
  await expect(publish()).rejects.toThrow(/409 .*"COUPLE_HALF_BLOCKED","seats":\["A10"\]/);
  await forever('A10');
  expect((await publish()).status).toBe('PUBLISHED');
});
