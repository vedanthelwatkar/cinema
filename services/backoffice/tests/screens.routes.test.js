'use strict';
// Screens (S3), seat layouts (S4), seat blocks + history and online seat rules (S5) through the
// real app over the fake DB. Raw SQL (OPENJSON seat insert, one-query seat map, block insert,
// category in-use check) is emulated by a handler keyed on the services' own SQL constants. The
// same flows against SQL Server: screens.int.test.js.
jest.mock('@cbp/db', () =>
  require('./fakeDb').createFakeDb({
    Screen: {
      UQ_Screen_TenantId_CinemaId_Code: ['TenantId', 'CinemaId', 'Code'],
      UQ_Screen_TenantId_CinemaId_Name: ['TenantId', 'CinemaId', 'Name'],
    },
    ScreenFormat: {},
    ScreenLayout: { UQ_ScreenLayout_TenantId_ScreenId_Version: ['TenantId', 'ScreenId', 'Version'] },
    Seat: {},
    SeatBlock: {},
    SeatStatusHistory: {},
    Show: {},
    ShowSeat: {},
    SeatChannelRule: {},
    OnlineSeatRule: {},
    Cinema: {},
    SeatCategory: {},
    SalesChannel: {},
    MovieFormat: {},
  }),
);
jest.mock('@cbp/common/audit', () => ({ audit: jest.fn(async () => {}) }));

const request = require('supertest');
const db = require('@cbp/db');
const { audit } = require('@cbp/common/audit');
const {
  INSERT_SEATS_SQL,
  SEAT_MAP_SQL,
  LAYOUT_BLOCKED_SQL,
  CARRY_PROBLEMS_SQL,
  CARRY_BLOCKS_SQL,
  COUPLE_HALVES_SQL,
  DELETE_COPIES_SQL,
} = require('../src/services/screenLayouts.service');
const {
  INSERT_BLOCKS_SQL,
  BLOCK_SEATS_SQL,
  BLOCK_CLASHES_SQL,
  OTHER_LAYOUTS_SQL,
  LOCK_BLOCKED_SEATS_SQL,
  RELEASE_BLOCKS_SQL,
} = require('../src/services/seatBlocks.service');
const { CATEGORY_IN_USE_SQL, usageOf } = require('../src/services/layoutVersions');
const { SCREEN_CLOCK_SQL } = require('../src/services/cinemaClock');
const { RECALCULATE_BLOCKS_SQL } = require('../src/services/showSeats');
const { LOCK_SCREENS_SQL } = require('../src/services/screenLock');
const { makeApp, bearer, withPrincipal, ADMIN_A, BOX_A, ADMIN_B, SITE_A } = require('./helpers');

const S = '/api/admin/screens';
const M = db.__models;
const as = (p, req) => req.set('Authorization', bearer(p));
let rvN = 1;
let otherLayoutRows = [];
const rvBuf = () => {
  const b = Buffer.alloc(8);
  b.writeUInt32BE(5000 + rvN++, 4);
  return b;
};
const seed = (r) => ({
  IsActive: true,
  RowVersion: rvBuf(),
  CreatedAtUtc: new Date(),
  UpdatedAtUtc: new Date(),
  ...r,
});

/** Whether an unreleased block other than `own` covers the seat at this moment. */
const blockedNow = (models, seatId, own) => {
  const now = new Date();
  return models.SeatBlock.rows.some(
    (o) =>
      o.SeatId === seatId &&
      o.Id !== own &&
      o.ReleasedAtUtc === null &&
      new Date(o.FromUtc) <= now &&
      (o.ToUtc === null || new Date(o.ToUtc) > now),
  );
};
const statusOf = (blocked) => (blocked ? 'BLOCKED' : 'AVAILABLE');

/** Emulates the services' raw SQL against the fake tables. */
function sqlHandler(sql, { replacements, bind }, models) {
  const p = replacements || bind;
  if (sql === INSERT_SEATS_SQL) {
    let id = Math.max(0, ...models.Seat.rows.map((s) => s.Id)) + 1;
    for (const s of JSON.parse(p.seats))
      models.Seat.rows.push({
        Id: id++,
        TenantId: p.tenantId,
        ScreenId: p.screenId,
        ScreenLayoutId: p.layoutId,
        RowLabel: s.row,
        SeatNumber: s.number,
        Label: s.label,
        GridX: s.x,
        GridY: s.y,
        SeatCategoryId: s.seatCategoryId,
        SeatType: s.type,
        CoupleGroup: s.coupleGroup,
        IsActive: true,
      });
    return [];
  }
  if (sql === SCREEN_CLOCK_SQL) {
    // every fake cinema is in India with the default 06:00 business-day start
    const sc = models.Screen.rows.find((r) => r.TenantId === p.tenantId && r.Id === p.screenId);
    return sc ? [{ IanaName: 'Asia/Kolkata', BusinessDayStartHour: 6 }] : [];
  }
  if (sql === SEAT_MAP_SQL) {
    const l = models.ScreenLayout.rows.find(
      (r) => r.TenantId === p.tenantId && r.ScreenId === p.screenId && r.Id === p.layoutId,
    );
    const sc = l && models.Screen.rows.find((r) => r.TenantId === p.tenantId && r.Id === l.ScreenId);
    if (!l || !sc || (p.wide !== 1 && !p.cinemaIds.includes(sc.CinemaId))) return [];
    const seats = models.Seat.rows
      .filter((s) => s.TenantId === p.tenantId && s.ScreenLayoutId === l.Id)
      .sort((a, b) => a.GridY - b.GridY || a.GridX - b.GridX);
    const base = { ...l };
    if (!seats.length) return [{ ...base, SeatId: null }];
    return seats.map((s) => ({ ...base, ...s, Id: l.Id, SeatId: s.Id }));
  }
  if (sql === BLOCK_SEATS_SQL) {
    const ids = new Set(JSON.parse(p.seatIds));
    const layouts = new Set(JSON.parse(p.layoutIds));
    return models.Seat.rows
      .filter(
        (s) =>
          s.TenantId === p.tenantId &&
          s.ScreenId === p.screenId &&
          layouts.has(s.ScreenLayoutId) &&
          ids.has(s.Id),
      )
      .map((s) => ({ Id: s.Id, Label: s.Label, ScreenLayoutId: s.ScreenLayoutId }));
  }
  if (sql === LAYOUT_BLOCKED_SQL) {
    const seatIds = new Set(
      models.Seat.rows
        .filter((x) => x.TenantId === p.tenantId && x.ScreenLayoutId === p.layoutId)
        .map((x) => x.Id),
    );
    return models.SeatBlock.rows
      .filter((b) => b.TenantId === p.tenantId && b.ScreenId === p.screenId && seatIds.has(b.SeatId))
      .filter((b) => !b.CarriedFromId)
      .slice(0, 1)
      .map((b) => ({ Id: b.Id }));
  }
  if (sql === COUPLE_HALVES_SQL) return []; // run for real in coupleSeats.int.test.js
  if (sql === CARRY_PROBLEMS_SQL || sql === CARRY_BLOCKS_SQL) {
    const now = new Date();
    const own = (r) => r.TenantId === p.tenantId && r.ScreenId === p.screenId;
    const seatsOf = (id) => models.Seat.rows.filter((x) => own(x) && x.ScreenLayoutId === id);
    const next = new Map(seatsOf(p.newLayoutId).map((n) => [n.Label, n]));
    const reaching = (o) =>
      models.SeatBlock.rows.filter(
        (b) =>
          own(b) &&
          b.SeatId === o.Id &&
          b.ReleasedAtUtc === null &&
          (b.ToUtc === null || (b.ToUtc > p.startsAtUtc && b.ToUtc > now)),
      );
    if (sql === CARRY_PROBLEMS_SQL)
      return seatsOf(p.oldLayoutId).flatMap((o) => {
        const n = next.get(o.Label);
        const blocked = reaching(o).length > 0;
        const ruled = models.SeatChannelRule.rows.some((x) => own(x) && x.SeatLabel === o.Label);
        const same = n && n.GridX === o.GridX && n.GridY === o.GridY;
        if (same || !(blocked || (n && ruled))) return [];
        const to = { ToX: n ? n.GridX : null, ToY: n ? n.GridY : null };
        return [{ Label: o.Label, FromX: o.GridX, FromY: o.GridY, ...to }];
      });
    const copies = seatsOf(p.oldLayoutId).flatMap((o) =>
      reaching(o).map((b) => ({
        ...b,
        SeatId: next.get(o.Label).Id,
        FromUtc: b.FromUtc > p.startsAtUtc ? b.FromUtc : p.startsAtUtc,
        CarriedFromId: b.CarriedFromId ?? b.Id,
      })),
    );
    let id = Math.max(0, ...models.SeatBlock.rows.map((b) => b.Id));
    for (const c of copies) models.SeatBlock.rows.push({ ...c, Id: (id += 1) });
    return [{ carried: copies.length }];
  }
  if (sql === DELETE_COPIES_SQL) {
    const own = new Set(models.Seat.rows.filter((x) => x.ScreenLayoutId === p.layoutId).map((x) => x.Id));
    const keep = models.SeatBlock.rows.filter((b) => !(own.has(b.SeatId) && b.CarriedFromId));
    const deleted = models.SeatBlock.rows.length - keep.length;
    models.SeatBlock.rows.splice(0, models.SeatBlock.rows.length, ...keep);
    return [{ deleted }];
  }
  if (sql === RECALCULATE_BLOCKS_SQL) {
    const ids = new Set(JSON.parse(p.seatIds));
    const rank = { BROKEN: 0, HOUSE: 1, VIP: 2 };
    return models.ShowSeat.rows.flatMap((ss) => {
      const sh = models.Show.rows.find((x) => x.Id === ss.ShowId);
      if (sh.TenantId !== p.tenantId || sh.ScreenId !== p.screenId) return [];
      if (sh.Status !== 'OPEN' && !(sh.Status === 'CLOSED' && sh.StartsAtUtc > new Date())) return [];
      if (!ids.has(ss.SeatId) || (p.fromUtc && sh.EndsAtUtc <= p.fromUtc)) return [];
      if (p.toUtc && sh.StartsAtUtc >= p.toUtc) return [];
      const [cover] = models.SeatBlock.rows
        .filter((b) => b.SeatId === ss.SeatId && b.ReleasedAtUtc === null)
        .filter((b) => b.FromUtc < sh.EndsAtUtc && (b.ToUtc === null || b.ToUtc > sh.StartsAtUtc))
        .filter((b) => b.Reason !== 'HOUSE' || !sh.HouseSeatsReleasedAtUtc)
        .sort((a, b) => rank[a.Reason] - rank[b.Reason] || a.Id - b.Id);
      if (p.touchAll !== 1 && (cover?.Id ?? null) === ss.SeatBlockId) return [];
      Object.assign(ss, { SeatBlockId: cover?.Id ?? null, BlockReason: cover?.Reason ?? null });
      return [{ ...ss, HouseSeatsReleased: sh.HouseSeatsReleasedAtUtc ? 1 : 0 }];
    });
  }
  if (sql === RELEASE_BLOCKS_SQL) {
    const asked = new Set(JSON.parse(p.blockIds));
    const rootOf = (b) => b.CarriedFromId ?? b.Id;
    const roots = new Set(models.SeatBlock.rows.filter((b) => asked.has(b.Id)).map(rootOf));
    const now = new Date();
    const hit = models.SeatBlock.rows.filter(
      (b) =>
        b.TenantId === p.tenantId &&
        b.ScreenId === p.screenId &&
        b.ReleasedAtUtc === null &&
        (b.ToUtc === null || new Date(b.ToUtc) > now) &&
        roots.has(rootOf(b)),
    );
    for (const b of hit) Object.assign(b, { ReleasedAtUtc: now, ReleasedBy: p.userId });
    for (const b of hit.filter((x) => !x.CarriedFromId)) {
      const still = blockedNow(models, b.SeatId, b.Id);
      models.SeatStatusHistory.rows.push({
        Id: models.SeatStatusHistory.rows.length + 1,
        TenantId: p.tenantId,
        ScreenId: p.screenId,
        SeatId: b.SeatId,
        SeatBlockId: b.Id,
        OldStatus: statusOf(still || new Date(b.FromUtc) <= now),
        NewStatus: statusOf(still),
        Reason: b.Reason,
        AtUtc: now,
      });
    }
    const label = (b) => models.Seat.rows.find((x) => x.Id === b.SeatId).Label;
    return hit.map((b) => ({ ...b, Label: label(b) })).sort((a, b) => a.Label.localeCompare(b.Label));
  }
  if (sql === LOCK_SCREENS_SQL) return [{ locked: 0 }]; // proved in shows.int.test.js
  if (sql === LOCK_BLOCKED_SEATS_SQL) return []; // a lock only; proved in screens.int.test.js
  if (sql === OTHER_LAYOUTS_SQL) return otherLayoutRows; // proved in screens.int.test.js
  if (sql === BLOCK_CLASHES_SQL) {
    const ids = new Set(JSON.parse(p.seatIds));
    return models.SeatBlock.rows
      .filter(
        (b) =>
          b.TenantId === p.tenantId &&
          b.ScreenId === p.screenId &&
          b.ReleasedAtUtc === null &&
          b.Reason === p.reason &&
          ids.has(b.SeatId) &&
          (b.ToUtc === null || new Date(b.ToUtc) > new Date(p.fromUtc)) &&
          (p.toUtc === null || new Date(b.FromUtc) < new Date(p.toUtc)),
      )
      .map((b) => ({ Id: b.Id, SeatId: b.SeatId }));
  }
  if (sql === INSERT_BLOCKS_SQL) {
    const out = [];
    for (const seatId of JSON.parse(p.seatIds)) {
      const id = Math.max(0, ...models.SeatBlock.rows.map((b) => b.Id)) + 1;
      models.SeatBlock.rows.push({
        Id: id,
        TenantId: p.tenantId,
        ScreenId: p.screenId,
        SeatId: seatId,
        Reason: p.reason,
        FromUtc: p.fromUtc,
        ToUtc: p.toUtc,
        Note: p.note,
        ReleasedAtUtc: null,
        CreatedAtUtc: new Date(),
        RowVersion: rvBuf(),
      });
      models.SeatStatusHistory.rows.push({
        Id: models.SeatStatusHistory.rows.length + 1,
        TenantId: p.tenantId,
        ScreenId: p.screenId,
        SeatId: seatId,
        SeatBlockId: id,
        OldStatus: statusOf(blockedNow(models, seatId, id)),
        NewStatus: statusOf(blockedNow(models, seatId)),
        Reason: p.reason,
        AtUtc: new Date(),
      });
      out.push({ Id: id, SeatId: seatId });
    }
    return out;
  }
  if (sql === CATEGORY_IN_USE_SQL) {
    const layouts = new Set(
      models.ScreenLayout.rows
        .filter((l) => l.TenantId === p.tenantId)
        .filter(
          (l) =>
            l.IsCurrent ||
            l.Status === 'DRAFT' ||
            (l.EffectiveToDate &&
              l.EffectiveToDate >= new Date(Date.now() - 864e5).toISOString().slice(0, 10)),
        )
        .map((l) => l.Id),
    );
    const hit = models.Seat.rows.find(
      (s) => s.TenantId === p.tenantId && s.SeatCategoryId === p.categoryId && layouts.has(s.ScreenLayoutId),
    );
    return hit ? [{ layoutId: hit.ScreenLayoutId }] : [];
  }
  throw new Error(`unexpected SQL: ${sql.slice(0, 60)}`);
}

let app;
beforeEach(() => {
  otherLayoutRows = [];
  for (const mdl of Object.values(M)) mdl.rows.length = 0;
  db.__setSql(sqlHandler);
  audit.mockClear();
  M.Cinema.rows.push(
    seed({ Id: 100, TenantId: 10, Name: 'Andheri' }),
    seed({ Id: 200, TenantId: 10, Name: 'Pune' }),
    seed({ Id: 300, TenantId: 20, Name: 'Other' }),
  );
  M.SeatCategory.rows.push(
    seed({ Id: 1, TenantId: 10, Name: 'Gold' }),
    seed({ Id: 2, TenantId: 10, Name: 'Recliner' }),
    seed({ Id: 3, TenantId: 10, Name: 'Old', IsActive: false }),
    seed({ Id: 4, TenantId: 20, Name: 'B Gold' }),
  );
  M.SalesChannel.rows.push(
    seed({ Id: 1, TenantId: 10, Code: 'KIOSK', ChannelType: 'ONLINE', AllowedModules: '[]' }),
    seed({ Id: 2, TenantId: 10, Code: 'COUNTER', ChannelType: 'OFFLINE' }),
  );
  M.MovieFormat.rows.push(
    seed({ Id: 1, Code: '2D' }),
    seed({ Id: 2, Code: '3D' }),
    seed({ Id: 3, Code: 'OLD', IsActive: false }),
  );
  app = makeApp();
});

const screenBody = (extra = {}) => ({
  cinemaId: 100,
  code: 'scr01',
  name: 'Screen 1',
  screenType: 'STANDARD',
  ...extra,
});
test('the schedule and the cinema pages read screens; only the schedule their formats; the rest stays Screens only', async () => {
  const { id } = await screen();
  const read = async (module, path) => {
    const permissions = { [module]: ['read'] };
    return withPrincipal(ADMIN_A, { permissions }, () => as(ADMIN_A, request(app).get(`${S}${path}`)));
  };
  for (const module of ['Schedules', 'Cinemas']) {
    expect((await read(module, '')).body.total).toBe(1);
    expect((await read(module, `/${id}`)).status).toBe(200);
    expect((await read(module, `/${id}/layouts`)).status).toBe(403);
    expect((await read(module, `/${id}/seat-blocks`)).status).toBe(403);
  }
  expect((await read('Schedules', `/${id}/formats`)).body.movieFormatIds).toEqual([]);
  expect((await read('Cinemas', `/${id}/formats`)).status).toBe(403);
  expect((await read('Movies', '')).status).toBe(403);
  // Cinema scope applies to them too.
  await withPrincipal(ADMIN_A, { permissions: { Schedules: ['read'] }, cinemaIds: [200] }, async () => {
    expect((await as(ADMIN_A, request(app).get(S))).body.total).toBe(0);
    for (const path of ['', '/formats'])
      expect((await as(ADMIN_A, request(app).get(`${S}/${id}${path}`))).status).toBe(404);
  });
});

async function screen(p = ADMIN_A, extra = {}) {
  const res = await as(p, request(app).post(S)).send(screenBody(extra));
  expect(res.status).toBe(201);
  return res.body;
}
const ROWS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
/** n seats in a 40-wide block, row labels A, B, … (one per grid row), in the designer's full shape. */
function seats(n, extra = {}) {
  return Array.from({ length: n }, (_, i) => {
    const y = Math.floor(i / 40);
    const row = y < 26 ? ROWS[y] : `A${ROWS[y - 26]}`;
    return {
      row,
      number: (i % 40) + 1,
      label: `${row}${(i % 40) + 1}`,
      x: i % 40,
      y,
      seatCategoryId: 1,
      type: 'NORMAL',
      coupleGroup: null,
      ...extra,
    };
  });
}
/** An open show on a layout, two days from now. */
const showOn = (s, layout, extra = {}) => ({
  TenantId: 10,
  ScreenId: s.id,
  ScreenLayoutId: layout.id,
  Status: 'OPEN',
  StartsAtUtc: new Date(Date.now() + 2 * 864e5),
  EndsAtUtc: new Date(Date.now() + 2 * 864e5 + 2 * 3600e3),
  HouseSeatsReleasedAtUtc: null,
  ...extra,
});
const draft = (p, id, body) => as(p, request(app).put(`${S}/${id}/layouts/draft`)).send(body);

describe('screens (master)', () => {
  test('create: defaults, code upper-cased; capacity is read-only; duplicate code per cinema → 409', async () => {
    const s = await screen(ADMIN_A, { capacity: 999 });
    expect(s).toMatchObject({ code: 'SCR01', cleaningMinutes: 15, capacity: 0, screenType: 'STANDARD' });
    const dup = await as(ADMIN_A, request(app).post(S)).send(screenBody({ name: 'Other' }));
    expect(dup.body.error).toMatchObject({ code: 'DUPLICATE', details: { field: 'code' } });
    await screen(ADMIN_A, { cinemaId: 200 });
    const bad = await as(ADMIN_A, request(app).post(S)).send(
      screenBody({ screenType: 'HOLOGRAM', cleaningMinutes: 500 }),
    );
    expect(bad.body.error.details.map((d) => d.path).sort()).toEqual([
      'body.cleaningMinutes',
      'body.screenType',
    ]);
    expect((await as(BOX_A, request(app).post(S)).send(screenBody({ code: 'X' }))).status).toBe(403);
    expect((await as(ADMIN_B, request(app).get(`${S}/${s.id}`))).status).toBe(404);
    const other = await as(ADMIN_B, request(app).post(S)).send(screenBody());
    expect(other.body.error.details[0]).toMatchObject({ path: 'body.cinemaId', type: 'ref.invalid' });
  });

  test('cinema scope: restricted staff list/get/create only in their cinemas; a screen never moves cinema', async () => {
    const a = await screen();
    const b = await screen(ADMIN_A, { cinemaId: 200 });
    const list = await as(SITE_A, request(app).get(S));
    expect(list.body.items.map((x) => x.id)).toEqual([a.id]);
    expect((await as(SITE_A, request(app).get(`${S}/${b.id}`))).status).toBe(404);
    const outside = await as(SITE_A, request(app).post(S)).send(screenBody({ cinemaId: 200, code: 'Z' }));
    expect(outside.body.error.details[0]).toMatchObject({ path: 'body.cinemaId', type: 'ref.invalid' });
    const move = await as(ADMIN_A, request(app).put(`${S}/${a.id}`)).send({
      ...screenBody({ cinemaId: 200, code: 'M' }),
      rowVersion: a.rowVersion,
    });
    expect(move.body.error.details[0]).toMatchObject({ path: 'body.cinemaId', type: 'any.immutable' });
    const filtered = await as(ADMIN_A, request(app).get(S).query({ cinemaId: 200 }));
    expect(filtered.body.items.map((x) => x.id)).toEqual([b.id]);
  });

  test('formats: replace with the screen rowVersion; inactive format → 400; stale → 409; tenant B → 404', async () => {
    const s = await screen();
    const put = await as(ADMIN_A, request(app).put(`${S}/${s.id}/formats`)).send({
      rowVersion: s.rowVersion,
      movieFormatIds: [2, 1],
    });
    expect(put.body.movieFormatIds).toEqual([1, 2]);
    const stale = await as(ADMIN_A, request(app).put(`${S}/${s.id}/formats`)).send({
      rowVersion: s.rowVersion,
      movieFormatIds: [],
    });
    expect(stale.body.error.code).toBe('STALE_WRITE');
    const old = await as(ADMIN_A, request(app).put(`${S}/${s.id}/formats`)).send({
      rowVersion: put.body.rowVersion,
      movieFormatIds: [1, 3],
    });
    expect(old.body.error.details[0].path).toBe('body.movieFormatIds.1');
    expect((await as(ADMIN_B, request(app).get(`${S}/${s.id}/formats`))).status).toBe(404);

    // D111: a format a show on sale uses stays; a draft or a show that is over doesn't hold it.
    let { rowVersion } = put.body;
    const save = async (movieFormatIds) => {
      const res = await as(ADMIN_A, request(app).put(`${S}/${s.id}/formats`)).send({
        rowVersion,
        movieFormatIds,
      });
      if (res.status === 200) ({ rowVersion } = res.body);
      return res;
    };
    M.Show.rows.push({ Id: 1, TenantId: 10, ScreenId: s.id, MovieFormatId: 2 });
    const show = (Status, hours) =>
      Object.assign(M.Show.rows[0], { Status, EndsAtUtc: new Date(Date.now() + hours * 36e5) });
    for (const Status of ['OPEN', 'CLOSED']) {
      show(Status, 5);
      const used = await save([1]);
      expect(used.status).toBe(409);
      expect(used.body.error.details).toEqual({ reason: 'IN_USE', usedBy: 'show' });
    }
    expect((await save([2])).status).toBe(200);
    show('DRAFT', 5);
    expect((await save([1])).status).toBe(200);
    expect((await save([1, 2])).status).toBe(200);
    show('CLOSED', -1);
    expect((await save([1])).status).toBe(200);
  });
});

describe('seat layouts', () => {
  test('1,000-seat draft in a fixed number of queries; publish sets current + capacity; versions are kept', async () => {
    const s = await screen();
    db.__calls.n = 0;
    const small = await draft(ADMIN_A, s.id, {
      rowVersion: null,
      grid: { rows: 30, cols: 40 },
      seats: seats(10),
    });
    expect(small.status).toBe(200);
    const smallCount = db.__calls.n;
    await as(
      ADMIN_A,
      request(app).delete(`${S}/${s.id}/layouts/draft`).query({ rowVersion: small.body.rowVersion }),
    );
    db.__calls.n = 0;
    const bigBody = { rowVersion: null, grid: { rows: 30, cols: 40 }, seats: seats(1000) };
    // The designer's 1,000 seats exceed the default 100 KB JSON limit; this route allows more.
    expect(JSON.stringify(bigBody).length).toBeGreaterThan(100 * 1024);
    const big = await draft(ADMIN_A, s.id, bigBody);
    expect(big.status).toBe(200);
    expect(db.__calls.n).toBe(smallCount);
    expect(big.body).toMatchObject({ version: 1, status: 'DRAFT', isCurrent: false, seatCount: 1000 });
    expect(big.body.seats).toHaveLength(1000);
    expect(big.body.seats[0]).toMatchObject({
      row: 'A',
      number: 1,
      label: 'A1',
      x: 0,
      y: 0,
      type: 'NORMAL',
      coupleGroup: null,
    });

    db.__calls.n = 0;
    const got = await as(ADMIN_A, request(app).get(`${S}/${s.id}/layouts/${big.body.id}`));
    expect(got.body.seats).toHaveLength(1000);
    expect(db.__calls.n).toBe(1); // the seat map, scope included, is one query

    const pub = await as(ADMIN_A, request(app).post(`${S}/${s.id}/layouts/draft/publish`)).send({
      rowVersion: big.body.rowVersion,
    });
    expect(pub.body).toMatchObject({ status: 'PUBLISHED', isCurrent: true });
    expect(M.Screen.rows[0].Capacity).toBe(1000);

    const v2 = await draft(ADMIN_A, s.id, {
      rowVersion: null,
      grid: { rows: 2, cols: 40 },
      seats: seats(50),
    });
    expect(v2.body.version).toBe(2);
    await as(ADMIN_A, request(app).post(`${S}/${s.id}/layouts/draft/publish`)).send({
      rowVersion: v2.body.rowVersion,
    });
    const versions = await as(ADMIN_A, request(app).get(`${S}/${s.id}/layouts`));
    expect(versions.body.items.map((l) => [l.version, l.status, l.isCurrent])).toEqual([
      [2, 'PUBLISHED', true],
      [1, 'PUBLISHED', false],
    ]);
    expect(M.Seat.rows.filter((x) => x.ScreenLayoutId === big.body.id)).toHaveLength(1000);
    expect(M.Screen.rows[0].Capacity).toBe(50);
  });

  test('scope v2: versions carry effective dates; never in the past or before the current start', async () => {
    const s = await screen();
    const { businessDate } = require('@cbp/common/time');
    const today = businessDate(new Date(), 'Asia/Kolkata', 6);
    const day = (n) => {
      const [y, mo, d] = today.split('-').map(Number);
      return new Date(Date.UTC(y, mo - 1, d + n)).toISOString().slice(0, 10);
    };
    const publish = (rowVersion, effectiveFrom) =>
      as(ADMIN_A, request(app).post(`${S}/${s.id}/layouts/draft/publish`)).send({
        rowVersion,
        ...(effectiveFrom ? { effectiveFrom } : {}),
      });
    const body = { rowVersion: null, grid: { rows: 1, cols: 4 }, seats: seats(4) };

    const v1 = await draft(ADMIN_A, s.id, body);
    const past = await publish(v1.body.rowVersion, day(-1));
    expect(past.status).toBe(400);
    expect(past.body.error.details[0]).toMatchObject({ path: 'body.effectiveFrom', type: 'date.min' });
    const tooFar = await publish(v1.body.rowVersion, day(731));
    expect(tooFar.body.error.details[0]).toMatchObject({ type: 'date.max' });
    const p1 = await publish(v1.body.rowVersion);
    expect(p1.body).toMatchObject({ effectiveFrom: today, effectiveTo: null, isCurrent: true });

    // Same-day republish: v1 ends the same day; the higher version wins where ranges overlap.
    const v2 = await draft(ADMIN_A, s.id, body);
    const p2 = await publish(v2.body.rowVersion, today);
    expect(p2.body).toMatchObject({ effectiveFrom: today, effectiveTo: null });

    const v3 = await draft(ADMIN_A, s.id, body);
    const p3 = await publish(v3.body.rowVersion, day(10));
    expect(p3.body).toMatchObject({ version: 3, effectiveFrom: day(10), isCurrent: true });

    const v4 = await draft(ADMIN_A, s.id, body);
    const early = await publish(v4.body.rowVersion, day(5));
    expect(early.status).toBe(400);
    expect(early.body.error.details[0].message).toContain(day(10));

    const versions = await as(ADMIN_A, request(app).get(`${S}/${s.id}/layouts`));
    expect(
      versions.body.items
        .filter((l) => l.status === 'PUBLISHED')
        .map((l) => [l.version, l.effectiveFrom, l.effectiveTo]),
    ).toEqual([
      [3, day(10), null],
      [2, today, day(9)],
      [1, today, today],
    ]);
  });

  describe('versions with dates and their seat blocks (D87)', () => {
    const { businessDate } = require('@cbp/common/time');
    const today = businessDate(new Date(), 'Asia/Kolkata', 6);
    const day = (n) => {
      const [y, mo, d] = today.split('-').map(Number);
      return new Date(Date.UTC(y, mo - 1, d + n)).toISOString().slice(0, 10);
    };
    // 06:00 IST, the first instant of that business date
    const startOf = (n) => `${day(n)}T00:30:00.000Z`;
    const publishFrom = async (id, effectiveFrom, n = 4) => {
      const d = await draft(ADMIN_A, id, {
        rowVersion: null,
        grid: { rows: 1, cols: 40 },
        seats: seats(n),
      });
      expect(d.status).toBe(200);
      return as(ADMIN_A, request(app).post(`${S}/${id}/layouts/draft/publish`)).send({
        rowVersion: d.body.rowVersion,
        effectiveFrom,
      });
    };
    const takeBack = (id, l, p = ADMIN_A) =>
      as(p, request(app).post(`${S}/${id}/layouts/${l.id}/unschedule`)).send({ rowVersion: l.rowVersion });
    const block = (id, body) =>
      as(ADMIN_A, request(app).post(`${S}/${id}/seat-blocks`)).send({ reason: 'BROKEN', ...body });

    test('a scheduled version can be taken back: draft again, the one before it runs on', async () => {
      const s = await screen();
      const v1 = (await publishFrom(s.id, today, 4)).body;
      const v2 = (await publishFrom(s.id, day(10), 6)).body;
      expect((await takeBack(s.id, v2, ADMIN_B)).status).toBe(404);
      expect((await takeBack(s.id, v2, BOX_A)).status).toBe(403);
      expect((await takeBack(s.id, { ...v2, id: 9999 })).status).toBe(404);
      expect((await takeBack(s.id, v1)).body.error.details).toEqual({ reason: 'NOT_LATEST' });
      expect((await takeBack(s.id, { ...v2, rowVersion: v1.rowVersion })).body.error.code).toBe(
        'STALE_WRITE',
      );
      const back = await takeBack(s.id, v2);
      expect(back.status).toBe(200);
      expect(back.body).toMatchObject({
        id: v2.id,
        status: 'DRAFT',
        isCurrent: false,
        effectiveFrom: null,
        publishedAtUtc: null,
      });
      expect(back.body.seats).toHaveLength(6);
      expect(M.ScreenLayout.rows.find((l) => l.Id === v1.id)).toMatchObject({
        IsCurrent: true,
        EffectiveToDate: null,
      });
      expect(M.Screen.rows[0].Capacity).toBe(4);
      expect(audit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'LAYOUT_UNSCHEDULED', entityId: v2.id }),
      );
      const now = (await as(ADMIN_A, request(app).get(`${S}/${s.id}/layouts/${v1.id}`))).body;
      expect((await takeBack(s.id, now)).body.error.details).toEqual({ reason: 'IN_EFFECT' });
    });

    test('taking back is refused with a draft open, or once a seat of it was blocked; a first version leaves capacity 0', async () => {
      const s = await screen();
      const only = (await publishFrom(s.id, day(5))).body;
      expect((await takeBack(s.id, only)).status).toBe(200);
      expect(M.Screen.rows[0].Capacity).toBe(0);
      const d = (await as(ADMIN_A, request(app).get(`${S}/${s.id}/layouts/${only.id}`))).body;
      const again = await as(ADMIN_A, request(app).post(`${S}/${s.id}/layouts/draft/publish`)).send({
        rowVersion: d.rowVersion,
        effectiveFrom: day(5),
      });
      expect(again.status).toBe(200);
      const open = await draft(ADMIN_A, s.id, {
        rowVersion: null,
        grid: { rows: 1, cols: 40 },
        seats: seats(1),
      });
      expect((await takeBack(s.id, again.body)).body.error.details).toEqual({ reason: 'DRAFT_EXISTS' });
      await as(ADMIN_A, request(app).delete(`${S}/${s.id}/layouts/draft`)).query({
        rowVersion: open.body.rowVersion,
      });
      const b = await block(s.id, { seatIds: [again.body.seats[0].id], fromUtc: startOf(6), toUtc: null });
      expect(b.status).toBe(201);
      await as(ADMIN_A, request(app).post(`${S}/${s.id}/seat-blocks/${b.body.items[0].id}/release`));
      expect((await takeBack(s.id, again.body)).body.error.details).toEqual({ reason: 'SEATS_USED' });
    });

    test('a block that could never apply is refused: over before its version starts, or on a replaced version', async () => {
      const s = await screen();
      await publishFrom(s.id, today);
      const v2 = (await publishFrom(s.id, day(10))).body;
      const seatIds = [v2.seats[0].id];
      const early = await block(s.id, { seatIds, fromUtc: startOf(1), toUtc: startOf(10) });
      expect(early.status).toBe(400);
      expect(early.body.error.details[0]).toMatchObject({ path: 'body.toUtc', type: 'date.min' });
      await publishFrom(s.id, day(10)); // v3 replaces v2 from its own first day
      const dead = await block(s.id, { seatIds, fromUtc: startOf(10), toUtc: startOf(11) });
      expect(dead.body.error.details[0]).toMatchObject({ path: 'body.seatIds.0', type: 'ref.invalid' });
      expect(M.SeatBlock.rows).toHaveLength(0);
    });

    test('the list says which versions are in use or scheduled, also when the version that replaces one is on another page', async () => {
      const s = await screen();
      await publishFrom(s.id, today);
      await publishFrom(s.id, day(10)); // v2, replaced by v3 from its own first day
      await publishFrom(s.id, day(10));
      await draft(ADMIN_A, s.id, { rowVersion: null, grid: { rows: 1, cols: 40 }, seats: seats(1) });
      const list = async (query = {}) =>
        (await as(ADMIN_A, request(app).get(`${S}/${s.id}/layouts`).query(query))).body.items.map((l) => [
          l.version,
          l.usage,
        ]);
      const all = [
        [4, null],
        [3, 'SCHEDULED'],
        [2, null],
        [1, 'IN_USE'],
      ];
      expect(await list()).toEqual(all);
      expect(await list({ page: 3, pageSize: 1 })).toEqual([all[2]]);
      const before = db.__calls.n;
      await list();
      const few = db.__calls.n - before;
      await list({ pageSize: 1 });
      expect(db.__calls.n - before).toBe(2 * few); // the same number of queries, whatever the page
    });

    test('a version replaced from its own first day is not in use, on that day either, unless a show uses it', () => {
      const v = (Version, EffectiveFromDate, extra) => ({
        ScreenId: 1,
        Status: 'PUBLISHED',
        Version,
        EffectiveFromDate,
        EffectiveToDate: null,
        LastShowDate: null,
        ...extra,
      });
      const old = v(1, today, { EffectiveToDate: today });
      const sold = { ...old, LastShowDate: today };
      const next = v(2, today);
      expect(usageOf(old, [old, next], today)).toBeNull();
      expect(usageOf(sold, [sold, next], today)).toBe('IN_USE');
      expect(usageOf(next, [old, next], today)).toBe('IN_USE');
      // Replaced on a later day: both are in use on that day.
      const before = v(1, day(-3), { EffectiveToDate: today });
      expect(usageOf(before, [before, next], today)).toBe('IN_USE');
      expect(usageOf(v(1, null), [v(1, null), next], today)).toBe('IN_USE');
    });

    test('before 06:00 the cinema is still on the day before: list and blocks go by the business day', async () => {
      const s = await screen();
      const v1 = (await publishFrom(s.id, today)).body;
      await publishFrom(s.id, day(1));
      const usage = async () =>
        (await as(ADMIN_A, request(app).get(`${S}/${s.id}/layouts`))).body.items.map((l) => l.usage);
      const at = async (iso, fn) => {
        const spy = jest.spyOn(Date, 'now').mockReturnValue(Date.parse(iso));
        const Real = Date;
        const Fake = class extends Real {
          constructor(...a) {
            super(...(a.length ? a : [Real.parse(iso)]));
          }
        };
        global.Date = Fake;
        try {
          return await fn();
        } finally {
          global.Date = Real;
          spy.mockRestore();
        }
      };
      // 05:59 and 06:00 IST on the calendar day v2 starts
      expect(await at(`${day(1)}T00:29:00.000Z`, usage)).toEqual(['SCHEDULED', 'IN_USE']);
      expect(await at(`${day(1)}T00:30:00.000Z`, usage)).toEqual(['IN_USE', null]);
      const tryV1 = () =>
        block(s.id, {
          seatIds: [v1.seats[0].id],
          fromUtc: `${day(1)}T00:00:00.000Z`,
          toUtc: startOf(1),
        });
      const ok = await at(`${day(1)}T00:29:00.000Z`, tryV1);
      expect(ok.status).toBe(201);
      const late = await at(`${day(1)}T00:30:00.000Z`, () =>
        block(s.id, { seatIds: [v1.seats[1].id], fromUtc: startOf(1), toUtc: null }),
      );
      expect(late.body.error.details[0]).toMatchObject({ path: 'body.seatIds.0', type: 'ref.invalid' });
    });

    test('with a scheduled version, seats of today’s version can still be blocked, up to its last day', async () => {
      const s = await screen();
      const v1 = (await publishFrom(s.id, today)).body;
      const v2 = (await publishFrom(s.id, day(10))).body;
      const fromUtc = new Date().toISOString();
      const seatIds = [v1.seats[0].id];
      expect((await block(s.id, { seatIds, fromUtc, toUtc: startOf(10) })).status).toBe(201);
      for (const toUtc of [null, startOf(11)]) {
        const res = await block(s.id, { seatIds: [v1.seats[1].id], fromUtc, toUtc });
        expect(res.status).toBe(400);
        expect(res.body.error.details[0]).toMatchObject({ path: 'body.toUtc', type: 'date.max' });
        expect(res.body.error.details[0].message).toContain(day(9));
      }
      expect((await block(s.id, { seatIds: [v2.seats[0].id], fromUtc, toUtc: null })).status).toBe(201);
    });

    const publishSeats = async (id, list, effectiveFrom, extra = {}) => {
      const now = M.ScreenLayout.rows.find((l) => l.ScreenId === id && l.Status === 'DRAFT');
      const d = await draft(ADMIN_A, id, {
        rowVersion: now ? now.RowVersion.toString('base64') : null,
        grid: { rows: 2, cols: 40 },
        seats: list,
      });
      expect(d.status).toBe(200);
      const send = (more) =>
        as(ADMIN_A, request(app).post(`${S}/${id}/layouts/draft/publish`)).send({
          rowVersion: d.body.rowVersion,
          effectiveFrom,
          ...more,
        });
      return { send, res: await send(extra) };
    };
    const copiesOn = (l) => {
      const label = new Map(l.seats.map((x) => [x.id, x.label]));
      return M.SeatBlock.rows
        .filter((b) => label.has(b.SeatId) && b.CarriedFromId)
        .map((b) => [label.get(b.SeatId), b.FromUtc.toISOString(), b.CarriedFromId]);
    };

    test('publishing carries the blocks that reach the new version, from the later start, always naming the original (D92)', async () => {
      const s = await screen();
      const v1 = (await publishFrom(s.id, today)).body;
      const fromUtc = new Date().toISOString();
      const [a1, a2, a3] = v1.seats.map((x) => x.id);
      await block(s.id, { seatIds: [a1], fromUtc, toUtc: startOf(10) }); // over by then: not carried
      const open = (await block(s.id, { seatIds: [a2], fromUtc, toUtc: null, note: 'cushion' })).body
        .items[0];
      const late = (await block(s.id, { seatIds: [a3], fromUtc: startOf(20), toUtc: startOf(25) })).body
        .items[0];
      const written = M.SeatStatusHistory.rows.length;
      const v2 = (await publishFrom(s.id, day(10))).body;
      expect(copiesOn(v2)).toEqual([
        ['A2', startOf(10), open.id],
        ['A3', startOf(20), late.id],
      ]);
      const v3 = (await publishFrom(s.id, day(15))).body;
      expect(copiesOn(v3)).toEqual([
        ['A2', startOf(15), open.id],
        ['A3', startOf(20), late.id],
      ]);
      expect(M.SeatStatusHistory.rows).toHaveLength(written);

      // One blocked chair: releasing a copy releases all of them, with one history row on the original.
      const list = (await as(ADMIN_A, request(app).get(`${S}/${s.id}/seat-blocks`))).body.items;
      const copy = list.find((b) => b.carriedFromId === open.id && b.fromUtc === startOf(15));
      const url = `${S}/${s.id}/seat-blocks`;
      const done = await as(ADMIN_A, request(app).post(`${url}/${copy.id}/release`));
      expect(done.body).toMatchObject({ id: copy.id, carriedFromId: open.id, note: 'cushion' });
      const chair = M.SeatBlock.rows.filter((b) => [b.Id, b.CarriedFromId].includes(open.id));
      expect(chair.map((b) => b.ReleasedAtUtc !== null)).toEqual([true, true, true]);
      expect(M.SeatStatusHistory.rows).toHaveLength(written + 1);
      expect(M.SeatStatusHistory.rows.at(-1)).toMatchObject({ SeatId: a2, SeatBlockId: open.id });
      const again = await as(ADMIN_A, request(app).post(`${url}/${open.id}/release`));
      expect(again.body.error.details).toEqual({ reason: 'RELEASED', blockIds: [open.id] });
      // The new seat's history is read through the original, page by page too.
      const H = `${S}/${s.id}/seats/${v3.seats[1].id}/history`;
      const p1 = (await as(ADMIN_A, request(app).get(H).query({ pageSize: 1 }))).body;
      const p2 = (await as(ADMIN_A, request(app).get(H).query({ pageSize: 1, cursor: p1.nextCursor }))).body;
      expect([p1, p2].map((p) => p.items.map((h) => h.newStatus))).toEqual([['AVAILABLE'], ['BLOCKED']]);
      expect(p2.nextCursor).toBeNull();
      // Both rows of one chair in one request count once each.
      const rest = list.filter((b) => [b.id, b.carriedFromId].includes(late.id)).map((b) => b.id);
      const many = await as(ADMIN_A, request(app).post(`${url}/release`)).send({ blockIds: rest });
      expect(many.body).toEqual({ released: 3 });
      expect(M.SeatStatusHistory.rows).toHaveLength(written + 2);
    });

    test('a blocked label that disappears refuses the publish (409 ACTIVE_BLOCKS)', async () => {
      const s = await screen();
      const v1 = (await publishFrom(s.id, today)).body;
      const fromUtc = new Date().toISOString();
      await block(s.id, { seatIds: [v1.seats[1].id, v1.seats[3].id], fromUtc });
      const { res } = await publishSeats(s.id, seats(3), day(10));
      expect(res.status).toBe(409);
      expect(res.body.error.details).toEqual({ reason: 'ACTIVE_BLOCKS', seats: ['A4'] });
      expect(M.ScreenLayout.rows.find((l) => l.IsCurrent).Id).toBe(v1.id); // rolled back
      expect(M.SeatBlock.rows).toHaveLength(2);
    });

    test('blocked seats and seats with a rule that moved must be confirmed by exactly their labels', async () => {
      const s = await screen();
      const v1 = (await publishFrom(s.id, today)).body;
      await block(s.id, { seatIds: [v1.seats[1].id], fromUtc: new Date().toISOString() });
      M.SeatChannelRule.rows.push({ TenantId: 10, CinemaId: 100, ScreenId: s.id, SeatLabel: 'A3' });
      const shifted = seats(4).map((x) => ({ ...x, x: x.x + 1 })); // an aisle before A1
      const { send, res } = await publishSeats(s.id, shifted, day(10));
      expect(res.status).toBe(409);
      expect(res.body.error.details).toEqual({
        reason: 'BLOCKED_SEATS_MOVED',
        moved: [
          { label: 'A2', from: { x: 1, y: 0 }, to: { x: 2, y: 0 } },
          { label: 'A3', from: { x: 2, y: 0 }, to: { x: 3, y: 0 } },
        ],
      });
      for (const labels of [[], ['A2'], ['A2', 'A4'], ['A2', 'A3', 'A4']])
        expect((await send({ confirmMovedBlocks: labels })).body.error.details.reason).toBe(
          'BLOCKED_SEATS_MOVED',
        );
      expect((await send({ confirmMovedBlocks: ['A2', 'A2'] })).status).toBe(400);
      expect(M.SeatBlock.rows).toHaveLength(1);
      const ok = await send({ confirmMovedBlocks: ['a3', 'a2'] });
      expect(ok.status).toBe(200);
      expect(copiesOn(ok.body).map(([label]) => label)).toEqual(['A2']);
    });

    test('taking a version back deletes the copies and keeps the originals; a show on it refuses (SHOWS_EXIST)', async () => {
      const s = await screen();
      const v1 = (await publishFrom(s.id, today)).body;
      await block(s.id, { seatIds: [v1.seats[0].id], fromUtc: new Date().toISOString() });
      const v2 = (await publishFrom(s.id, day(10))).body;
      expect(M.SeatBlock.rows).toHaveLength(2);
      M.Show.rows.push(showOn(s, v2, { Id: 1 }));
      expect((await takeBack(s.id, v2)).body.error.details).toEqual({ reason: 'SHOWS_EXIST' });
      expect(M.SeatBlock.rows).toHaveLength(2);
      Object.assign(M.Show.rows[0], { Status: 'CANCELLED', ScreenLayoutId: null });
      const back = await takeBack(s.id, v2);
      expect(back.status).toBe(200);
      expect(M.SeatBlock.rows).toEqual([
        expect.objectContaining({ SeatId: v1.seats[0].id, ReleasedAtUtc: null }),
      ]);
      // Publishing it again carries the block again.
      const again = await as(ADMIN_A, request(app).post(`${S}/${s.id}/layouts/draft/publish`)).send({
        rowVersion: back.body.rowVersion,
        effectiveFrom: day(10),
      });
      expect(copiesOn(again.body)).toHaveLength(1);
    });

    test('a version whose days are over stays in use while a future show uses it, up to its last show', async () => {
      const s = await screen();
      const v1 = (await publishFrom(s.id, today)).body;
      await publishFrom(s.id, day(1));
      const row = () => M.ScreenLayout.rows.find((l) => l.Id === v1.id); // a rollback replaces it
      Object.assign(row(), { EffectiveFromDate: day(-9), EffectiveToDate: day(-1) });
      const usage = async () =>
        (await as(ADMIN_A, request(app).get(`${S}/${s.id}/layouts`))).body.items.map((l) => l.usage);
      const seatIds = [v1.seats[0].id];
      const fromUtc = new Date().toISOString();
      expect(await usage()).toEqual(['SCHEDULED', null]);
      expect((await block(s.id, { seatIds, fromUtc, toUtc: startOf(6) })).status).toBe(400);
      row().LastShowDate = day(5); // the subquery; proved in screens.int.test.js
      expect(await usage()).toEqual(['SCHEDULED', 'IN_USE']);
      const late = await block(s.id, { seatIds, fromUtc, toUtc: startOf(7) });
      expect(late.body.error.details[0]).toMatchObject({ path: 'body.toUtc', type: 'date.max' });
      expect(late.body.error.details[0].message).toContain(day(5));
      // its last show ends an hour after the next business day has begun
      const ends = new Date(new Date(startOf(6)).getTime() + 36e5);
      row().LastShowEndsAtUtc = ends;
      const after = new Date(ends.getTime() + 1000).toISOString();
      expect((await block(s.id, { seatIds, fromUtc, toUtc: after })).status).toBe(400);
      expect((await block(s.id, { seatIds, fromUtc, toUtc: ends.toISOString() })).status).toBe(201);
    });
  });

  test('400 details point at the offending seats', async () => {
    const s = await screen();
    const bad = [
      { row: 'A', number: 1, label: 'A1', x: 0, y: 0, seatCategoryId: 1 },
      { row: 'A', number: 2, label: 'A1', x: 1, y: 0, seatCategoryId: 1 }, // duplicate label
      { row: 'A', number: 3, label: 'A3', x: 0, y: 0, seatCategoryId: 1 }, // same cell as A1
      { row: 'B', number: 1, label: 'B1', x: 9, y: 0, seatCategoryId: 1 }, // row B on A's grid row, out of grid
      { row: 'C', number: 1, label: 'C1', x: 0, y: 2, seatCategoryId: 1, type: 'COUPLE', coupleGroup: 1 },
      { row: 'C', number: 2, label: 'C2', x: 3, y: 2, seatCategoryId: 1, type: 'COUPLE', coupleGroup: 1 }, // not adjacent
      { row: 'C', number: 4, label: 'C4', x: 5, y: 2, seatCategoryId: 1, type: 'COUPLE', coupleGroup: 7 }, // alone
      { row: 'D', number: 1, label: 'D1', x: 0, y: 3, seatCategoryId: 1, coupleGroup: 2 }, // group on a normal seat
      { row: 'D', number: 2, label: 'B5', x: 1, y: 3, seatCategoryId: 1 }, // label not row + number
      { row: 'D', number: 3, label: 'D3', x: 2, y: 3, seatCategoryId: 1, type: 'COUPLE', coupleGroup: 9 },
      { row: 'D', number: 4, label: 'D4', x: 3, y: 3, seatCategoryId: 2, type: 'COUPLE', coupleGroup: 9 }, // other category
    ];
    const res = await draft(ADMIN_A, s.id, { rowVersion: null, grid: { rows: 4, cols: 8 }, seats: bad });
    expect(res.status).toBe(400);
    const got = res.body.error.details.map((d) => `${d.path}:${d.type}`);
    expect(got).toEqual(
      expect.arrayContaining([
        'body.seats.1.label:seat.duplicate',
        'body.seats.8.label:seat.label',
        'body.seats.9.seatCategoryId:seat.couple',
        'body.seats.10.seatCategoryId:seat.couple',
        'body.seats.2.x:seat.overlap',
        'body.seats.3.x:seat.outOfGrid',
        'body.seats.3.row:seat.rowMismatch',
        'body.seats.4.coupleGroup:seat.couple',
        'body.seats.5.coupleGroup:seat.couple',
        'body.seats.6.coupleGroup:seat.couple',
        'body.seats.7.coupleGroup:seat.coupleGroup',
      ]),
    );
    const cats = await draft(ADMIN_A, s.id, {
      rowVersion: null,
      grid: { rows: 1, cols: 3 },
      seats: [
        { row: 'A', number: 1, label: 'A1', x: 0, y: 0, seatCategoryId: 3 },
        { row: 'A', number: 2, label: 'A2', x: 1, y: 0, seatCategoryId: 4 },
        { row: 'A', number: 3, label: 'A3', x: 2, y: 0, seatCategoryId: 2, type: 'WHEELCHAIR' },
      ],
    });
    expect(cats.body.error.details.map((d) => d.path)).toEqual([
      'body.seats.0.seatCategoryId',
      'body.seats.1.seatCategoryId',
    ]);
    const tooMany = await draft(ADMIN_A, s.id, {
      rowVersion: null,
      grid: { rows: 30, cols: 40 },
      seats: seats(1001),
    });
    expect(tooMany.body.error.details[0].path).toBe('body.seats');
    const good = await draft(ADMIN_A, s.id, {
      rowVersion: null,
      grid: { rows: 1, cols: 4 },
      seats: [
        { row: 'A', number: 1, label: 'A1', x: 0, y: 0, seatCategoryId: 2, type: 'COUPLE', coupleGroup: 1 },
        { row: 'A', number: 2, label: 'A2', x: 1, y: 0, seatCategoryId: 2, type: 'COUPLE', coupleGroup: 1 },
        { row: 'A', number: 3, label: 'A3', x: 3, y: 0, seatCategoryId: 1, type: 'COMPANION' },
      ],
    });
    expect(good.status).toBe(200);
  });

  test('draft concurrency: a second "new draft" → 409; replace needs the draft rowVersion; discard → 204', async () => {
    const s = await screen();
    const d1 = await draft(ADMIN_A, s.id, { rowVersion: null, grid: { rows: 1, cols: 40 }, seats: seats(5) });
    const again = await draft(ADMIN_A, s.id, {
      rowVersion: null,
      grid: { rows: 1, cols: 40 },
      seats: seats(5),
    });
    expect(again.body.error.code).toBe('STALE_WRITE');
    const d2 = await draft(ADMIN_A, s.id, {
      rowVersion: d1.body.rowVersion,
      grid: { rows: 1, cols: 40 },
      seats: seats(7),
    });
    expect(d2.body.seatCount).toBe(7);
    expect(M.Seat.rows).toHaveLength(7);
    const stale = await draft(ADMIN_A, s.id, {
      rowVersion: d1.body.rowVersion,
      grid: { rows: 1, cols: 40 },
      seats: seats(3),
    });
    expect(stale.body.error.code).toBe('STALE_WRITE');
    const pubStale = await as(ADMIN_A, request(app).post(`${S}/${s.id}/layouts/draft/publish`)).send({
      rowVersion: d1.body.rowVersion,
    });
    expect(pubStale.body.error.code).toBe('STALE_WRITE');
    db.__log.length = 0;
    const gone = await as(
      ADMIN_A,
      request(app).delete(`${S}/${s.id}/layouts/draft`).query({ rowVersion: d2.body.rowVersion }),
    );
    expect(gone.status).toBe(204);
    expect(M.Seat.rows).toHaveLength(0);
    // R8: same lock order as saveDraft/publish (layout update lock first, then seats), so a
    // concurrent discard and save can't deadlock.
    const order = db.__log
      .filter((l) => ['ScreenLayout', 'Seat'].includes(l.model))
      .map((l) => `${l.model}.${l.op}${l.hint ? `:${l.hint}` : ''}`);
    expect(order[0]).toBe('ScreenLayout.findOne:UPDLOCK');
    expect(order.indexOf('Seat.destroy')).toBeGreaterThan(0);
    expect(
      (
        await as(ADMIN_A, request(app).post(`${S}/${s.id}/layouts/draft/publish`)).send({
          rowVersion: d2.body.rowVersion,
        })
      ).status,
    ).toBe(404);
  });

  test('scope: tenant B and out-of-cinema staff get 404 on layouts; no Screens permission → 403', async () => {
    const s = await screen(ADMIN_A, { cinemaId: 200 });
    const d = await draft(ADMIN_A, s.id, { rowVersion: null, grid: { rows: 1, cols: 40 }, seats: seats(3) });
    expect((await as(ADMIN_B, request(app).get(`${S}/${s.id}/layouts/${d.body.id}`))).status).toBe(404);
    expect((await as(SITE_A, request(app).get(`${S}/${s.id}/layouts/${d.body.id}`))).status).toBe(404);
    expect(
      (await draft(SITE_A, s.id, { rowVersion: null, grid: { rows: 1, cols: 40 }, seats: seats(3) })).status,
    ).toBe(404);
    // the test box-office principal holds no Screens permission at all
    expect((await as(BOX_A, request(app).get(`${S}/${s.id}/layouts/${d.body.id}`))).status).toBe(403);
    expect(
      (
        await draft(BOX_A, s.id, {
          rowVersion: d.body.rowVersion,
          grid: { rows: 1, cols: 40 },
          seats: seats(3),
        })
      ).status,
    ).toBe(403);
  });

  test('a seat category used by a current or draft layout can’t be deactivated (409 IN_USE, rolled back)', async () => {
    const s = await screen();
    await draft(ADMIN_A, s.id, { rowVersion: null, grid: { rows: 1, cols: 40 }, seats: seats(3) });
    const cat = M.SeatCategory.rows[0];
    const res = await as(ADMIN_A, request(app).post(`/api/admin/masters/seat-categories/1/deactivate`)).send({
      rowVersion: Buffer.from(cat.RowVersion).toString('base64'),
    });
    expect(res.status).toBe(409);
    expect(res.body.error.details).toEqual({ reason: 'IN_USE', usedBy: 'seat layout' });
    expect(M.SeatCategory.rows[0].IsActive).toBe(true);
  });
});

describe('seat blocks and history', () => {
  async function published(n = 5) {
    const s = await screen();
    const d = await draft(ADMIN_A, s.id, { rowVersion: null, grid: { rows: 1, cols: 40 }, seats: seats(n) });
    const p = await as(ADMIN_A, request(app).post(`${S}/${s.id}/layouts/draft/publish`)).send({
      rowVersion: d.body.rowVersion,
    });
    return { s, layout: p.body };
  }
  const block = (p, id, body) => as(p, request(app).post(`${S}/${id}/seat-blocks`)).send(body);
  // Relative to now: blocks must end in the future and start at most 24 h back.
  const day = (n) =>
    new Date(
      Date.UTC(2000, 0, 1) + Math.ceil((Date.now() - Date.UTC(2000, 0, 1)) / 864e5 + n) * 864e5,
    ).toISOString();
  const range = { fromUtc: new Date(Date.now() - 36e5).toISOString(), toUtc: day(5) };

  test('releasing goes on to every partner of a couple seat, in each layout version (D122)', () => {
    for (const sql of [LOCK_BLOCKED_SEATS_SQL, RELEASE_BLOCKS_SQL]) {
      expect(sql).toMatch(
        /WHILE @added > 0\s+BEGIN\s+INSERT INTO @roots[^;]*;\s*SET @added = @@ROWCOUNT;\s*END;/,
      );
      // The index on CarriedFromId can't be used inside a function.
      expect(sql).not.toMatch(/ISNULL\(b\.CarriedFromId, b\.Id\) = r\.Id|r\.Id = ISNULL/);
    }
  });

  test('the history says what the seat is at this moment, not in the time of the block', () => {
    for (const sql of [INSERT_BLOCKS_SQL, RELEASE_BLOCKS_SQL])
      expect(sql).toContain('o.FromUtc <= @now AND (o.ToUtc IS NULL OR o.ToUtc > @now)');
    expect(INSERT_BLOCKS_SQL).toContain("CASE WHEN $fromUtc <= @now THEN 'BLOCKED' ELSE was.Status END");
    expect(RELEASE_BLOCKS_SQL).toContain("CASE WHEN b.FromUtc <= @now THEN 'BLOCKED' ELSE still.Status END");
  });

  test('every value of the block statements is a bind parameter', () => {
    const all = [
      BLOCK_SEATS_SQL,
      BLOCK_CLASHES_SQL,
      INSERT_BLOCKS_SQL,
      LOCK_BLOCKED_SEATS_SQL,
      RELEASE_BLOCKS_SQL,
      OTHER_LAYOUTS_SQL,
      RECALCULATE_BLOCKS_SQL,
      LOCK_SCREENS_SQL,
    ];
    for (const sql of all) {
      expect(sql).not.toMatch(/:[a-z]\w+/i);
      expect(sql).toMatch(/\$tenantId\b/);
    }
  });

  test('no current layout → 409 NO_LAYOUT', async () => {
    const s = await screen();
    const res = await block(ADMIN_A, s.id, { seatIds: [1], reason: 'BROKEN', ...range });
    expect(res.body.error.details).toEqual({ reason: 'NO_LAYOUT' });
  });

  test('block seats of the current layout; history written; overlap → 409 with labels; release once', async () => {
    const { s, layout } = await published();
    const [a1, a2, a3] = layout.seats;
    const res = await block(ADMIN_A, s.id, {
      seatIds: [a1.id, a2.id],
      reason: 'BROKEN',
      note: 'cushion',
      ...range,
    });
    expect(res.status).toBe(201);
    expect(res.body.items.map((b) => b.seatLabel)).toEqual(['A1', 'A2']);
    expect(M.SeatStatusHistory.rows.map((h) => [h.SeatId, h.OldStatus, h.NewStatus])).toEqual([
      [a1.id, 'AVAILABLE', 'BLOCKED'],
      [a2.id, 'AVAILABLE', 'BLOCKED'],
    ]);
    const overlap = await block(ADMIN_A, s.id, {
      seatIds: [a2.id, a3.id],
      reason: 'BROKEN',
      fromUtc: day(4),
      toUtc: null,
    });
    expect(overlap.body.error.details).toEqual({ reason: 'OVERLAP', seats: ['A2'] });
    const after = await block(ADMIN_A, s.id, {
      seatIds: [a2.id],
      reason: 'VIP',
      fromUtc: day(5),
      toUtc: null,
    });
    expect(after.status).toBe(201);
    // S9: a broken seat can also be under a house block for the same time.
    const both = await block(ADMIN_A, s.id, { seatIds: [a3.id], reason: 'HOUSE', ...range });
    const broken = await block(ADMIN_A, s.id, { seatIds: [a3.id], reason: 'BROKEN', ...range });
    expect([both.status, broken.status]).toEqual([201, 201]);
    const releaseA3 = (made) =>
      as(ADMIN_A, request(app).post(`${S}/${s.id}/seat-blocks/${made.body.items[0].id}/release`));
    await releaseA3(broken);
    expect(M.SeatStatusHistory.rows.at(-1)).toMatchObject({ SeatId: a3.id, NewStatus: 'BLOCKED' });
    await releaseA3(both);
    expect(M.SeatStatusHistory.rows.at(-1)).toMatchObject({ SeatId: a3.id, NewStatus: 'AVAILABLE' });

    const blockId = res.body.items[0].id;
    const rel = await as(ADMIN_A, request(app).post(`${S}/${s.id}/seat-blocks/${blockId}/release`));
    expect(rel.body.releasedAtUtc).not.toBeNull();
    expect(M.SeatStatusHistory.rows.at(-1)).toMatchObject({
      SeatId: a1.id,
      OldStatus: 'BLOCKED',
      NewStatus: 'AVAILABLE',
    });
    const twice = await as(ADMIN_A, request(app).post(`${S}/${s.id}/seat-blocks/${blockId}/release`));
    expect(twice.body.error.details).toEqual({ reason: 'RELEASED', blockIds: [blockId] });

    const hist = await as(ADMIN_A, request(app).get(`${S}/${s.id}/seats/${a1.id}/history`));
    expect(hist.body.items.map((h) => h.newStatus)).toEqual(['AVAILABLE', 'BLOCKED']);
    expect(hist.body.nextCursor).toBeNull();
    // A49: keyset pages, newest first; an invalid cursor is a 400.
    const H = `${S}/${s.id}/seats/${a1.id}/history`;
    const p1 = await as(ADMIN_A, request(app).get(H).query({ pageSize: 1 }));
    expect(p1.body.items.map((h) => h.newStatus)).toEqual(['AVAILABLE']);
    expect(typeof p1.body.nextCursor).toBe('string');
    const p2 = await as(ADMIN_A, request(app).get(H).query({ pageSize: 1, cursor: p1.body.nextCursor }));
    expect(p2.body.items.map((h) => h.newStatus)).toEqual(['BLOCKED']);
    expect(p2.body.nextCursor).toBeNull();
    expect((await as(ADMIN_A, request(app).get(H).query({ cursor: 'nope' }))).status).toBe(400);
    // A5.6: offsets deeper than 10 000 rows are refused.
    const deep = await as(ADMIN_A, request(app).get(`${S}/${s.id}/seat-blocks`).query({ page: 401 }));
    expect(deep.status).toBe(400);
    const active = await as(ADMIN_A, request(app).get(`${S}/${s.id}/seat-blocks`).query({ active: true }));
    expect(active.body.items.map((b) => b.seatLabel).sort()).toEqual(['A2', 'A2']);
  });

  test('D87: many blocks are released together, all or none; tenant B → 404; 403 without edit', async () => {
    const { s, layout } = await published();
    const made = await block(ADMIN_A, s.id, {
      seatIds: layout.seats.map((x) => x.id),
      reason: 'HOUSE',
      ...range,
    });
    const ids = made.body.items.map((b) => b.id);
    const release = (p, blockIds) =>
      as(p, request(app).post(`${S}/${s.id}/seat-blocks/release`)).send({ blockIds });
    expect((await release(ADMIN_B, ids)).status).toBe(404);
    expect((await release(BOX_A, ids)).status).toBe(403);
    expect((await release(ADMIN_A, [...ids, 9999])).status).toBe(404);
    expect(M.SeatBlock.rows.every((b) => b.ReleasedAtUtc === null)).toBe(true);
    const first = await release(ADMIN_A, ids.slice(0, 2));
    expect(first.body).toEqual({ released: 2 });
    expect(audit).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'SEATS_UNBLOCKED',
        entity: 'Screen',
        entityId: s.id,
        before: {
          blocks: ['A1', 'A2'].map((seat, i) => ({ id: ids[i], seat, reason: 'HOUSE', ...range })),
        },
      }),
    );
    const mixed = await release(ADMIN_A, ids);
    expect(mixed.status).toBe(409);
    expect(mixed.body.error.details).toEqual({ reason: 'RELEASED', blockIds: ids.slice(0, 2) });
    expect(M.SeatBlock.rows.filter((b) => b.ReleasedAtUtc === null)).toHaveLength(3); // rolled back
    expect(M.SeatStatusHistory.rows.filter((h) => h.NewStatus === 'AVAILABLE')).toHaveLength(2);
    for (const bad of [[], [ids[2], ids[2]], ['x']]) expect((await release(ADMIN_A, bad)).status).toBe(400);
  });

  test('one block or many: the same status, reason, history and audit', async () => {
    const { s, layout } = await published();
    const ways = {
      one: (id) => as(ADMIN_A, request(app).post(`${S}/${s.id}/seat-blocks/${id}/release`)),
      many: (id) =>
        as(ADMIN_A, request(app).post(`${S}/${s.id}/seat-blocks/release`)).send({ blockIds: [id] }),
    };
    const seen = {};
    for (const [way, release] of Object.entries(ways)) {
      const make = async (seat) =>
        (await block(ADMIN_A, s.id, { seatIds: [seat.id], reason: 'HOUSE', ...range })).body.items[0].id;
      const id = await make(layout.seats[0]);
      audit.mockClear();
      const ok = await release(id);
      const [[, written]] = audit.mock.calls;
      const history = M.SeatStatusHistory.rows.at(-1);
      const again = await release(id);
      const over = await make(layout.seats[1]);
      M.SeatBlock.rows.find((b) => b.Id === over).ToUtc = new Date(Date.now() - 1000);
      const ended = await release(over);
      M.SeatBlock.rows.find((b) => b.Id === over).ReleasedAtUtc = new Date(); // out of the way
      const unknown = await release(9999);
      expect(again.body.error.details).toEqual({ reason: 'RELEASED', blockIds: [id] });
      expect(ended.body.error.details).toEqual({ reason: 'ENDED', blockIds: [over] });
      seen[way] = {
        status: [ok, again, ended, unknown].map((r) => r.status),
        messages: [again, ended].map((r) => r.body.error.message),
        history: [history.OldStatus, history.NewStatus, history.Reason],
        audit: {
          ...written,
          before: { blocks: written.before.blocks.map((b) => ({ ...b, id: b.id === id })) },
        },
      };
    }
    expect(seen.one).toEqual(seen.many);
    expect(seen.one.status).toEqual([200, 409, 409, 404]);
    expect(seen.one.audit).toEqual({
      action: 'SEATS_UNBLOCKED',
      entity: 'Screen',
      entityId: s.id,
      before: { blocks: [{ id: true, seat: 'A1', reason: 'HOUSE', ...range }] },
    });
  });

  test('400: a seat of another layout / screen, toUtc before fromUtc; tenant B → 404; 403 without edit', async () => {
    const { s } = await published();
    const s2 = await screen(ADMIN_A, { code: 'S2', name: 'Two' });
    const d = await draft(ADMIN_A, s2.id, { rowVersion: null, grid: { rows: 1, cols: 40 }, seats: seats(2) });
    const foreign = await block(ADMIN_A, s.id, { seatIds: [d.body.seats[0].id], reason: 'BROKEN', ...range });
    expect(foreign.body.error.details[0]).toMatchObject({ path: 'body.seatIds.0', type: 'ref.invalid' });
    const backwards = await block(ADMIN_A, s.id, {
      seatIds: [1],
      reason: 'BROKEN',
      fromUtc: range.toUtc,
      toUtc: range.fromUtc,
    });
    expect(backwards.body.error.details[0].path).toBe('body.toUtc');
    expect((await block(ADMIN_B, s.id, { seatIds: [1], reason: 'BROKEN', ...range })).status).toBe(404);
    expect((await block(BOX_A, s.id, { seatIds: [1], reason: 'BROKEN', ...range })).status).toBe(403);
  });

  test('times: an offset is required, no start > 24 h back, no end in the past; an ended block can’t be released', async () => {
    const { s, layout } = await published();
    const seatIds = [layout.seats[0].id];
    const noZone = await block(ADMIN_A, s.id, { seatIds, reason: 'BROKEN', fromUtc: '2030-01-01T10:00:00' });
    expect(noZone.body.error.details[0].path).toBe('body.fromUtc');
    const old = await block(ADMIN_A, s.id, {
      seatIds,
      reason: 'BROKEN',
      fromUtc: '2000-01-01T00:00:00Z',
      toUtc: '2000-01-02T00:00:00Z',
    });
    expect(old.body.error.details.map((d) => d.path)).toEqual(['body.fromUtc', 'body.toUtc']);
    expect(M.SeatBlock.rows).toHaveLength(0);
    const offset = await block(ADMIN_A, s.id, {
      seatIds,
      reason: 'BROKEN',
      fromUtc: new Date(Date.now() - 3600e3).toISOString().replace('Z', '+00:00'),
      toUtc: null,
    });
    expect(offset.status).toBe(201);
    // An ended block (e.g. its end passed while it stayed open in the table) can't be released.
    M.SeatBlock.rows[0].ToUtc = new Date(Date.now() - 1000);
    const rel = await as(
      ADMIN_A,
      request(app).post(`${S}/${s.id}/seat-blocks/${M.SeatBlock.rows[0].Id}/release`),
    );
    expect(rel.body.error.details).toEqual({ reason: 'ENDED', blockIds: [M.SeatBlock.rows[0].Id] });
  });

  test('A40: a block that ends while the release waits for the seat is not released', async () => {
    const { s, layout } = await published();
    const made = await block(ADMIN_A, s.id, {
      seatIds: [layout.seats[0].id],
      reason: 'BROKEN',
      fromUtc: new Date(Date.now() - 3600e3).toISOString(),
      toUtc: new Date(Date.now() + 3600e3).toISOString(),
    });
    expect(made.status).toBe(201);
    const row = M.SeatBlock.rows[0];
    // open when the seat lock is asked for; over before the compare-and-set runs
    db.__setSql((sql, ...rest) => {
      if (sql === LOCK_BLOCKED_SEATS_SQL) row.ToUtc = new Date(Date.now() - 1000);
      return sqlHandler(sql, ...rest);
    });
    const rel = await as(ADMIN_A, request(app).post(`${S}/${s.id}/seat-blocks/${row.Id}/release`));
    expect(rel.body.error.details).toEqual({ reason: 'ENDED', blockIds: [row.Id] });
    expect(row.ReleasedAtUtc ?? null).toBeNull();
  });

  describe('the open shows a block covers (D90, D97)', () => {
    /** One open show (id 1), two days from now, with a row for each seat of the layout. */
    async function withShow(extra) {
      const { s, layout } = await published();
      M.Show.rows.push(showOn(s, layout, { Id: 1, ...extra }));
      for (const x of layout.seats)
        M.ShowSeat.rows.push({
          TenantId: 10,
          ShowId: 1,
          SeatId: x.id,
          Status: 'AVAILABLE',
          SeatBlockId: null,
          BlockReason: null,
        });
      return { s, seatIds: layout.seats.map((x) => x.id) };
    }
    const soon = () => new Date(Date.now() + 864e5).toISOString();
    const send = (s, seatIds, reason = 'BROKEN') =>
      block(ADMIN_A, s.id, { seatIds, reason, fromUtc: soon(), toUtc: null });
    const release = (s, made) =>
      as(ADMIN_A, request(app).post(`${S}/${s.id}/seat-blocks/${made.body.items[0].id}/release`));

    test('a booked seat refuses the whole block, naming the seats and shows', async () => {
      const { s, seatIds } = await withShow();
      M.ShowSeat.rows[1].Status = 'BOOKED';
      const res = await send(s, seatIds.slice(0, 2));
      expect(res.status).toBe(409);
      expect(res.body.error.details).toEqual({
        reason: 'SEATS_BOOKED',
        seats: ['A2'],
        shows: [{ id: 1, startsAtUtc: M.Show.rows[0].StartsAtUtc.toISOString() }],
      });
      expect(M.SeatBlock.rows).toHaveLength(0);
      expect(M.SeatStatusHistory.rows).toHaveLength(0);
      expect(M.ShowSeat.rows.every((x) => x.SeatBlockId === null)).toBe(true);
    });

    test('a held seat is blocked and listed; its sale state stays', async () => {
      const { s, seatIds } = await withShow();
      M.ShowSeat.rows[0].Status = 'HELD';
      const res = await send(s, seatIds.slice(0, 2));
      expect(res.status).toBe(201);
      expect(res.body.heldSeats).toEqual([{ showId: 1, seatLabel: 'A1' }]);
      expect(M.ShowSeat.rows.slice(0, 3).map((x) => [x.Status, x.BlockReason])).toEqual([
        ['HELD', 'BROKEN'],
        ['AVAILABLE', 'BROKEN'],
        ['AVAILABLE', null],
      ]);
    });

    test('the same labels still on sale on other layout versions are named, by version (D111)', async () => {
      const { s, seatIds } = await withShow();
      expect((await send(s, [seatIds[0]])).body.otherLayouts).toEqual([]);
      otherLayoutRows = [
        { LayoutId: 7, Version: 1, Label: 'A2' },
        { LayoutId: 7, Version: 1, Label: 'A3' },
        { LayoutId: 8, Version: 2, Label: 'A2' },
      ];
      expect((await send(s, seatIds.slice(1, 3))).body.otherLayouts).toEqual([
        { screenLayoutId: 7, version: 1, seatLabels: ['A2', 'A3'] },
        { screenLayoutId: 8, version: 2, seatLabels: ['A2'] },
      ]);
    });

    test('releasing stores the next block that covers the show, or none', async () => {
      const { s, seatIds } = await withShow();
      const vip = await send(s, [seatIds[0]], 'VIP');
      const broken = await send(s, [seatIds[0]]);
      expect(vip.body.heldSeats).toEqual([]);
      expect(M.ShowSeat.rows[0].BlockReason).toBe('BROKEN');
      expect((await release(s, broken)).status).toBe(200);
      expect(M.ShowSeat.rows[0]).toMatchObject({ BlockReason: 'VIP', SeatBlockId: vip.body.items[0].id });
      await release(s, vip);
      expect(M.ShowSeat.rows[0]).toMatchObject({ BlockReason: null, SeatBlockId: null });
    });

    test('a house block does not cover a show whose house seats were released, so a sold one does not refuse it', async () => {
      const { s, seatIds } = await withShow({ HouseSeatsReleasedAtUtc: new Date() });
      M.ShowSeat.rows[0].Status = 'BOOKED';
      expect((await send(s, [seatIds[0]], 'HOUSE')).status).toBe(201);
      expect((await send(s, [seatIds[0]])).body.error.details.reason).toBe('SEATS_BOOKED');
      // The same when another block was put on the seat before it was sold.
      M.ShowSeat.rows[1].Status = 'HELD';
      expect((await send(s, [seatIds[1]], 'VIP')).status).toBe(201);
      M.ShowSeat.rows[1].Status = 'BOOKED';
      expect((await send(s, [seatIds[1]], 'HOUSE')).status).toBe(201);
    });

    test('a show closed before its start still has ticket holders; a running one is left alone once closed', async () => {
      const { s, seatIds } = await withShow({ Status: 'CLOSED' });
      M.ShowSeat.rows[0].Status = 'BOOKED';
      expect((await send(s, [seatIds[0]])).body.error.details.reason).toBe('SEATS_BOOKED');
      M.Show.rows[0].StartsAtUtc = new Date(Date.now() - 1000);
      expect((await send(s, [seatIds[0]])).status).toBe(201);
    });
  });
});

describe('online seat rules', () => {
  test('replace with the screen rowVersion; exactly one rule kind; online channels only; tenant B → 404', async () => {
    const s = await screen();
    const items = [
      { seatCategoryId: 1, salesChannelId: 1, releaseMinutesBeforeShow: 20 },
      { seatCategoryId: 2, salesChannelId: 1, maxOnlinePercent: 60 },
    ];
    const put = await as(ADMIN_A, request(app).put(`${S}/${s.id}/online-seat-rules`)).send({
      rowVersion: s.rowVersion,
      items,
    });
    expect(put.status).toBe(200);
    expect(put.body.items).toEqual([
      { seatCategoryId: 1, salesChannelId: 1, releaseMinutesBeforeShow: 20, maxOnlinePercent: null },
      { seatCategoryId: 2, salesChannelId: 1, releaseMinutesBeforeShow: null, maxOnlinePercent: 60 },
    ]);
    const both = await as(ADMIN_A, request(app).put(`${S}/${s.id}/online-seat-rules`)).send({
      rowVersion: put.body.rowVersion,
      items: [{ seatCategoryId: 1, salesChannelId: 1, releaseMinutesBeforeShow: 20, maxOnlinePercent: 5 }],
    });
    expect(both.body.error.details[0].path).toBe('body.items.0');
    const pos = await as(ADMIN_A, request(app).put(`${S}/${s.id}/online-seat-rules`)).send({
      rowVersion: put.body.rowVersion,
      items: [{ seatCategoryId: 3, salesChannelId: 2, maxOnlinePercent: 5 }],
    });
    expect(pos.body.error.details.map((d) => `${d.path}:${d.type}`)).toEqual([
      'body.items.0.seatCategoryId:ref.invalid',
      'body.items.0.salesChannelId:channel.offline',
    ]);
    const stale = await as(ADMIN_A, request(app).put(`${S}/${s.id}/online-seat-rules`)).send({
      rowVersion: s.rowVersion,
      items: [],
    });
    expect(stale.body.error.code).toBe('STALE_WRITE');
    expect((await as(ADMIN_B, request(app).get(`${S}/${s.id}/online-seat-rules`))).status).toBe(404);
    const dupes = await as(ADMIN_A, request(app).put(`${S}/${s.id}/online-seat-rules`)).send({
      rowVersion: put.body.rowVersion,
      items: [items[0], items[0]],
    });
    expect(dupes.status).toBe(400);
  });

  test('a category or channel used by a rule can’t be deactivated, nor the channel made offline', async () => {
    const s = await screen();
    await as(ADMIN_A, request(app).put(`${S}/${s.id}/online-seat-rules`)).send({
      rowVersion: s.rowVersion,
      items: [{ seatCategoryId: 2, salesChannelId: 1, maxOnlinePercent: 50 }],
    });
    const rv = (row) => Buffer.from(row.RowVersion).toString('base64');
    const cat = await as(ADMIN_A, request(app).post('/api/admin/masters/seat-categories/2/deactivate')).send({
      rowVersion: rv(M.SeatCategory.rows[1]),
    });
    expect(cat.body.error.details).toEqual({ reason: 'IN_USE', usedBy: 'online seat rule' });
    expect(M.SeatCategory.rows[1].IsActive).toBe(true);
    const web = M.SalesChannel.rows[0];
    const off = await as(ADMIN_A, request(app).post('/api/admin/masters/sales-channels/1/deactivate')).send({
      rowVersion: rv(web),
    });
    expect(off.body.error.details).toEqual({ reason: 'IN_USE', usedBy: 'online seat rule' });
    const offline = await as(ADMIN_A, request(app).put('/api/admin/masters/sales-channels/1')).send({
      name: 'Kiosk',
      code: 'KIOSK',
      channelType: 'OFFLINE',
      allowedModules: [],
      rowVersion: rv(M.SalesChannel.rows[0]),
    });
    expect(offline.body.error.details).toEqual({ reason: 'IN_USE', usedBy: 'online seat rule' });
    expect(M.SalesChannel.rows[0].ChannelType).toBe('ONLINE');
  });
});
