'use strict';
// Vouchers for staff (docs/backoffice.md → Vouchers, D142): the rules, their codes and where they were used. Only head
// office changes them. What a voucher takes off, and whether it may still be used, is decided by booking-core.
const { randomInt } = require('node:crypto');
const {
  withTransaction,
  withTenant,
  getModels,
  getSequelize,
  QueryTypes,
  Op,
  UniqueConstraintError,
} = require('@cbp/db');
const {
  invalid,
  staleWrite,
  NotFoundError,
  ConflictError,
  ServiceBusyError,
  CODES,
} = require('@cbp/common/errors');
const { VOUCHER_CODE_TYPES, VOUCHER_DISCOUNT_TYPES } = require('@cbp/common/constants');
const { audit } = require('@cbp/common/audit');
const { toFindOptions, pageResult, escapeLike } = require('@cbp/common/pagination');
const { isoOrNull } = require('@cbp/common/time');
const { assertTenantWide } = require('./tenantWide');
const { addedInactive } = require('./addedRefs');
const { VOUCHER_SORT, MAX_CODES } = require('../validators/vouchers.validators');

const ENTITY = 'voucher';
// No I, L, O or U: a code is read out and typed in. Ten of them can't be found by trying.
const LETTERS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const RANDOM_LENGTH = 10;
// The first random character: a spreadsheet would turn digits, or digits around an E, into a number.
const FIRST_LETTERS = 'ABCDFGHJKMNPQRSTVWXYZ';
const SCOPES = Object.freeze([
  { key: 'cinemaIds', column: 'CinemaId', model: 'Cinema' },
  { key: 'movieIds', column: 'MovieId', model: 'Movie' },
  { key: 'seatCategoryIds', column: 'SeatCategoryId', model: 'SeatCategory' },
]);
const ATTRIBUTES = [
  'Id',
  'Name',
  'CodeType',
  'DiscountType',
  'ValuePaise',
  'PercentBps',
  'MaxDiscountPaise',
  'MinOrderPaise',
  'ValidFromUtc',
  'ValidToUtc',
  'UsesPerCode',
  'PerCustomerLimit',
  'IsActive',
  'CreatedAtUtc',
  'UpdatedAtUtc',
  'RowVersion',
];

// For the vouchers of one page. A shared code is shown; generated ones are only in the download.
const COUNTS_SQL = `SELECT x.Id, (SELECT COUNT(*) FROM dbo.VoucherCode c WHERE c.TenantId = $tenantId AND c.VoucherId = x.Id) AS CodeCount,
       (SELECT COUNT(*) FROM dbo.SeatHold h WHERE h.TenantId = $tenantId AND h.VoucherId = x.Id AND h.Status = 'CONVERTED') AS UsedCount,
       CASE WHEN v.CodeType = 'SHARED' THEN (SELECT MIN(c.Code) FROM dbo.VoucherCode c WHERE c.TenantId = $tenantId AND c.VoucherId = x.Id) END AS Code
  FROM OPENJSON($ids) WITH (Id INT '$') x
  JOIN dbo.Voucher v ON v.TenantId = $tenantId AND v.Id = x.Id;`;

const INSERT_CODES_SQL = `INSERT INTO dbo.VoucherCode (TenantId, VoucherId, Code, CreatedBy)
SELECT $tenantId, $voucherId, x.Code, $userId FROM OPENJSON($codes) WITH (Code VARCHAR(30) '$') x;
SELECT @@ROWCOUNT AS n;`;

const CODES_SQL = `SELECT c.Code, CASE WHEN EXISTS (SELECT 1 FROM dbo.SeatHold h
         WHERE h.TenantId = c.TenantId AND h.VoucherCodeId = c.Id AND h.Status = 'CONVERTED') THEN 1 ELSE 0 END AS IsUsed
  FROM dbo.VoucherCode c
 WHERE c.TenantId = $tenantId AND c.VoucherId = $voucherId
 ORDER BY c.Id;`;

// Bookings of the caller's cinemas only. A cancelled one is there too: its voucher stays used.
const USAGE_SQL = `WITH m AS (
  SELECT b.Id, b.DiscountPaise
    FROM dbo.SeatHold h
    JOIN dbo.Booking b ON b.TenantId = h.TenantId AND b.HoldId = h.Id
    JOIN dbo.Show sh ON sh.TenantId = b.TenantId AND sh.Id = b.ShowId
   WHERE h.TenantId = $tenantId AND h.VoucherId = $voucherId AND h.Status = 'CONVERTED'
     AND ($cinemaIds IS NULL OR EXISTS (SELECT 1 FROM OPENJSON($cinemaIds) WITH (Id INT '$') x WHERE x.Id = sh.CinemaId)))
SELECT t.Total, t.TotalDiscount, b.PublicId, b.BookingCode, b.Status, b.TotalPaise, b.DiscountPaise, b.ConfirmedAtUtc, c.Code,
       ISNULL(ci.DisplayName, ci.Name) AS Cinema, tz.TimeZoneCode AS TimeZone
  FROM (SELECT COUNT(*) AS Total, ISNULL(SUM(DiscountPaise), 0) AS TotalDiscount FROM m) t
  LEFT JOIN (SELECT Id FROM m ORDER BY Id DESC OFFSET $skip ROWS FETCH NEXT $take ROWS ONLY) p ON 1 = 1
  LEFT JOIN dbo.Booking b ON b.TenantId = $tenantId AND b.Id = p.Id
  LEFT JOIN dbo.SeatHold h ON h.TenantId = b.TenantId AND h.Id = b.HoldId
  LEFT JOIN dbo.VoucherCode c ON c.TenantId = h.TenantId AND c.VoucherId = h.VoucherId AND c.Id = h.VoucherCodeId
  LEFT JOIN dbo.Show sh ON sh.TenantId = b.TenantId AND sh.Id = b.ShowId
  LEFT JOIN dbo.Cinema ci ON ci.TenantId = sh.TenantId AND ci.Id = sh.CinemaId
  LEFT JOIN Master.TimeZone tz ON tz.TimeZoneId = ci.TimeZoneId
 ORDER BY p.Id DESC;`;

const read = (sql, bind) => getSequelize().query(sql, { bind, type: QueryTypes.SELECT });
const paise = (v) => (v === null || v === undefined ? null : Number(v));

const toDto = (row, counts = {}) => ({
  id: row.Id,
  name: row.Name,
  codeType: row.CodeType,
  code: counts.Code ?? null,
  codeCount: Number(counts.CodeCount ?? 0),
  usedCount: Number(counts.UsedCount ?? 0),
  discountType: row.DiscountType,
  valuePaise: paise(row.ValuePaise),
  percentBps: row.PercentBps ?? null,
  maxDiscountPaise: paise(row.MaxDiscountPaise),
  minOrderPaise: paise(row.MinOrderPaise),
  validFromUtc: isoOrNull(row.ValidFromUtc),
  validToUtc: isoOrNull(row.ValidToUtc),
  usesPerCode: row.UsesPerCode ?? null,
  perCustomerLimit: row.PerCustomerLimit ?? null,
  isActive: Boolean(row.IsActive),
  createdAtUtc: isoOrNull(row.CreatedAtUtc),
  updatedAtUtc: isoOrNull(row.UpdatedAtUtc),
  rowVersion: Buffer.from(row.RowVersion).toString('base64'),
});

/** The columns of a voucher's rules. */
const valuesOf = (input, codeType) => ({
  Name: input.name,
  DiscountType: input.discountType,
  ValuePaise: input.valuePaise,
  PercentBps: input.percentBps,
  MaxDiscountPaise: input.maxDiscountPaise,
  MinOrderPaise: input.minOrderPaise,
  ValidFromUtc: input.validFromUtc,
  ValidToUtc: input.validToUtc,
  UsesPerCode: codeType === VOUCHER_CODE_TYPES.GENERATED ? 1 : input.usesPerCode,
  PerCustomerLimit: input.perCustomerLimit,
});

const problem = (field, message, type = 'any.invalid') => ({ path: `body.${field}`, message, type });
const required = (field) => problem(field, 'is required', 'any.required');
const unknown = (field, why) => problem(field, why, 'any.unknown');

/** What a single field can't tell: 400 with every problem at once. */
function assertRules(input, codeType) {
  const percent = input.discountType === VOUCHER_DISCOUNT_TYPES.PERCENT;
  const found = [
    percent && input.percentBps === null && required('percentBps'),
    percent && input.valuePaise !== null && unknown('valuePaise', 'is only for a fixed amount'),
    !percent && input.valuePaise === null && required('valuePaise'),
    !percent && input.percentBps !== null && unknown('percentBps', 'is only for a percentage'),
    !percent && input.maxDiscountPaise !== null && unknown('maxDiscountPaise', 'is only for a percentage'),
    new Date(input.validToUtc) <= new Date(input.validFromUtc) &&
      problem('validToUtc', 'must be after the start'),
    codeType === VOUCHER_CODE_TYPES.GENERATED &&
      (input.usesPerCode ?? 1) !== 1 &&
      unknown('usesPerCode', 'is always 1 for generated codes'),
    // Free tickets for whoever hears of the code: head office says how many.
    codeType === VOUCHER_CODE_TYPES.SHARED &&
      input.percentBps === 10000 &&
      input.usesPerCode === null &&
      problem('usesPerCode', 'is required for a code that takes off the whole price', 'any.required'),
  ].filter(Boolean);
  if (found.length) throw invalid(found);
}

/** Which codes a new voucher gets: the one that was typed, or as many as asked for. */
function assertCodes({ codeType, code, codeCount, codePrefix }) {
  const shared = codeType === VOUCHER_CODE_TYPES.SHARED;
  const found = [
    shared && code === null && required('code'),
    shared && codeCount !== null && unknown('codeCount', 'is only for generated codes'),
    shared && codePrefix !== null && unknown('codePrefix', 'is only for generated codes'),
    !shared && code !== null && unknown('code', 'is only for a shared code'),
    !shared && codeCount === null && required('codeCount'),
  ].filter(Boolean);
  if (found.length) throw invalid(found);
}

function newCodes(howMany, prefix) {
  const codes = new Set();
  while (codes.size < howMany)
    codes.add(
      (prefix ?? '') +
        FIRST_LETTERS[randomInt(FIRST_LETTERS.length)] +
        Array.from({ length: RANDOM_LENGTH - 1 }, () => LETTERS[randomInt(LETTERS.length)]).join(''),
    );
  return [...codes];
}

/** What a unique index refused, in words. */
function duplicate(err) {
  if (!(err instanceof UniqueConstraintError)) return err;
  const which = `${err.message} ${err.parent?.message ?? ''}`;
  if (which.includes('UQ_Voucher_TenantId_Name'))
    return new ConflictError(CODES.DUPLICATE, 'There is a voucher with this name already.', {
      field: 'name',
    });
  if (which.includes('UQ_VoucherCode_TenantId_Code'))
    return err.wasGenerated
      ? new ServiceBusyError('The codes could not be made. Please try again.')
      : new ConflictError(CODES.DUPLICATE, 'This code is used by another voucher.', { field: 'code' });
  return err;
}

function createVouchers() {
  const model = () => getModels().Voucher;

  async function find(ctx, id) {
    const row = await model().findOne({ where: withTenant(ctx, { Id: id }), attributes: ATTRIBUTES });
    if (!row) throw new NotFoundError('Voucher not found.');
    return row;
  }

  async function countsOf(ctx, ids) {
    if (!ids.length) return new Map();
    const found = await read(COUNTS_SQL, { tenantId: ctx.tenantId, ids: JSON.stringify(ids) });
    return new Map(found.map((r) => [r.Id, r]));
  }

  async function scopesOf(ctx, id) {
    const rows = await getModels().VoucherScope.findAll({
      where: withTenant(ctx, { VoucherId: id }),
      attributes: ['CinemaId', 'MovieId', 'SeatCategoryId'],
      order: [['Id', 'ASC']],
    });
    const valuesIn = ({ key, column }) => [key, rows.map((r) => r[column]).filter((v) => v !== null)];
    return Object.fromEntries(SCOPES.map(valuesIn));
  }

  async function detail(ctx, id) {
    const row = await find(ctx, id);
    return { ...toDto(row, (await countsOf(ctx, [id])).get(id)), ...(await scopesOf(ctx, id)) };
  }

  /** Everything the voucher is limited to; what this save adds has to be active. */
  async function saveScopes(ctx, id, input, before) {
    const wrong = [];
    for (const { key, model: name } of SCOPES)
      wrong.push(
        ...(await addedInactive(
          ctx,
          name,
          input[key].map((value) => ({ value })),
          'value',
          before?.[key] ?? [],
          (i) => `body.${key}.${i}`,
          { tenant: true },
        )),
      );
    if (wrong.length) throw invalid(wrong);
    const { VoucherScope } = getModels();
    if (before) await VoucherScope.destroy({ where: withTenant(ctx, { VoucherId: id }) });
    const rows = SCOPES.flatMap(({ key, column }) =>
      input[key].map((value) => ({ TenantId: ctx.tenantId, VoucherId: id, [column]: value })),
    );
    if (rows.length) await VoucherScope.bulkCreate(rows);
  }

  async function insertCodes(ctx, voucherId, codes, wasGenerated) {
    try {
      const [{ n }] = await read(INSERT_CODES_SQL, {
        tenantId: ctx.tenantId,
        voucherId,
        userId: ctx.userId,
        codes: JSON.stringify(codes),
      });
      if (Number(n) !== codes.length) throw new Error('not every voucher code was stored');
    } catch (err) {
      if (err instanceof UniqueConstraintError) err.wasGenerated = wasGenerated;
      throw err;
    }
  }

  const inTransaction = (ctx, fn) => {
    assertTenantWide(ctx, 'Vouchers belong to the whole company');
    return withTransaction(ctx, fn).catch((err) => {
      throw duplicate(err);
    });
  };

  /** Every change: compare-and-set on the RowVersion, audited in the same transaction. */
  const change = (ctx, id, rowVersion, action, work) =>
    inTransaction(ctx, async () => {
      const before = await detail(ctx, id);
      const values = { ...work.values(before), UpdatedBy: ctx.userId };
      const [n] = await model().update(values, {
        where: withTenant(ctx, { Id: id, RowVersion: Buffer.from(rowVersion, 'base64') }),
        fields: [...Object.keys(values), 'UpdatedAtUtc'],
      });
      if (n !== 1) throw staleWrite();
      await work.more?.(before);
      const after = await detail(ctx, id);
      await audit(ctx, { action, entity: ENTITY, entityId: id, before, after });
      return after;
    });

  return {
    listVouchers: (ctx, query) =>
      withTransaction(ctx, async () => {
        const where = {};
        if (query.isActive !== undefined) where.IsActive = query.isActive;
        if (query.q) {
          // Part of the name, or a whole code: what a customer at the counter shows.
          const code = await getModels().VoucherCode.findOne({
            where: withTenant(ctx, { Code: query.q.toUpperCase() }),
            attributes: ['VoucherId'],
          });
          where[Op.or] = [
            { Name: { [Op.like]: `%${escapeLike(query.q)}%` } },
            ...(code ? [{ Id: code.VoucherId }] : []),
          ];
        }
        const { rows, count } = await model().findAndCountAll({
          where: withTenant(ctx, where),
          attributes: ATTRIBUTES,
          ...toFindOptions(query, VOUCHER_SORT),
        });
        const counts = await countsOf(
          ctx,
          rows.map((r) => r.Id),
        );
        return pageResult(
          rows.map((r) => toDto(r, counts.get(r.Id))),
          count,
          query,
        );
      }),

    getVoucher: (ctx, id) => withTransaction(ctx, () => detail(ctx, id)),

    async createVoucher(ctx, input) {
      const { codeType } = input;
      return inTransaction(ctx, async () => {
        assertRules(input, codeType);
        assertCodes(input);
        const { Id: id } = await model().create({
          TenantId: ctx.tenantId,
          CodeType: codeType,
          ...valuesOf(input, codeType),
          IsActive: true,
          CreatedBy: ctx.userId,
          UpdatedBy: ctx.userId,
        });
        await saveScopes(ctx, id, input);
        const generated = codeType === VOUCHER_CODE_TYPES.GENERATED;
        await insertCodes(
          ctx,
          id,
          generated ? newCodes(input.codeCount, input.codePrefix) : [input.code],
          generated,
        );
        const after = await detail(ctx, id);
        await audit(ctx, { action: 'VOUCHER_CREATED', entity: ENTITY, entityId: id, after });
        return after;
      });
    },

    /** Holds that have the voucher already keep their discount; the new rules count from the next use on. */
    updateVoucher: (ctx, id, { rowVersion, ...input }) =>
      change(ctx, id, rowVersion, 'VOUCHER_CHANGED', {
        values: (before) => {
          assertRules(input, before.codeType);
          return valuesOf(input, before.codeType);
        },
        more: (before) => saveScopes(ctx, id, input, before),
      }),

    /** The rowVersion makes a double click harmless: the second one is stale. */
    addCodes: (ctx, id, { rowVersion, codeCount, codePrefix }) =>
      change(ctx, id, rowVersion, 'VOUCHER_CODES_ADDED', {
        values: (before) => {
          if (before.codeType !== VOUCHER_CODE_TYPES.GENERATED)
            throw new ConflictError(CODES.CONFLICT, 'This voucher has one code for everybody.', {
              reason: 'SHARED_CODE',
            });
          return {};
        },
        more: (before) => {
          if (before.codeCount + codeCount > MAX_CODES)
            throw invalid([problem('codeCount', `a voucher has at most ${MAX_CODES} codes`, 'number.max')]);
          return insertCodes(ctx, id, newCodes(codeCount, codePrefix), true);
        },
      }),

    /** Every code of the voucher as a CSV file. Whoever has a code can use it, so the download is audited. */
    codesFile: (ctx, id) =>
      inTransaction(ctx, async () => {
        await find(ctx, id);
        const codes = await read(CODES_SQL, { tenantId: ctx.tenantId, voucherId: id });
        await audit(ctx, {
          action: 'VOUCHER_CODES_DOWNLOADED',
          entity: ENTITY,
          entityId: id,
          after: { codeCount: codes.length },
        });
        // Codes have nothing in them that needs quotes or that a spreadsheet would take for a formula (codeText).
        return ['Code,Used', ...codes.map((c) => `${c.Code},${c.IsUsed ? 'yes' : 'no'}`), ''].join('\r\n');
      }),

    listUsage: (ctx, id, query) =>
      withTransaction(ctx, async () => {
        await find(ctx, id);
        const found = await read(USAGE_SQL, {
          tenantId: ctx.tenantId,
          voucherId: id,
          cinemaIds: ctx.cinemaIds === null ? null : JSON.stringify(ctx.cinemaIds ?? []),
          skip: (query.page - 1) * query.pageSize,
          take: query.pageSize,
        });
        const items = found
          .filter((r) => r.PublicId)
          .map((r) => ({
            bookingId: r.PublicId,
            bookingCode: r.BookingCode,
            status: r.Status,
            code: r.Code,
            cinema: r.Cinema,
            totalPaise: paise(r.TotalPaise),
            discountPaise: paise(r.DiscountPaise),
            confirmedAtUtc: isoOrNull(r.ConfirmedAtUtc),
            timeZone: r.TimeZone,
          }));
        return {
          ...pageResult(items, Number(found[0].Total), query),
          totalDiscountPaise: paise(found[0].TotalDiscount),
        };
      }),

    activateVoucher: (ctx, id, { rowVersion }) =>
      change(ctx, id, rowVersion, 'VOUCHER_ACTIVATED', { values: () => ({ IsActive: true }) }),
    deactivateVoucher: (ctx, id, { rowVersion }) =>
      change(ctx, id, rowVersion, 'VOUCHER_DEACTIVATED', { values: () => ({ IsActive: false }) }),
  };
}

module.exports = { createVouchers };
