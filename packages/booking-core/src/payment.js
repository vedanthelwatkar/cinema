'use strict';
// Starting to pay for a hold, and how a payment stands (docs/payments.md → Starting a payment). The gateway is asked
// only between transactions: no lock is held while we wait for it, and a stop at any point loses nothing, because the
// payment is stored before its order is made and the job looks at every payment that isn't settled.
const { withTransaction, withDetachedTransaction, withDeadlockRetry } = require('@cbp/db');
const {
  ConflictError,
  NotFoundError,
  ServiceBusyError,
  UnprocessableError,
  CODES,
} = require('@cbp/common/errors');
const { logger } = require('@cbp/common/logger');
const { HOLD_STATUS, SHOW_STATUS, PAYMENT_STATUS, PAYMENT_OUTCOMES } = require('@cbp/common/constants');
const { rows, count } = require('./query');
const { ownerOf, mayUseCinema } = require('./seller');
const { lockBuyer } = require('./hoarding');
const { lockShow } = require('./showRules');
const holds = require('./holdView');
const { settle } = require('./settle');
const { confirm, isCodeTaken } = require('./confirm');
const { assertCustomerMayUse } = require('./voucher');
const { GatewayError } = require('./payments/gatewayError');

// Holds of one session for one show that may start a payment within an hour, those that became a booking aside.
const MAX_STARTS = 2;
// The gateway counts an order's shortest time from when it gets our call.
const CALL_SECONDS = 30;
// Questions of waiting customers about one account in a minute, over all its payments: the gateway allows 400, and new
// orders and the jobs need theirs. A payment that was never asked about still gets its checkout above the first number.
const QUESTIONS_PER_MINUTE = 200;
const FIRST_QUESTIONS_PER_MINUTE = 300;
// Of those, what the customers of one address may use, so that one visitor with many sessions can't take them all. Half
// and not less: a phone network puts many customers behind one address.
const QUESTIONS_PER_ADDRESS = 100;

const PAYMENT_STATES = Object.freeze({
  WAITING: 'WAITING',
  PROCESSING: 'PROCESSING',
  BOOKED: 'BOOKED',
  REFUND_DUE: 'REFUND_DUE',
  ENDED: 'ENDED',
});

// Locked, so that two starts of one hold come one after the other. IsWhole: all its seats still carry its id.
const LOCK_HOLD_SQL = `SELECT h.Status, h.SeatCount, h.TotalPaise, h.DiscountPaise, h.VoucherId, h.CustomerMobile,
       CASE WHEN h.Status = 'ACTIVE' AND h.ExpiresAtUtc > SYSUTCDATETIME() THEN 1 ELSE 0 END AS IsRunning,
       CASE WHEN h.SeatCount = (SELECT COUNT(*) FROM dbo.SeatHoldSeat x
              JOIN dbo.ShowSeat ss ON ss.ShowId = h.ShowId AND ss.SeatId = x.SeatId AND ss.TenantId = x.TenantId AND ss.HoldId = h.Id AND ss.Status = 'HELD'
             WHERE x.TenantId = h.TenantId AND x.HoldId = h.Id) THEN 1 ELSE 0 END AS IsWhole
  FROM dbo.SeatHold h WITH (UPDLOCK, ROWLOCK)
 WHERE h.TenantId = $tenantId AND h.Id = $holdId;`;
// A statement of its own: the one that waited for the lock still sees the other tables as they were before.
const BOOKING_SQL = 'SELECT PublicId FROM dbo.Booking WHERE TenantId = $tenantId AND HoldId = $holdId;';

// Money that is noted but not settled yet counts as live, whatever the order's state.
const LIVE_PAYMENT_SQL = `SELECT TOP 1 p.Id, p.PublicId, p.Status, p.Currency, p.AmountPaise, p.OrderExpiresAtUtc, p.CaptureSeenAtUtc, p.Provider,
       CASE WHEN p.OrderExpiresAtUtc <= SYSUTCDATETIME() THEN 1 ELSE 0 END AS IsOver,
       a.TenantId AS AccountTenantId, a.PublicId AS AccountPublicId, a.IsActive, a.Environment, a.MerchantId, a.SecretEncrypted, a.SecretOldEncrypted
  FROM dbo.Payment p
  JOIN dbo.PaymentGatewayConfig a ON a.TenantId = p.TenantId AND a.Id = p.PaymentGatewayConfigId
 WHERE p.TenantId = $tenantId AND p.HoldId = $holdId AND p.DuplicateOfId IS NULL
   AND (p.Status IN ('CREATED', 'PENDING') OR (p.CaptureSeenAtUtc IS NOT NULL AND p.Status <> 'CAPTURED'));`;

// The company's own account. The one for all is only for a company that never had one of its own: its money must not
// go to another merchant while its account is being replaced (D135).
const ACCOUNT_SQL = `SELECT a.Id, a.Provider, a.TenantId AS AccountTenantId, a.PublicId AS AccountPublicId, a.Environment, a.MerchantId, a.SecretEncrypted, a.SecretOldEncrypted
  FROM dbo.Cinema ci
  JOIN dbo.PaymentGatewayConfig a ON a.TenantId = ci.TenantId AND a.Environment = $environment AND a.IsActive = 1
   AND (a.CompanyId = ci.CompanyId OR (a.CompanyId IS NULL AND NOT EXISTS (SELECT 1 FROM dbo.PaymentGatewayConfig own
         WHERE own.TenantId = ci.TenantId AND own.CompanyId = ci.CompanyId AND own.Environment = $environment)))
 WHERE ci.TenantId = $tenantId AND ci.Id = $cinemaId;`;

// One whose order was never made doesn't count: that is the gateway's fault, not the guest's.
const STARTS_SQL = `SELECT COUNT(*) AS n FROM dbo.SeatHold h
 WHERE h.TenantId = $tenantId AND h.GuestSessionId = $guestSessionId AND h.ShowId = $showId AND h.Id <> $holdId
   AND h.Status <> 'CONVERTED' AND h.PaymentStartedAtUtc > DATEADD(HOUR, -1, SYSUTCDATETIME())
   AND EXISTS (SELECT 1 FROM dbo.Payment p WHERE p.TenantId = h.TenantId AND p.HoldId = h.Id AND p.GatewayOrderId IS NOT NULL);`;

// Somebody who corrects the mobile number and pays again: the ticket takes these (confirm).
const NEW_DETAILS_SQL = `UPDATE dbo.SeatHold SET CustomerName = $name, CustomerMobile = $mobile, CustomerEmail = $email
 WHERE TenantId = $tenantId AND Id = $holdId;
SELECT @@ROWCOUNT AS n;`;

// Longer once only, however often a payment is started (D115).
const EXTEND_HOLD_SQL = `UPDATE dbo.SeatHold
   SET ExpiresAtUtc = CASE WHEN PaymentStartedAtUtc IS NULL AND ExpiresAtUtc < DATEADD(SECOND, $windowSeconds, SYSUTCDATETIME())
         THEN DATEADD(SECOND, $windowSeconds, SYSUTCDATETIME()) ELSE ExpiresAtUtc END,
       PaymentStartedAtUtc = ISNULL(PaymentStartedAtUtc, SYSUTCDATETIME()), CustomerName = $name, CustomerMobile = $mobile, CustomerEmail = $email
 WHERE TenantId = $tenantId AND Id = $holdId AND Status = 'ACTIVE' AND ExpiresAtUtc > SYSUTCDATETIME();
SELECT @@ROWCOUNT AS n;`;
const EXTEND_SEATS_SQL = `UPDATE ss SET HoldExpiresAtUtc = h.ExpiresAtUtc, UpdatedAtUtc = SYSUTCDATETIME()
  FROM dbo.SeatHold h
  JOIN dbo.SeatHoldSeat x ON x.TenantId = h.TenantId AND x.HoldId = h.Id
  JOIN dbo.ShowSeat ss WITH (ROWLOCK, FORCESEEK (PK_ShowSeat (ShowId, SeatId))) ON ss.ShowId = $showId AND ss.SeatId = x.SeatId
 WHERE h.TenantId = $tenantId AND h.Id = $holdId
   AND ss.TenantId = $tenantId AND ss.HoldId = $holdId AND ss.Status = 'HELD'
OPTION (LOOP JOIN, MAXDOP 1);
SELECT @@ROWCOUNT AS n;`;

// The order ends before the hold does, and before the show does: money that comes at the last moment still gets its
// ticket. No row when that leaves less than the gateway's shortest order. With a next check from the start.
const INSERT_PAYMENT_SQL = `INSERT INTO dbo.Payment (TenantId, HoldId, Provider, PaymentGatewayConfigId, Currency, AmountPaise, DiscountPaise, OrderRequestedAtUtc, OrderExpiresAtUtc, NextCheckAtUtc)
OUTPUT INSERTED.Id, INSERTED.PublicId, INSERTED.Currency, INSERTED.AmountPaise, INSERTED.OrderExpiresAtUtc
SELECT h.TenantId, h.Id, $provider, $accountId, 'INR', h.TotalPaise - h.DiscountPaise, h.DiscountPaise, SYSUTCDATETIME(), x.EndsAtUtc, DATEADD(MINUTE, 3, SYSUTCDATETIME())
  FROM dbo.SeatHold h
  JOIN dbo.Show sh ON sh.TenantId = h.TenantId AND sh.Id = h.ShowId
 CROSS APPLY (SELECT DATEADD(SECOND, 0 - $settleSeconds, CASE WHEN sh.EndsAtUtc < h.ExpiresAtUtc THEN sh.EndsAtUtc ELSE h.ExpiresAtUtc END) AS EndsAtUtc) x
 WHERE h.TenantId = $tenantId AND h.Id = $holdId AND x.EndsAtUtc >= DATEADD(SECOND, $minSeconds, SYSUTCDATETIME())
OPTION (LOOP JOIN, MAXDOP 1);`;

// One request at a time makes the order.
const REQUEST_ORDER_SQL = `UPDATE dbo.Payment SET OrderRequestedAtUtc = SYSUTCDATETIME(), UpdatedAtUtc = SYSUTCDATETIME()
 WHERE TenantId = $tenantId AND Id = $paymentId AND Status = 'CREATED'
   AND (OrderRequestedAtUtc IS NULL OR OrderRequestedAtUtc < DATEADD(SECOND, 0 - $busySeconds, SYSUTCDATETIME()));
SELECT @@ROWCOUNT AS n;`;

const FIND_PAYMENT_SQL = `SELECT p.Id, p.PublicId, p.Status, p.Outcome, p.OutcomeReason, p.AmountPaise, p.CaptureSeenAtUtc, p.LastCheckedAtUtc, p.OrderExpiresAtUtc, p.Provider,
       sh.CinemaId, b.PublicId AS BookingPublicId,
       CASE WHEN h.Status = 'ACTIVE' AND h.ExpiresAtUtc > SYSUTCDATETIME() AND p.OrderExpiresAtUtc > SYSUTCDATETIME() THEN 1 ELSE 0 END AS IsPayable,
       a.TenantId AS AccountTenantId, a.PublicId AS AccountPublicId, a.Environment, a.MerchantId, a.SecretEncrypted, a.SecretOldEncrypted
  FROM dbo.Payment p
  JOIN dbo.SeatHold h ON h.TenantId = p.TenantId AND h.Id = p.HoldId
  JOIN dbo.Show sh ON sh.TenantId = h.TenantId AND sh.Id = h.ShowId
  JOIN dbo.PaymentGatewayConfig a ON a.TenantId = p.TenantId AND a.Id = p.PaymentGatewayConfigId
  LEFT JOIN dbo.Booking b ON b.TenantId = p.TenantId AND b.Id = p.BookingId
 WHERE p.TenantId = $tenantId AND p.PublicId = TRY_CAST($paymentPublicId AS UNIQUEIDENTIFIER) AND p.DuplicateOfId IS NULL
   AND (h.PartnerId = $partnerId OR h.GuestSessionId = $guestSessionId);`;

// Counted in the database, so it holds over several processes too.
const MAY_ASK_SQL = `UPDATE dbo.Payment SET LastCheckedAtUtc = SYSUTCDATETIME()
 WHERE TenantId = $tenantId AND Id = $paymentId AND (LastCheckedAtUtc IS NULL OR LastCheckedAtUtc < DATEADD(SECOND, -3, SYSUTCDATETIME()));
SELECT @@ROWCOUNT AS n;`;

const holdEnded = () => new ConflictError(CODES.HOLD_EXPIRED, 'These seats are no longer held for you.');
const showClosed = () => new ConflictError(CODES.SHOW_NOT_OPEN, 'This show can no longer be booked.');
/** 503 and not 409: a 4xx would be stored for the Idempotency-Key and answer every retry for a day. */
const notNow = (message, reason, seconds) => new ServiceBusyError(message, { reason }, seconds);

/** Counts the questions about each account in the last minute, in this process, and who asked them. */
function createBudget() {
  const asked = new Map();
  const recentOf = (account) => {
    const recent = (asked.get(account) ?? []).filter(({ at }) => at > Date.now() - 60e3);
    asked.set(account, recent);
    return recent;
  };
  return {
    has: (account, perMinute) => recentOf(account).length < perMinute,
    hasFor: (account, address, perMinute) =>
      recentOf(account).filter((q) => q.address === address).length < perMinute,
    use: (account, address = null) => asked.get(account).push({ at: Date.now(), address }),
  };
}

/** What the adapters take as `tenantConfig`. @param {object} secrets createGatewaySecrets(env) */
const configOf = (secrets, row) => ({
  environment: row.Environment,
  credentials: secrets.credentials({
    TenantId: row.AccountTenantId,
    PublicId: row.AccountPublicId,
    MerchantId: row.MerchantId,
    SecretEncrypted: row.SecretEncrypted,
    SecretOldEncrypted: row.SecretOldEncrypted,
  }),
});

function stateOf(p) {
  if (p.Status === PAYMENT_STATUS.CAPTURED)
    return p.Outcome === PAYMENT_OUTCOMES.BOOKED ? PAYMENT_STATES.BOOKED : PAYMENT_STATES.REFUND_DUE;
  if (p.CaptureSeenAtUtc) return PAYMENT_STATES.PROCESSING;
  return p.Status === PAYMENT_STATUS.CREATED || p.Status === PAYMENT_STATUS.PENDING
    ? PAYMENT_STATES.WAITING
    : PAYMENT_STATES.ENDED;
}

/** @param {{ gateways: { of: Function }, secrets: object, env: object }} deps env: validated config with parts.gateway and parts.payments */
function createPayments({ gateways, secrets, env }) {
  const busySeconds = busySecondsOf(env);
  const budget = createBudget();
  const noAccount = () =>
    notNow('Paying is not possible right now. Please try again later.', 'NO_PAYMENT_ACCOUNT', 60);

  /** The payment that is running for this hold: it is continued, never a second one. */
  async function continueLive(at, live) {
    // A copy of another installation's data: its account is not ours to use.
    if (live.Environment !== env.PAYMENT_ENVIRONMENT) throw noAccount();
    // Money is there already: its state is all the customer needs.
    if (live.CaptureSeenAtUtc) return { payment: live };
    if (live.IsOver)
      throw notNow('This payment has just ended. We are checking it.', 'PAYMENT_IN_PROGRESS', 5);
    if (live.Status === PAYMENT_STATUS.PENDING) return { payment: live };
    if ((await count(REQUEST_ORDER_SQL, { ...at, paymentId: live.Id, busySeconds })) !== 1)
      throw notNow('This payment is being prepared. Try again shortly.', 'PAYMENT_IN_PROGRESS', 5);
    return { payment: live, order: 'AGAIN' };
  }

  async function assertMayStart(at, owner, showId) {
    if (owner.guestSessionId === null) return;
    const starts = await count(STARTS_SQL, { ...at, showId, guestSessionId: owner.guestSessionId });
    if (starts >= MAX_STARTS)
      throw new ConflictError(
        CODES.CONFLICT,
        'You have started to pay for seats of this show too often. Try again later.',
        { reason: 'HELD_TOO_LONG' },
      );
  }

  /** Everything before the gateway is asked. The order of the statements is the order of the locks used everywhere. */
  async function prepare(ctx, seller, holdPublicId, customer) {
    const {
      Id: holdId,
      ShowId: showId,
      CinemaId: cinemaId,
    } = await holds.findHold(ctx, seller, holdPublicId);
    const at = { tenantId: ctx.tenantId, holdId };
    const show = await lockShow(ctx, showId);
    const owner = ownerOf(seller);
    await lockBuyer(ctx, owner, showId);
    const [hold] = await rows(LOCK_HOLD_SQL, at);
    // Somebody who has paid and taps Pay again sees the ticket.
    if (hold.Status === HOLD_STATUS.CONVERTED) {
      const [booking] = await rows(BOOKING_SQL, at);
      if (!booking) throw new Error('a hold that became a booking has none');
      return { bookingId: booking.PublicId };
    }
    if (!hold.IsRunning || !hold.IsWhole) throw holdEnded();
    if (show.Status !== SHOW_STATUS.OPEN && show.Status !== SHOW_STATUS.CLOSED) throw showClosed();

    const [live] = await rows(LIVE_PAYMENT_SQL, at);
    const { name, mobile, email = null } = customer;
    const details = { ...at, name, mobile, email };
    // Another number than the one checked before; money that is there already keeps the number it was paid with.
    if (hold.VoucherId && mobile !== hold.CustomerMobile && !live?.CaptureSeenAtUtc)
      await assertCustomerMayUse(at, hold.VoucherId, mobile);
    if (live) {
      if (!live.CaptureSeenAtUtc) await count(NEW_DETAILS_SQL, details);
      return continueLive({ tenantId: at.tenantId }, live);
    }
    // The voucher pays for everything: no gateway, no payment row, the ticket at once.
    if (hold.VoucherId && Number(hold.DiscountPaise) === Number(hold.TotalPaise)) {
      await count(NEW_DETAILS_SQL, details);
      return { bookingId: (await confirm(ctx, holdId)).publicId };
    }

    const { minOrderSeconds } = gateways.of('CASHFREE');
    const minSeconds = minOrderSeconds + CALL_SECONDS;
    const settleSeconds = env.PAYMENT_SETTLE_SECONDS;
    if (show.EndsAtUtc - show.NowUtc < (minSeconds + settleSeconds) * 1000) throw showClosed();
    await assertMayStart(at, owner, showId);
    const [account] = await rows(ACCOUNT_SQL, {
      tenantId: at.tenantId,
      cinemaId,
      environment: env.PAYMENT_ENVIRONMENT,
    });
    if (!account) {
      logger.error('no payment account in use for a cinema that sells online', { cinemaId });
      throw noAccount();
    }
    const longer = { ...details, windowSeconds: env.PAYMENT_WINDOW_SECONDS };
    if ((await count(EXTEND_HOLD_SQL, longer)) !== 1) throw holdEnded();
    // All of them, or the hold and its seats would end at different times.
    if ((await count(EXTEND_SEATS_SQL, { ...at, showId })) !== hold.SeatCount) throw holdEnded();
    const [payment] = await rows(INSERT_PAYMENT_SQL, {
      ...at,
      provider: account.Provider,
      accountId: account.Id,
      settleSeconds,
      minSeconds,
    });
    if (!payment) throw holdEnded();
    // The account's Id must not stand in for the payment's.
    return { payment: { ...account, ...payment }, order: 'NEW' };
  }

  /**
   * No order can be made any more, and nobody was ever sent to pay for one: the payment is closed and the seats are
   * free at once, or the guest would wait for them until the order's time is over. Should an order turn up after all,
   * the job still finds it.
   * @returns {Promise<{ status: string }|null>} the payment when another request made its order meanwhile: it goes on
   */
  async function giveUp(ctx, payment) {
    const { status } = await settle(ctx, payment.Id, { status: 'CLOSED', captures: [], neverMade: true });
    return status === PAYMENT_STATUS.PENDING || status === PAYMENT_STATUS.CAPTURED ? { status } : null;
  }

  /** @returns {Promise<{ gatewayOrderId: string }|{ status: string }>} the order, or what giveUp returns */
  async function createOrder(ctx, payment, order) {
    try {
      const { gatewayOrderId } = await gateways.of(payment.Provider).createOrder(order);
      return { gatewayOrderId };
    } catch (err) {
      // Away or busy: the same payment is tried again.
      if (!(err instanceof GatewayError)) throw err;
      logger.error('the gateway refused to make an order', { paymentId: payment.Id, err });
      const goesOn = await giveUp(ctx, payment);
      if (goesOn) return goesOn;
      throw new UnprocessableError(
        CODES.UNPROCESSABLE,
        'The payment could not be started and your seats are free again. Check your name, mobile number and email, and choose the seats once more.',
        { reason: 'PAYMENT_REFUSED' },
      );
    }
  }

  /** Makes the order at the gateway and stores it. No transaction is open here. */
  async function placeOrder(ctx, { payment, order }, holdPublicId, customer, { returnUrlOf, notifyUrlOf }) {
    const gateway = gateways.of(payment.Provider);
    const tenantConfig = configOf(secrets, payment);
    const receipt = payment.PublicId;
    if (order === 'AGAIN') {
      // The first call may have arrived although its answer got lost.
      const facts = await gateway.fetchOrderStatus({ tenantConfig, receipt });
      if (facts.status !== 'NOT_FOUND') return settle(ctx, payment.Id, facts);
      const left = payment.OrderExpiresAtUtc - Date.now();
      // Nor a new order for an account that was taken out of use meanwhile.
      if (!payment.IsActive || left < (gateway.minOrderSeconds + CALL_SECONDS) * 1000) {
        const goesOn = await giveUp(ctx, payment);
        if (!goesOn) throw holdEnded();
        return goesOn;
      }
    }
    const made = await createOrder(ctx, payment, {
      tenantConfig,
      amountPaise: Number(payment.AmountPaise),
      currency: payment.Currency,
      receipt,
      customer: { ...customer, id: holdPublicId },
      returnUrl: returnUrlOf(receipt.toLowerCase()),
      notifyUrl: notifyUrlOf(payment.Provider.toLowerCase(), payment.AccountPublicId.toLowerCase()),
      expiresAtUtc: payment.OrderExpiresAtUtc,
    });
    if (!made.gatewayOrderId) return made;
    // In transactions of its own: the order's id is stored also when the customer has gone.
    return settle(ctx, payment.Id, { status: 'PENDING', gatewayOrderId: made.gatewayOrderId, captures: [] });
  }

  /**
   * Starts paying for the seller's own hold, or goes on with the payment that runs. Safe to repeat. Never inside a
   * transaction.
   * @param {{ name: string, mobile: string, email?: string }} customer
   * @param {{ returnUrlOf: (paymentId: string) => string,
   *   notifyUrlOf: (provider: string, accountId: string) => string|null }} urls the page the gateway sends the customer
   *   back to, and where it tells us about the payment; null: nowhere, the job finds out
   * @returns {Promise<{ paymentId: string|null, bookingId: string|null }>} a booking when the hold is paid already, or
   *   when a voucher covers the whole price
   */
  async function startPayment(ctx, seller, holdPublicId, customer, urls) {
    const work = () =>
      withDeadlockRetry(() => withTransaction(ctx, () => prepare(ctx, seller, holdPublicId, customer)));
    const ready = await work().catch((err) => {
      if (!isCodeTaken(err)) throw err;
      return work();
    });
    if (ready.bookingId) return { paymentId: null, bookingId: ready.bookingId };
    if (ready.order) {
      const { status } = await placeOrder(ctx, ready, holdPublicId, customer, urls);
      if (status === PAYMENT_STATUS.FAILED || status === PAYMENT_STATUS.EXPIRED) throw holdEnded();
    }
    return { paymentId: ready.payment.PublicId, bookingId: null };
  }

  async function find(ctx, seller, paymentPublicId) {
    const [payment] = await withTransaction(ctx, () =>
      rows(FIND_PAYMENT_SQL, { tenantId: ctx.tenantId, paymentPublicId, ...ownerOf(seller) }),
    );
    if (!payment || !mayUseCinema(ctx, seller, payment.CinemaId))
      throw new NotFoundError('Payment not found.');
    return payment;
  }

  /** Asks the gateway and settles what it says; a gateway that doesn't answer leaves the payment as it is stored. */
  async function askGateway(ctx, payment) {
    try {
      const facts = await gateways
        .of(payment.Provider)
        .fetchOrderStatus({ tenantConfig: configOf(secrets, payment), receipt: payment.PublicId });
      await settle(ctx, payment.Id, facts);
      return facts;
    } catch (err) {
      const level = err instanceof ServiceBusyError ? 'warn' : 'error';
      logger[level]('a payment could not be checked for its customer', { paymentId: payment.Id, err });
      return null;
    }
  }

  /**
   * The seller's own payment. Asks the gateway while it isn't settled, at most every 3 seconds.
   * `checkout` is there only while paying makes sense, and only when the gateway was asked just now.
   * @param {string|null} [address] where a customer asks from; null: not limited by address
   */
  async function getPayment(ctx, seller, paymentPublicId, address = null) {
    let payment = await find(ctx, seller, paymentPublicId);
    let checkout = null;
    const open = [PAYMENT_STATES.WAITING, PAYMENT_STATES.PROCESSING].includes(stateOf(payment));
    if (open && payment.Environment === env.PAYMENT_ENVIRONMENT) {
      const at = { tenantId: ctx.tenantId, paymentId: payment.Id };
      const account = payment.AccountPublicId;
      // The first question brings the checkout: it isn't held against the address.
      const mayAsk = payment.LastCheckedAtUtc
        ? budget.has(account, QUESTIONS_PER_MINUTE) &&
          (address === null || budget.hasFor(account, address, QUESTIONS_PER_ADDRESS))
        : budget.has(account, FIRST_QUESTIONS_PER_MINUTE);
      if (mayAsk && (await withDetachedTransaction(ctx, () => count(MAY_ASK_SQL, at))) === 1) {
        budget.use(account, address);
        const facts = await askGateway(ctx, payment);
        payment = await find(ctx, seller, paymentPublicId);
        if (facts?.checkoutPayload && payment.IsPayable && stateOf(payment) === PAYMENT_STATES.WAITING)
          checkout = { provider: payment.Provider, ...facts.checkoutPayload };
      }
    }
    return {
      id: payment.PublicId,
      state: stateOf(payment),
      refundReason: payment.OutcomeReason,
      amountPaise: Number(payment.AmountPaise),
      expiresAtUtc: new Date(payment.OrderExpiresAtUtc).toISOString(),
      bookingId: payment.BookingPublicId,
      checkout,
    };
  }

  return { startPayment, getPayment };
}

/** How long a request may still be making the order, asking for it first: nobody else does meanwhile. */
const busySecondsOf = (env) => Math.ceil((2 * (env.OUTBOUND_TIMEOUT_MS ?? 0)) / 1000) + 5;

/** The times must fit the gateway, or no payment could ever start: the service refuses to boot. */
function assertPaymentTimes(env, gateways) {
  const { minOrderSeconds, settleSeconds } = gateways.of('CASHFREE');
  // An order that got lost needs time to be asked for again, twice.
  const orderSeconds = minOrderSeconds + CALL_SECONDS + 2 * busySecondsOf(env);
  const problem =
    env.PAYMENT_SETTLE_SECONDS < settleSeconds
      ? `"PAYMENT_SETTLE_SECONDS" must be at least ${settleSeconds}`
      : env.PAYMENT_WINDOW_SECONDS - env.PAYMENT_SETTLE_SECONDS < orderSeconds
        ? `"PAYMENT_WINDOW_SECONDS" must be at least PAYMENT_SETTLE_SECONDS + ${orderSeconds}`
        : null;
  if (!problem) return;
  const err = new Error(`Invalid environment configuration:\n - ${problem}`);
  err.code = 'INVALID_ENV';
  throw err;
}

module.exports = { createBudget, createPayments, assertPaymentTimes, configOf, PAYMENT_STATES };
