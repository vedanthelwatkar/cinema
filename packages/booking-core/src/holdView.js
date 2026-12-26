'use strict';
// A hold as its owner sees it: the answer of making one and of reading one.
const { withTransaction } = require('@cbp/db');
const { NotFoundError } = require('@cbp/common/errors');
const { HOLD_STATUS } = require('@cbp/common/constants');
const { rows } = require('./query');
const { ownerOf, mayUseCinema } = require('./seller');

// Own holds only: row-level security separates companies, not two buyers of one company.
const FIND_HOLD_SQL = `SELECT h.Id, h.PublicId, h.ShowId, sh.CinemaId, h.Status, h.ExpiresAtUtc, h.TotalPaise, h.DiscountPaise, vc.Code AS VoucherCode,
       CASE WHEN h.Status = 'ACTIVE' AND h.ExpiresAtUtc < SYSUTCDATETIME() THEN 1 ELSE 0 END AS RanOut
  FROM dbo.SeatHold h
  JOIN dbo.Show sh ON sh.TenantId = h.TenantId AND sh.Id = h.ShowId
  LEFT JOIN dbo.VoucherCode vc ON vc.TenantId = h.TenantId AND vc.VoucherId = h.VoucherId AND vc.Id = h.VoucherCodeId
 WHERE h.TenantId = $tenantId AND h.PublicId = TRY_CAST($holdPublicId AS UNIQUEIDENTIFIER)
   AND (h.PartnerId = $partnerId OR h.GuestSessionId = $guestSessionId);`;

const HOLD_SEATS_SQL = `SELECT x.*, c.Name AS Category
  FROM dbo.SeatHoldSeat x
  JOIN dbo.SeatCategory c ON c.TenantId = x.TenantId AND c.Id = x.SeatCategoryId
 WHERE x.TenantId = $tenantId AND x.HoldId = $holdId
 ORDER BY x.SeatId;`;

const paise = Number;

/** Money leaves SQL Server as text when it is a BIGINT, so every amount goes through Number. */
const seatView = (s) => ({
  seatId: Number(s.SeatId),
  label: s.SeatLabel,
  seatCategoryId: s.SeatCategoryId,
  category: s.Category,
  pricePaise: paise(s.PricePaise),
  rebatePaise: paise(s.RebatePaise),
  payablePaise: paise(s.PayablePaise),
  breakup: {
    netPaise: paise(s.NetPaise),
    cgstPaise: paise(s.CgstPaise),
    sgstPaise: paise(s.SgstPaise),
    serviceChargePaise: paise(s.ServiceChargePaise),
    tmcPaise: paise(s.TmcPaise),
    cessPaise: paise(s.CessPaise),
    lbetPaise: paise(s.LbetPaise),
  },
});

/** What the seats cost, what a voucher takes off, and what is left to pay. A new hold has no voucher yet. */
const amountsView = ({ TotalPaise, DiscountPaise = 0, VoucherCode = null }) => ({
  totalPaise: paise(TotalPaise),
  discountPaise: paise(DiscountPaise),
  toPayPaise: paise(TotalPaise) - paise(DiscountPaise),
  voucherCode: VoucherCode,
});

const holdView = (hold, seats) => ({
  id: hold.PublicId,
  showId: hold.ShowId,
  // Run out but not swept yet is expired to its owner: anyone may take the seats already.
  status: hold.RanOut ? HOLD_STATUS.EXPIRED : hold.Status,
  expiresAtUtc: new Date(hold.ExpiresAtUtc).toISOString(),
  ...amountsView(hold),
  seats: seats.map(seatView),
});

/** The seller's own hold; anybody else's is 404. */
async function findHold(ctx, seller, holdPublicId) {
  const [hold] = await rows(FIND_HOLD_SQL, { tenantId: ctx.tenantId, holdPublicId, ...ownerOf(seller) });
  if (!hold || !mayUseCinema(ctx, seller, hold.CinemaId)) throw new NotFoundError('Hold not found.');
  return hold;
}

const getHold = (ctx, seller, holdPublicId) =>
  withTransaction(ctx, async () => {
    const hold = await findHold(ctx, seller, holdPublicId);
    return holdView(hold, await rows(HOLD_SEATS_SQL, { tenantId: ctx.tenantId, holdId: hold.Id }));
  });

module.exports = { holdView, amountsView, seatView, findHold, getHold };
