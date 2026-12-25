'use strict';
// The back-office jobs against real SQL Server (RLS on). They work on every company's shows, so each test
// looks only at the shows it made.
const request = require('supertest');
const { closeDb, withTransaction, withSystemContext, getModels, withTenant } = require('@cbp/db');
const { als } = require('@cbp/db/cls');
const { runBatches } = require('@cbp/common/jobs');
const { setup, sql, showableFilm } = require('./intSetup');
const { lockScreen } = require('../src/services/screenLock');
const { CLOSE_SHOWS, PURGE_SHOW_SEATS } = require('../src/jobs/shows');
const { releaseHouseSeats } = require('../src/jobs/houseSeats');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
// A Sunday and the Monday after it: only the business date decides which rule matches.
const SUNDAY = '2027-01-10';
const MONDAY = '2027-01-11';

let A;
let ctx;
let call;
let cinemaId;
let screenId;
let categoryId;
let layout;
let base;
let house;
let vip;

beforeAll(async () => {
  const made = await setup(1);
  [A] = made.tenants;
  ctx = { tenantId: A.id, userId: A.adminId, cinemaIds: null, requestId: 'jobs-test' };
  call = async (method, path, body) => {
    const res = await request(made.app)[method](`/api/admin${path}`).set('Authorization', A.auth).send(body);
    if (res.status > 299) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(res.body)}`);
    return res.body;
  };
  const [geo] = await sql(
    `SELECT TOP 1 c.CityId, c.StateId, (SELECT TOP 1 TimeZoneId FROM Master.TimeZone WHERE TimeZoneCode = 'Asia/Kolkata') AS TimeZoneId
       FROM Master.City c WHERE c.IsActive = 1 ORDER BY c.CityId`,
  );
  const company = await call('post', '/masters/companies', {
    name: 'Jobs Co',
    shortName: 'Jobs',
    companyType: 'PRIVATE_LIMITED',
    pan: 'JOBSP1234J',
  });
  cinemaId = (
    await call('post', '/cinemas', {
      companyId: company.id,
      code: 'JOBSC',
      name: 'Jobs Cinema',
      stateId: geo.StateId,
      cityId: geo.CityId,
      addressLine1: 'Main Road',
      timeZoneId: geo.TimeZoneId,
    })
  ).id;
  categoryId = (
    await call('post', '/masters/seat-categories', { name: 'Gold', code: 'GOLD', colorHex: '#FFAA00' })
  ).id;
  screenId = (
    await call('post', '/screens', { cinemaId, code: 'S1', name: 'Screen 1', screenType: 'STANDARD' })
  ).id;
  const seat = (number) => ({
    row: 'A',
    number,
    label: `A${number}`,
    x: number - 1,
    y: 0,
    seatCategoryId: categoryId,
    type: 'NORMAL',
    coupleGroup: null,
  });
  const draft = await call('put', `/screens/${screenId}/layouts/draft`, {
    rowVersion: null,
    grid: { rows: 1, cols: 3 },
    seats: [seat(1), seat(2), seat(3)],
  });
  layout = await call('post', `/screens/${screenId}/layouts/draft/publish`, { rowVersion: draft.rowVersion });
  const film = await showableFilm(made.app, A.auth, [screenId], 'JOBS');
  const [{ rating }] = await sql('SELECT MIN(Id) AS rating FROM dbo.CensorRating');
  base = {
    TenantId: A.id,
    CinemaId: cinemaId,
    ScreenId: screenId,
    MovieId: film.movieId,
    LanguageId: film.languageId,
    MovieFormatId: film.movieFormatId,
    CensorRatingId: rating,
    DurationMinutes: 120,
    IntervalMinutes: 0,
    CleaningMinutes: 0,
    Status: 'OPEN',
    ScreenLayoutId: layout.id,
  };
  // Seats 1 and 2 are house seats; seat 2 also has a VIP block behind it. Seat 3 is free.
  const block = async (reason, seatIds) =>
    (
      await call('post', `/screens/${screenId}/seat-blocks`, {
        seatIds,
        reason,
        fromUtc: new Date(Date.now() + HOUR).toISOString(),
        toUtc: null,
      })
    ).items;
  const [one, two] = layout.seats.map((s) => s.id);
  house = await block('HOUSE', [one, two]);
  [vip] = await block('VIP', [two]);
});
afterAll(() => closeDb());

/** An opened show starting this long from now, with its seats blocked as opening it would. */
const openShow = (startsIn, extra = {}) =>
  withTransaction(ctx, async () => {
    const StartsAtUtc = new Date(Date.now() + startsIn);
    const show = await getModels().Show.create({
      ...base,
      BusinessDate: SUNDAY,
      StartsAtUtc,
      EndsAtUtc: new Date(StartsAtUtc.getTime() + 2 * HOUR),
      OpenedAtUtc: new Date(),
      ...extra,
    });
    for (const s of layout.seats) {
      const block = startsIn > 0 && house.find((b) => Number(b.seatId) === Number(s.id));
      await getModels().ShowSeat.create({
        ShowId: show.Id,
        SeatId: s.id,
        TenantId: A.id,
        SeatCategoryId: categoryId,
        Status: 'AVAILABLE',
        BlockedOnline: false,
        BlockedPos: false,
        SeatBlockId: block ? block.id : null,
        BlockReason: block ? 'HOUSE' : null,
        UpdatedAtUtc: new Date(),
      });
    }
    return show.Id;
  });
const readShow = (Id) =>
  withTransaction(ctx, () =>
    getModels().Show.findOne({
      where: withTenant(ctx, { Id }),
      attributes: ['Status', 'HouseSeatsReleasedAtUtc', 'SeatsPurgedAtUtc'],
    }),
  );
const seatsOf = (ShowId) =>
  withTransaction(ctx, () =>
    getModels().ShowSeat.findAll({
      where: withTenant(ctx, { ShowId }),
      attributes: ['SeatId', 'SeatBlockId', 'BlockReason'],
      order: [['SeatId', 'ASC']],
    }),
  );
const auditOf = (id, action) =>
  withTransaction(ctx, () =>
    sql(
      'SELECT TenantId, UserId, AfterJson FROM dbo.AuditLog WHERE TenantId = :t AND Entity = :e AND EntityId = :id AND Action = :action',
      { t: A.id, e: 'Show', id: String(id), action },
    ),
  );

test('closeShows: open shows that started 30 minutes ago, once, with an audit row', async () => {
  const due = await openShow(-31 * MINUTE);
  const early = await openShow(-28 * MINUTE);
  // Over before the 30 minutes: it must not stay on sale.
  const short = await openShow(-20 * MINUTE, { EndsAtUtc: new Date(Date.now() - MINUTE) });
  // Online booking goes on for two hours after the start (D126): it stays open until then.
  const selling = await openShow(-60 * MINUTE, { BookingClosesMinutes: 120 });
  const sold = await openShow(-60 * MINUTE, { BookingClosesMinutes: 45 });
  const cancelled = await openShow(-60 * MINUTE, { Status: 'CANCELLED', CancelledAtUtc: new Date() });
  const opts = { batchSize: 1, maxBatches: 1000 };
  const out = await runBatches(CLOSE_SHOWS, opts);
  expect(out.skipped).toBe(false);
  expect(out.closed).toBeGreaterThanOrEqual(1);
  await runBatches(CLOSE_SHOWS, opts);
  expect((await readShow(due)).Status).toBe('CLOSED');
  expect((await readShow(short)).Status).toBe('CLOSED');
  expect((await readShow(early)).Status).toBe('OPEN');
  expect((await readShow(selling)).Status).toBe('OPEN');
  expect((await readShow(sold)).Status).toBe('CLOSED');
  expect((await readShow(cancelled)).Status).toBe('CANCELLED');
  const rows = await auditOf(due, 'SHOW_CLOSED');
  expect(rows).toEqual([{ TenantId: A.id, UserId: null, AfterJson: '{"status":"CLOSED"}' }]);
});

test('closeShows never waits for a buyer: the show is left for the next run', async () => {
  const [busy, free] = [await openShow(-31 * MINUTE), await openShow(-31 * MINUTE)];
  const run = () => runBatches(CLOSE_SHOWS, { batchSize: 500, maxBatches: 1 });
  await withTransaction(ctx, async () => {
    // The shared lock a hold or confirm keeps until it commits.
    await sql('SELECT Status FROM dbo.Show WITH (HOLDLOCK, ROWLOCK) WHERE TenantId = :t AND Id = :busy', {
      t: A.id,
      busy,
    });
    await als.exit(run); // on its own connection
    const status = async (id) => (await als.exit(() => readShow(id))).Status;
    expect([await status(busy), await status(free)]).toEqual(['OPEN', 'CLOSED']);
  });
  await run();
  expect((await readShow(busy)).Status).toBe('CLOSED');
}, 20000);

test('purgeShowSeats: only the seats and quotas of shows that ended more than 90 days ago; the show stays', async () => {
  const closed = { Status: 'CLOSED' };
  const old = await openShow(-91 * DAY, closed);
  const recent = await openShow(-89 * DAY, closed);
  const quotas = (text) =>
    withTransaction(ctx, () => sql(text, { t: A.id, old, recent, category: categoryId }));
  await quotas(`INSERT INTO dbo.ShowOnlineQuota (TenantId, ShowId, SalesChannelId, SeatCategoryId, LimitSeats)
    SELECT :t, s.Id, (SELECT MIN(SalesChannelId) FROM Master.SalesChannel WHERE TenantId = :t), :category, 1
      FROM dbo.Show s WHERE s.TenantId = :t AND s.Id IN (:old, :recent)`);
  const out = await runBatches(PURGE_SHOW_SEATS, { batchSize: 2, maxBatches: 1000 });
  expect(out.skipped).toBe(false);
  expect(out.deleted).toBeGreaterThanOrEqual(3);
  expect(await seatsOf(old)).toEqual([]);
  expect(await seatsOf(recent)).toHaveLength(3);
  expect(await quotas('SELECT ShowId FROM dbo.ShowOnlineQuota WHERE TenantId = :t')).toEqual([
    { ShowId: recent },
  ]);
  expect((await readShow(old)).Status).toBe('CLOSED');
  // The show is marked, so no later run reads it again.
  expect((await readShow(old)).SeatsPurgedAtUtc).toBeInstanceOf(Date);
  expect((await readShow(recent)).SeatsPurgedAtUtc).toBeNull();
  expect((await runBatches(PURGE_SHOW_SEATS, { batchSize: 2, maxBatches: 1 })).deleted).toBe(0);
});

describe('releaseHouseSeats', () => {
  const rule = (extra) => ({
    screenId: null,
    releaseMinutesBeforeShow: 60,
    daysOfWeek: [7],
    fromDate: null,
    toDate: null,
    note: null,
    ...extra,
  });
  const setRules = async (...items) => {
    const { rowVersion } = await call('get', `/cinemas/${cinemaId}/house-release-rules`);
    await call('put', `/cinemas/${cinemaId}/house-release-rules`, { rowVersion, items });
  };
  const released = async (id) => (await readShow(id)).HouseSeatsReleasedAtUtc !== null;

  test('the earliest matching rule decides; the VIP block behind a house seat takes over', async () => {
    // For the whole cinema 60 minutes before, for this screen a day before.
    await setRules(rule(), rule({ screenId, releaseMinutesBeforeShow: 1440 }));
    const due = await openShow(23 * HOUR);
    const later = await openShow(26 * HOUR);
    const monday = await openShow(23 * HOUR, { BusinessDate: MONDAY });
    await releaseHouseSeats();
    expect(await released(due)).toBe(true);
    expect(await released(later)).toBe(false);
    expect(await released(monday)).toBe(false);
    const now = (await seatsOf(due)).map((s) => [s.BlockReason, s.SeatBlockId && Number(s.SeatBlockId)]);
    expect(now).toEqual([
      [null, null],
      ['VIP', Number(vip.id)],
      [null, null],
    ]);
    expect((await seatsOf(monday)).map((s) => s.BlockReason)).toEqual(['HOUSE', 'HOUSE', null]);
    // Once only.
    await releaseHouseSeats();
    const rows = await auditOf(due, 'HOUSE_SEATS_RELEASED');
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].AfterJson)).toMatchObject({ seatsChanged: 2 });
  });

  test('the dates of a rule are inclusive', async () => {
    const day = { releaseMinutesBeforeShow: 1440, daysOfWeek: [1, 7] };
    await setRules(rule({ ...day, fromDate: MONDAY, toDate: MONDAY }));
    const sunday = await openShow(22 * HOUR);
    const monday = await openShow(22 * HOUR, { BusinessDate: MONDAY });
    await releaseHouseSeats();
    expect(await released(sunday)).toBe(false);
    expect(await released(monday)).toBe(true);
  });

  test('a busy screen, or another instance running the job, leaves the show for the next run', async () => {
    await setRules(rule({ releaseMinutesBeforeShow: 1440 }));
    const id = await openShow(21 * HOUR);
    /** Runs the job while another transaction holds what `take` takes. */
    const during = async (take) => {
      let open;
      let reached;
      const opened = new Promise((r) => (open = r));
      const held = new Promise((r) => (reached = r));
      const done = take(async () => {
        reached();
        await opened;
      });
      await Promise.race([held, done]);
      try {
        return await releaseHouseSeats();
      } finally {
        open();
        await done;
      }
    };
    const busy = await during((then) =>
      withTransaction(ctx, async () => {
        await lockScreen(ctx, screenId);
        await then();
      }),
    );
    expect(busy.busy).toBeGreaterThanOrEqual(1);
    expect(await released(id)).toBe(false);
    const other = await during((then) =>
      withSystemContext('test:hold-job-lock', async () => {
        await sql(
          `DECLARE @r INT;
           EXEC @r = sp_getapplock @Resource = 'job:releaseHouseSeats', @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 0;
           SELECT @r AS locked;`,
        );
        await then();
      }),
    );
    expect(other.skipped).toBe(true);
    expect(await released(id)).toBe(false);
    await releaseHouseSeats();
    expect(await released(id)).toBe(true);
  });
});
