'use strict';
// The show list for sellers other than the website (over HTTP: services/booking/tests/routes.int.test.js).
const { closeDb } = require('@cbp/db');
const { coreSetup } = require('./coreSetup');

let t;
let show;
beforeAll(async () => {
  t = await coreSetup();
  show = await t.openShow();
  await t.quota(show.id, t.gold, { limit: 2 });
});
afterAll(() => closeDb());

const list = (seller, by) =>
  t.booking.listShows(t.ctx, seller, { date: show.businessDate, page: 1, pageSize: 25, ...by });
const seatsLeft = (page) => page.items[0].categories.map((c) => c.seatsLeft);

test('the quota limits what an online partner sees; the box office sees every free seat', async () => {
  expect(seatsLeft(await list(await t.partner('ONLINE'), { cinemaId: t.cinemaId }))).toEqual([2, 6]);
  expect(seatsLeft(await list(await t.partner('POS'), { cinemaId: t.cinemaId }))).toEqual([12, 6]);
});

test('a partner sees the shows of its own cinemas; without any, and on the wrong side, nothing', async () => {
  const web = await t.partner('ONLINE');
  for (const by of [{ cinemaId: t.cinemaId }, { movieId: t.movieId }]) {
    expect((await list({ ...web, cinemaIds: [t.cinemaId] }, by)).total).toBe(1);
    for (const seller of [
      { ...web, cinemaIds: [t.cinemaId + 1] },
      { ...web, cinemaIds: [] },
      { ...web, cinemaIds: undefined },
      { ...web, side: 'POS' },
    ])
      expect(await list(seller, by)).toMatchObject({ items: [], total: 0 });
  }
});

test('a film the channel may not sell is not listed', async () => {
  const web = await t.partner('ONLINE');
  await t.rows(
    'INSERT INTO dbo.MovieSalesChannel (TenantId, MovieId, SalesChannelId, IsAllowed) VALUES (:t, :movieId, :web, 0)',
    { movieId: t.movieId, web: t.web.id },
  );
  for (const by of [{ cinemaId: t.cinemaId }, { movieId: t.movieId }])
    expect((await list(web, by)).total).toBe(0);
});
