'use strict';
// Creates isolated test tenants through the app login under Bypass (as platform code would).
const { randomBytes } = require('node:crypto');
const { withSystemContext, withTransaction, getSequelize, QueryTypes } = require('@cbp/db');

const suffix = () => randomBytes(4).toString('hex');

async function createTenant(label) {
  const code = `t-${label}-${suffix()}`.toLowerCase();
  return withSystemContext('test:create-tenant', async () => {
    const [row] = await getSequelize().query(
      `INSERT INTO dbo.Tenant (Code, Name) OUTPUT INSERTED.Id AS id VALUES (:code, :name);`,
      { replacements: { code, name: `Test ${label}` }, type: QueryTypes.SELECT },
    );
    const id = row.id;
    await getSequelize().query(
      `INSERT INTO dbo.TenantSetting (TenantId, [Key], Value) VALUES (:id, 'HOLD_TTL_SECONDS', '600');
       INSERT INTO dbo.[User] (TenantId, Email, PasswordHash, Name) VALUES (:id, :email, 'x', 'Test user');`,
      { replacements: { id, email: `${code}@example.test` }, type: QueryTypes.RAW },
    );
    return { id, code };
  });
}

/**
 * Seats of an open show taken by a guest on the company's WEB channel, as rows only (no rules checked):
 * a real hold, and with `booked` its booking too, because ShowSeat points at both by foreign key.
 * @param {object} ctx tenant context
 * @param {{ showId: number, seatIds: (number|string)[], booked?: boolean, expiresInSeconds?: number }} spec
 * @returns {Promise<{ holdId: string, bookingId: string|null }>}
 */
async function takeSeats(ctx, { showId, seatIds, booked = false, expiresInSeconds = 480 }) {
  const run = (sql, replacements) =>
    getSequelize()
      .query(sql, { replacements, type: QueryTypes.SELECT })
      .then((rows) => rows[0]);
  return withTransaction(ctx, async () => {
    const at = { t: ctx.tenantId, showId, seatIds: seatIds.map(String), n: seatIds.length };
    const { id: holdId } = await run(
      `DECLARE @guest INT;
       INSERT INTO dbo.GuestSession (TenantId, IpHash, ExpiresAtUtc) VALUES (:t, 'test', DATEADD(DAY, 1, SYSUTCDATETIME()));
       SET @guest = SCOPE_IDENTITY();
       INSERT INTO dbo.SeatHold (TenantId, ShowId, SalesChannelId, Side, GuestSessionId, Status, ExpiresAtUtc, EndedAtUtc, SeatCount, TotalPaise)
       OUTPUT INSERTED.Id AS id
       SELECT :t, :showId, SalesChannelId, 'ONLINE', @guest, :status, DATEADD(SECOND, :ttl, SYSUTCDATETIME()),
              CASE WHEN :status = 'ACTIVE' THEN NULL ELSE SYSUTCDATETIME() END, :n, 10000 * :n
         FROM Master.SalesChannel WHERE TenantId = :t AND SalesChannelCode = 'WEB';`,
      { ...at, status: booked ? 'CONVERTED' : 'ACTIVE', ttl: expiresInSeconds },
    );
    await run(
      `INSERT INTO dbo.SeatHoldSeat (HoldId, SeatId, TenantId, SeatLabel, SeatCategoryId, PricePaise, CgstPaise, SgstPaise,
              ServiceChargePaise, TmcPaise, CessPaise, LbetPaise, NetPaise, RoundingPaise, TaxableBasePaise, RebatePaise,
              PayablePaise, GstStateCode, LanguageCode, RebateApplicable, TaxProvider, TaxedAtUtc)
       SELECT :holdId, Id, TenantId, Label, SeatCategoryId, 10000, 0, 0, 0, 0, 0, 0, 10000, 0, 10000, 0, 10000, '27', 'en', 0,
              'TEST', SYSUTCDATETIME()
         FROM dbo.Seat WHERE TenantId = :t AND Id IN (:seatIds);
       UPDATE ss SET Status = 'HELD', HoldId = h.Id, HoldExpiresAtUtc = h.ExpiresAtUtc
         FROM dbo.ShowSeat ss JOIN dbo.SeatHold h ON h.TenantId = ss.TenantId AND h.Id = :holdId
        WHERE ss.TenantId = :t AND ss.ShowId = :showId AND ss.SeatId IN (:seatIds);`,
      { ...at, holdId },
    );
    if (!booked) return { holdId, bookingId: null };
    const { id: bookingId } = await run(
      `INSERT INTO dbo.Booking (TenantId, BookingCode, ShowId, HoldId, SalesChannelId, Side, GuestSessionId, SeatCount, TotalPaise)
       OUTPUT INSERTED.Id AS id
       SELECT TenantId, :code, ShowId, Id, SalesChannelId, Side, GuestSessionId, SeatCount, TotalPaise
         FROM dbo.SeatHold WHERE TenantId = :t AND Id = :holdId;`,
      { ...at, holdId, code: randomBytes(5).toString('hex').toUpperCase() },
    );
    await run(
      `INSERT INTO dbo.BookingSeat (TenantId, BookingId, ShowId, SeatId, SeatLabel, SeatCategoryId, PricePaise, CgstPaise,
              SgstPaise, ServiceChargePaise, TmcPaise, CessPaise, LbetPaise, NetPaise, RoundingPaise, TaxableBasePaise, RebatePaise,
              PayablePaise, GstStateCode, LanguageCode, RebateApplicable, TaxProvider, TaxedAtUtc)
       SELECT TenantId, :bookingId, :showId, SeatId, SeatLabel, SeatCategoryId, PricePaise, CgstPaise,
              SgstPaise, ServiceChargePaise, TmcPaise, CessPaise, LbetPaise, NetPaise, RoundingPaise, TaxableBasePaise, RebatePaise,
              PayablePaise, GstStateCode, LanguageCode, RebateApplicable, TaxProvider, TaxedAtUtc
         FROM dbo.SeatHoldSeat WHERE TenantId = :t AND HoldId = :holdId;
       UPDATE dbo.ShowSeat SET Status = 'BOOKED', BookingId = :bookingId, HoldId = NULL, HoldExpiresAtUtc = NULL
        WHERE TenantId = :t AND ShowId = :showId AND HoldId = :holdId;`,
      { ...at, holdId, bookingId },
    );
    return { holdId, bookingId };
  });
}

module.exports = { createTenant, takeSeats, suffix };
