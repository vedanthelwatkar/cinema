'use strict';
// One company with shows on sale for the booking engine's integration tests. The shows are made and opened
// through the back office, so their seats, prices and quotas are the real ones.
const request = require('supertest');
const { randomUUID } = require('node:crypto');
const { withTransaction, getSequelize, QueryTypes } = require('@cbp/db');
const { setup, showableFilm } = require('../../../services/backoffice/tests/intSetup');
const { createBooking } = require('../src');

/** Stands in for the client's procedure: 9 % + 9 % inside the price, the rest net. Counts its calls. */
const TAX = {
  hasTax: true,
  hasRebate: false,
  calls: 0,
  taxBreakup: async (ctx, { sellingPricePaise: price }) => {
    TAX.calls += 1;
    const gst = Math.round((price * 9) / 118);
    return {
      grossPaise: price,
      taxableBasePaise: price - 2 * gst,
      parts: [
        { code: 'CGST', amountPaise: gst },
        { code: 'SGST', amountPaise: gst },
        { code: 'NET', amountPaise: price - 2 * gst },
      ],
      rebatePaise: 0,
      receivablePaise: price,
    };
  },
};

const GOLD_PAISE = 20000;
const SILVER_PAISE = 15000;

/** Row A: 12 gold seats, A11 and A12 a couple seat. Row B: 6 silver seats. */
const SEATS = [
  ...Array.from({ length: 12 }, (_, i) => ({ row: 'A', number: i + 1, y: 0, couple: i >= 10 })),
  ...Array.from({ length: 6 }, (_, i) => ({ row: 'B', number: i + 1, y: 1, couple: false })),
];

async function coreSetup() {
  const { app, tenants, login } = await setup(2, {}, { procedures: TAX });
  const [A, B] = tenants;
  const ctxOf = (t) => ({ tenantId: t.id, userId: t.adminId, cinemaIds: null, requestId: 'core-test' });
  const ctx = ctxOf(A);
  const call = async (method, path, body) => {
    const res = await request(app)[method](`/api/admin${path}`).set('Authorization', A.auth).send(body);
    if (res.status > 299) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(res.body)}`);
    return res.body;
  };
  /** Rows of a statement in the company's own transaction. */
  const rows = (text, replacements = {}, as = ctx) =>
    withTransaction(as, () =>
      getSequelize().query(text, {
        replacements: { t: as.tenantId, ...replacements },
        type: QueryTypes.SELECT,
      }),
    );

  const [geo] = await getSequelize().query(
    `SELECT TOP 1 c.CityId AS cityId, c.StateId AS stateId, (SELECT TOP 1 TimeZoneId FROM Master.TimeZone WHERE TimeZoneCode = 'Asia/Kolkata') AS timeZoneId
       FROM Master.City c JOIN Master.State s ON s.StateId = c.StateId
      WHERE c.IsActive = 1 AND s.GSTStateCode = '27' ORDER BY c.CityId`,
    { type: QueryTypes.SELECT },
  );
  const company = await call('post', '/masters/companies', {
    name: 'Core Co',
    shortName: 'Core',
    companyType: 'PRIVATE_LIMITED',
    pan: 'CORES1234S',
  });
  const cinema = await call('post', '/cinemas', {
    companyId: company.id,
    code: 'CORE1',
    name: 'Core Cinema',
    addressLine1: 'Main Road',
    ...geo,
  });
  const category = (name, colorHex) =>
    call('post', '/masters/seat-categories', { name, code: name.toUpperCase(), colorHex });
  const gold = (await category('Gold', '#FFAA00')).id;
  const silver = (await category('Silver', '#CCCCCC')).id;
  const screen = await call('post', '/screens', {
    cinemaId: cinema.id,
    code: 'S1',
    name: 'Screen 1',
    screenType: 'STANDARD',
  });
  const draft = await call('put', `/screens/${screen.id}/layouts/draft`, {
    rowVersion: null,
    grid: { rows: 2, cols: 12 },
    seats: SEATS.map(({ row, number, y, couple }) => ({
      row,
      number,
      label: `${row}${number}`,
      x: number - 1,
      y,
      seatCategoryId: row === 'A' ? gold : silver,
      type: couple ? 'COUPLE' : 'NORMAL',
      coupleGroup: couple ? 1 : null,
    })),
  });
  const layout = await call('post', `/screens/${screen.id}/layouts/draft/publish`, {
    rowVersion: draft.rowVersion,
  });
  const idOf = new Map(layout.seats.map((s) => [s.label, Number(s.id)]));
  const film = await showableFilm(app, A.auth, [screen.id], 'CORE');
  const channels = (await call('get', '/masters/sales-channels?pageSize=100')).items;
  const web = channels.find((c) => c.code === 'WEB');
  const counter = channels.find((c) => c.channelType === 'OFFLINE' && c.allowedModules.includes('TICKETING'));

  let slot = 0;
  /** A show on sale, in the next free three hours. */
  const openShow = async (extra) => {
    slot += 1;
    const day = new Date(Date.now() + (10 + Math.floor(slot / 5)) * 864e5).toISOString().slice(0, 10);
    const show = await call('post', '/shows', {
      ...film,
      businessDate: day,
      time: `${String(8 + (slot % 5) * 3).padStart(2, '0')}:00`,
      prices: [
        { seatCategoryId: gold, pricePaise: GOLD_PAISE },
        { seatCategoryId: silver, pricePaise: SILVER_PAISE },
      ],
      ...extra,
    });
    return call('post', `/shows/${show.id}/open`, { rowVersion: show.rowVersion });
  };

  /** A new visitor of the website. */
  const guest = async (ipHash = randomUUID(), as = ctx, channelId = web.id) => {
    const [{ id }] = await rows(
      'INSERT INTO dbo.GuestSession (TenantId, IpHash, ExpiresAtUtc) OUTPUT INSERTED.Id AS id VALUES (:t, :ipHash, DATEADD(DAY, 1, SYSUTCDATETIME()))',
      { ipHash },
      as,
    );
    return { side: 'ONLINE', salesChannelId: channelId, guestSessionId: id, cinemaIds: null };
  };
  /** A sales partner; the box office with side POS. */
  const partner = async (side, cinemaIds = null) => {
    const salesChannelId = side === 'POS' ? counter.id : web.id;
    const [{ id }] = await rows(
      `INSERT INTO dbo.Partner (TenantId, Name, PartnerType, SalesChannelId, AllCinemas) OUTPUT INSERTED.Id AS id
       VALUES (:t, :name, :type, :salesChannelId, 1)`,
      { name: randomUUID(), type: side === 'POS' ? 'POS' : 'OTHER', salesChannelId },
    );
    return { side, salesChannelId, partnerId: id, cinemaIds };
  };

  return {
    app,
    login,
    booking: createBooking({ procedures: TAX, env: {} }),
    A,
    B,
    ctx,
    ctxB: ctxOf(B),
    call,
    rows,
    cinemaId: cinema.id,
    screenId: screen.id,
    movieId: film.movieId,
    gold,
    silver,
    web,
    counter,
    openShow,
    guest,
    partner,
    ids: (...labels) => labels.map((l) => idOf.get(l)),
    /** Moves a hold's end into the past, as if its time had run out. */
    runOut: (publicId) =>
      rows(
        `UPDATE ss SET HoldExpiresAtUtc = DATEADD(MINUTE, -1, SYSUTCDATETIME())
           FROM dbo.ShowSeat ss JOIN dbo.SeatHold h ON h.TenantId = ss.TenantId AND h.ShowId = ss.ShowId AND h.Id = ss.HoldId
          WHERE h.TenantId = :t AND h.PublicId = :publicId;
         UPDATE dbo.SeatHold SET ExpiresAtUtc = DATEADD(MINUTE, -1, SYSUTCDATETIME()) WHERE TenantId = :t AND PublicId = :publicId;`,
        { publicId },
      ),
    seatStates: async (showId) =>
      Object.fromEntries(
        (
          await rows(
            `SELECT s.Label, ss.Status, h.PublicId FROM dbo.ShowSeat ss
               JOIN dbo.Seat s ON s.TenantId = ss.TenantId AND s.Id = ss.SeatId
               LEFT JOIN dbo.SeatHold h ON h.TenantId = ss.TenantId AND h.Id = ss.HoldId
              WHERE ss.TenantId = :t AND ss.ShowId = :showId AND ss.Status <> 'AVAILABLE'`,
            { showId },
          )
        ).map((r) => [r.Label, r.PublicId ?? r.Status]),
      ),
    /** Gives a category of a show a quota on the web channel. */
    quota: (showId, seatCategoryId, { limit = null, opensAt = null }) =>
      rows(
        `INSERT INTO dbo.ShowOnlineQuota (TenantId, ShowId, SalesChannelId, SeatCategoryId, OpensAtUtc, LimitSeats)
         VALUES (:t, :showId, :web, :seatCategoryId, :opensAt, :limit)`,
        { showId, seatCategoryId, web: web.id, limit, opensAt },
      ),
    used: async (showId, seatCategoryId) =>
      (
        await rows(
          'SELECT UsedSeats FROM dbo.ShowOnlineQuota WHERE TenantId = :t AND ShowId = :showId AND SeatCategoryId = :seatCategoryId',
          { showId, seatCategoryId },
        )
      )[0].UsedSeats,
  };
}

/** The code and details of a refusal. */
const refusal = (promise) =>
  promise.then(
    () => ({ code: 'NONE' }),
    (err) => ({ code: err.code ?? err.message, details: err.details }),
  );

module.exports = { coreSetup, refusal, TAX, GOLD_PAISE, SILVER_PAISE };
