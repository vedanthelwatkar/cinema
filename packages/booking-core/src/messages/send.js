'use strict';
// Sends the queued emails (D143). Rows are taken with a compare-and-set that moves their next try ahead, so several
// instances share the work, and no transaction is open while the mail server is asked. The text is made from the booking
// as it is now. A stop between sending and noting it sends the email once more; its Message-ID stays the same.
const { createHmac, hkdfSync, randomBytes } = require('node:crypto');
const { setTimeout: pause } = require('node:timers/promises');
// tenancy-check: allow imported for taking due rows only, in the booking service's jobs
const { withTransaction, withSystemContext, withDeadlockRetry } = require('@cbp/db');
const { logger } = require('@cbp/common/logger');
const { runBatches } = require('@cbp/common/jobs');
const { EMAIL_OUTBOX_STATUS: STATUS, MESSAGE_KINDS, REFUND_STATUS } = require('@cbp/common/constants');
const { rows, count } = require('../query');
const { drain } = require('../paymentJobs');
const { createTickets } = require('../ticket');
const { renderMessage } = require('./templates');
const { QUEUE_BOOKING_EMAILS, QUEUE_REFUND_EMAILS, SKIP_LATE_EMAILS } = require('./queue');
const { createMailer, isServerDown, isRefusedForGood, isEmailRefused, describe } = require('./smtp');
const { qrPng, logoPng } = require('./images');

const BATCH = { batchSize: 500, maxBatches: 20 };
// One email, whatever the mail server does: it answers each step within its own time limit, or a byte at a time.
const SEND_MS = 2 * 60 * 1000;
// Longer than reading the booking, making the pictures and sending together.
const LEASE_SECONDS = 300;
const NOTE_TRIES = 3;
const LOUD_AFTER_TRIES = 5;

// Every company has its own places, so one that cancels a whole day of shows doesn't hold up the others' tickets.
const TAKE_SQL = `DECLARE @due TABLE (Id BIGINT NOT NULL PRIMARY KEY, NextAttemptAtUtc DATETIME2(3) NOT NULL);
INSERT INTO @due (Id, NextAttemptAtUtc)
SELECT TOP ($slots) x.Id, x.NextAttemptAtUtc
  FROM (SELECT o.Id, o.NextAttemptAtUtc, ISNULL(b.Running, 0) + ROW_NUMBER() OVER (PARTITION BY t.Id ORDER BY o.NextAttemptAtUtc, o.Id) AS Nth
          FROM dbo.Tenant t
         CROSS APPLY (SELECT TOP ($perCompany) Id, NextAttemptAtUtc FROM dbo.EmailOutbox
                       WHERE TenantId = t.Id AND Status = 'PENDING' AND NextAttemptAtUtc <= SYSUTCDATETIME() AND NotAfterUtc > SYSUTCDATETIME()
                         AND (BookingId IS NOT NULL OR RefundId IS NOT NULL)
                       ORDER BY NextAttemptAtUtc, Id) o
          LEFT JOIN OPENJSON($busy) WITH (TenantId INT, Running INT) b ON b.TenantId = t.Id) x
 WHERE x.Nth <= $perCompany
 ORDER BY x.NextAttemptAtUtc, x.Id;
UPDATE o SET NextAttemptAtUtc = DATEADD(SECOND, $leaseSeconds, SYSUTCDATETIME()), Attempts = o.Attempts + 1, UpdatedAtUtc = SYSUTCDATETIME()
OUTPUT INSERTED.Id, INSERTED.TenantId, INSERTED.[To] AS Address, INSERTED.TemplateKey, INSERTED.Attempts
  FROM @due d
  JOIN dbo.EmailOutbox o WITH (ROWLOCK) ON o.Id = d.Id
 WHERE o.NextAttemptAtUtc = d.NextAttemptAtUtc AND o.Status = 'PENDING'
OPTION (LOOP JOIN, MAXDOP 1);`;

const READ_BOOKING_SQL = `SELECT b.Id AS BookingId, b.Status AS BookingStatus, b.BookingCode, b.CustomerName, b.TotalPaise, b.DiscountPaise, b.SellerLegalName, b.SellerGstin,
       t.SupportEmail, co.Name AS CompanyName, co.LogoPath, ISNULL(ci.DisplayName, ci.Name) AS Cinema, tz.TimeZoneCode AS TimeZone, sc.Name AS Screen,
       mv.Title, l.Name AS Language, f.Name AS Format, cr.Code AS CensorRating, sh.StartsAtUtc,
       CASE WHEN sh.EndsAtUtc <= SYSUTCDATETIME() THEN 1 ELSE 0 END AS IsOver,
       CASE WHEN EXISTS (SELECT 1 FROM dbo.TenantSetting s WHERE s.TenantId = o.TenantId AND s.[Key] = 'EMAIL_' + o.TemplateKey AND s.Value = N'0') THEN 1 ELSE 0 END AS IsOff
  FROM dbo.EmailOutbox o
  JOIN dbo.Booking b ON b.TenantId = o.TenantId AND b.Id = o.BookingId
  JOIN dbo.Tenant t ON t.Id = o.TenantId
  JOIN dbo.Show sh ON sh.TenantId = b.TenantId AND sh.Id = b.ShowId
  JOIN dbo.Cinema ci ON ci.TenantId = sh.TenantId AND ci.Id = sh.CinemaId
  JOIN dbo.Company co ON co.TenantId = ci.TenantId AND co.Id = ci.CompanyId
  JOIN Master.TimeZone tz ON tz.TimeZoneId = ci.TimeZoneId
  JOIN dbo.Screen sc ON sc.TenantId = sh.TenantId AND sc.Id = sh.ScreenId
  JOIN dbo.Movie mv ON mv.TenantId = sh.TenantId AND mv.Id = sh.MovieId
  JOIN dbo.Language l ON l.Id = sh.LanguageId
  JOIN dbo.MovieFormat f ON f.Id = sh.MovieFormatId
  JOIN dbo.CensorRating cr ON cr.Id = sh.CensorRatingId
 WHERE o.TenantId = $tenantId AND o.Id = $emailId;`;

// A payment that came back although there is a ticket was one too many: the code of that booking is in the email.
const READ_REFUND_SQL = `SELECT b.BookingCode, b.Status AS BookingStatus, r.Status AS RefundStatus, h.CustomerName, r.AmountPaise AS RefundPaise,
       t.SupportEmail, co.Name AS CompanyName, co.LogoPath, ISNULL(ci.DisplayName, ci.Name) AS Cinema, tz.TimeZoneCode AS TimeZone, sc.Name AS Screen,
       mv.Title, l.Name AS Language, f.Name AS Format, cr.Code AS CensorRating, sh.StartsAtUtc,
       CASE WHEN sh.EndsAtUtc <= SYSUTCDATETIME() THEN 1 ELSE 0 END AS IsOver,
       CASE WHEN EXISTS (SELECT 1 FROM dbo.TenantSetting s WHERE s.TenantId = o.TenantId AND s.[Key] = 'EMAIL_' + o.TemplateKey AND s.Value = N'0') THEN 1 ELSE 0 END AS IsOff
  FROM dbo.EmailOutbox o
  JOIN dbo.Refund r ON r.TenantId = o.TenantId AND r.Id = o.RefundId
  JOIN dbo.Payment p ON p.TenantId = r.TenantId AND p.Id = r.PaymentId
  JOIN dbo.SeatHold h ON h.TenantId = p.TenantId AND h.Id = p.HoldId
  LEFT JOIN dbo.Booking b ON b.TenantId = h.TenantId AND b.HoldId = h.Id
  JOIN dbo.Tenant t ON t.Id = o.TenantId
  JOIN dbo.Show sh ON sh.TenantId = h.TenantId AND sh.Id = h.ShowId
  JOIN dbo.Cinema ci ON ci.TenantId = sh.TenantId AND ci.Id = sh.CinemaId
  JOIN dbo.Company co ON co.TenantId = ci.TenantId AND co.Id = ci.CompanyId
  JOIN Master.TimeZone tz ON tz.TimeZoneId = ci.TimeZoneId
  JOIN dbo.Screen sc ON sc.TenantId = sh.TenantId AND sc.Id = sh.ScreenId
  JOIN dbo.Movie mv ON mv.TenantId = sh.TenantId AND mv.Id = sh.MovieId
  JOIN dbo.Language l ON l.Id = sh.LanguageId
  JOIN dbo.MovieFormat f ON f.Id = sh.MovieFormatId
  JOIN dbo.CensorRating cr ON cr.Id = sh.CensorRatingId
 WHERE o.TenantId = $tenantId AND o.Id = $emailId;`;

const SEATS_SQL = `SELECT x.SeatLabel, c.Name AS Category
  FROM dbo.BookingSeat x
  JOIN dbo.SeatCategory c ON c.TenantId = x.TenantId AND c.Id = x.SeatCategoryId
 WHERE x.TenantId = $tenantId AND x.BookingId = $bookingId
 ORDER BY x.SeatId;`;

// Attempts names the try the answer belongs to: a late refusal of an earlier one changes nothing. One that was sent was sent.
const FINISH_SQL = `UPDATE dbo.EmailOutbox SET Status = $status, LastError = $error, UpdatedAtUtc = SYSUTCDATETIME(),
       SentAtUtc = CASE WHEN $status = 'SENT' THEN SYSUTCDATETIME() END
 WHERE TenantId = $tenantId AND Id = $emailId AND (Attempts = $attempts OR $status = 'SENT') AND Status = 'PENDING';
SELECT @@ROWCOUNT AS n;`;
// 1, 2, 4 … minutes, half an hour at most. It ends by itself: when the show is over the email is skipped.
const LATER_SQL = `UPDATE dbo.EmailOutbox SET LastError = $error, UpdatedAtUtc = SYSUTCDATETIME(),
       NextAttemptAtUtc = DATEADD(MINUTE, CASE WHEN Attempts < 6 THEN POWER(2, Attempts - 1) ELSE 30 END, SYSUTCDATETIME())
 WHERE TenantId = $tenantId AND Id = $emailId AND Attempts = $attempts AND Status = 'PENDING';
SELECT @@ROWCOUNT AS n;`;

/** Why an email that was queued isn't sent after all, or null. */
function reasonToSkip(kind, found) {
  if (!found) return 'What it was about is gone';
  if (found.IsOver) return 'The show is over';
  if (found.IsOff) return 'Switched off by the company';
  if (kind === MESSAGE_KINDS.BOOKING_CONFIRMED && found.BookingStatus !== 'CONFIRMED')
    return 'The booking was cancelled';
  if (found.RefundStatus === REFUND_STATUS.SETTLED_OUTSIDE) return 'The money went back another way';
  return null;
}

const dataOf = (found, seats) => ({
  companyName: found.CompanyName,
  supportEmail: found.SupportEmail,
  customerName: found.CustomerName,
  bookingCode: found.BookingCode,
  isCancelled: found.BookingStatus === 'CANCELLED',
  movie: found.Title,
  language: found.Language,
  format: found.Format,
  censorRating: found.CensorRating,
  cinema: found.Cinema,
  screen: found.Screen,
  startsAtUtc: found.StartsAtUtc,
  timeZone: found.TimeZone,
  seats: seats.map((s) => ({ label: s.SeatLabel, category: s.Category })),
  totalPaise: found.TotalPaise,
  discountPaise: found.DiscountPaise,
  sellerLegalName: found.SellerLegalName,
  sellerGstin: found.SellerGstin,
  refundPaise: found.RefundPaise,
});

/**
 * @param {{ env: object, mailer?: ReturnType<typeof createMailer> }} deps env: validated config with parts.smtp,
 *   parts.credentials and parts.logos; mailer: only tests give their own
 */
function createEmailJobs({ env, mailer = createMailer(env) }) {
  const { qrOf } = createTickets(env);
  const secret = env.CREDENTIALS_ENCRYPTION_KEY
    ? Buffer.from(env.CREDENTIALS_ENCRYPTION_KEY, 'hex')
    : randomBytes(32);
  const idKey = Buffer.from(hkdfSync('sha256', secret, '', 'email-message-id', 32));
  // The same at every try, and without the row's number, which would tell how many emails everybody sends.
  const messageIdOf = (row) =>
    `<${createHmac('sha256', idKey).update(String(row.Id)).digest('hex').slice(0, 32)}@${mailer.from.split('@')[1]}>`;
  // How often in a row the mail server was away or refused us, and until when it is left alone.
  let strikes = 0;
  let notBefore = 0;
  const inCompany = (row, fn) => withDeadlockRetry(() => withTransaction({ tenantId: row.TenantId }, fn));
  const at = (row) => ({ tenantId: row.TenantId, emailId: row.Id, attempts: row.Attempts });
  const finish = (row, status, error = null) =>
    inCompany(row, () => count(FINISH_SQL, { ...at(row), status, error }));

  const take = (room) =>
    withDeadlockRetry(() =>
      // tenancy-check: allow a background job over every company's rows; never reached from a request
      withSystemContext('job:sendEmails', () => rows(TAKE_SQL, { ...room, leaseSeconds: LEASE_SECONDS })),
    );

  const read = (row) =>
    inCompany(row, async () => {
      const where = { tenantId: row.TenantId, emailId: row.Id };
      const isRefund = row.TemplateKey === MESSAGE_KINDS.PAYMENT_RETURNED;
      const [found] = await rows(isRefund ? READ_REFUND_SQL : READ_BOOKING_SQL, where);
      const seats =
        found && !isRefund
          ? await rows(SEATS_SQL, { tenantId: row.TenantId, bookingId: found.BookingId })
          : [];
      return { found, seats };
    });

  async function mailOf(row, found, seats, logoOf) {
    const attachments = [];
    const attach = (cid, content) => {
      if (!content) return null;
      attachments.push({
        cid,
        filename: `${cid}.png`,
        content,
        contentType: 'image/png',
        contentDisposition: 'inline',
      });
      return `cid:${cid}`;
    };
    const data = dataOf(found, seats);
    data.logoSrc = attach('logo', await logoOf(row.TenantId, found.LogoPath));
    if (row.TemplateKey === MESSAGE_KINDS.BOOKING_CONFIRMED)
      data.qrSrc = attach('ticket', await qrPng(qrOf(row.TenantId, found.BookingCode)));
    return {
      from: { name: found.CompanyName, address: mailer.from },
      to: { name: '', address: mailer.redirectTo ?? row.Address },
      replyTo: found.SupportEmail ? { name: found.CompanyName, address: found.SupportEmail } : undefined,
      messageId: messageIdOf(row),
      headers: { 'Auto-Submitted': 'auto-generated' },
      attachments,
      ...renderMessage(row.TemplateKey, data),
    };
  }

  const later = (row, error) => inCompany(row, () => count(LATER_SQL, { ...at(row), error }));

  async function send(transport, mail) {
    const stop = new AbortController();
    try {
      await Promise.race([
        transport.sendMail(mail),
        pause(SEND_MS, null, { signal: stop.signal }).then(() => {
          throw Object.assign(new Error('sending took too long'), { code: 'ETIMEDOUT' });
        }),
      ]);
    } finally {
      stop.abort();
    }
  }

  /** It has been sent. Not noting that would send it again, so a short trouble with the database is waited out. */
  async function noteSent(row) {
    for (let i = 1; ; i += 1) {
      try {
        return await finish(row, STATUS.SENT);
      } catch (err) {
        if (i === NOTE_TRIES) throw err;
        await pause(500 * i);
      }
    }
  }

  async function failed(row, err) {
    const error = describe(err);
    if (isRefusedForGood(err)) {
      await finish(row, STATUS.FAILED, error);
      logger.warn('an address takes no email; it is not tried again', { emailId: row.Id, error });
      return;
    }
    if (isEmailRefused(err) && row.Attempts >= LOUD_AFTER_TRIES) {
      await finish(row, STATUS.FAILED, error);
      logger.error('the mail server takes this email from nobody; it is not tried again', {
        emailId: row.Id,
        error,
      });
      return;
    }
    await later(row, error);
    const level = row.Attempts >= LOUD_AFTER_TRIES ? 'error' : 'warn';
    logger[level]('an email could not be sent; it is tried again', {
      emailId: row.Id,
      tries: row.Attempts,
      error,
    });
  }

  /** One run: everything that is due, until the mail server turns out to be away. */
  async function sendDue(opts) {
    let transport = null;
    let isDown = false;
    const logos = new Map();
    const logoOf = (tenantId, stored) => {
      const key = `${tenantId}:${stored}`;
      if (!logos.has(key)) logos.set(key, logoPng(tenantId, env.UPLOAD_ROOT, stored));
      return logos.get(key);
    };
    const work = async (row) => {
      try {
        const { found, seats } = await read(row);
        const reason = reasonToSkip(row.TemplateKey, found);
        if (reason) {
          await finish(row, STATUS.SKIPPED, reason);
          return;
        }
        // Staff decide what happens with it; until then the email would promise too much.
        if (found.RefundStatus === REFUND_STATUS.FAILED) {
          await later(row, 'The refund has not gone through');
          return;
        }
        const mail = await mailOf(row, found, seats, logoOf);
        transport ??= mailer.open();
        await send(transport, mail);
        strikes = 0;
      } catch (err) {
        if (isServerDown(err)) isDown = true;
        await failed(row, err);
        throw err;
      }
      // Outside the try: it has been sent, so a failure here must not count as a failed email.
      await noteSent(row);
    };
    // After trouble with the server one email tries it first.
    const taking = async (room) => {
      if (isDown) return [];
      return take(strikes ? { ...room, slots: 1 } : room);
    };
    try {
      return await drain({ take: taking, work }, opts);
    } finally {
      // Also the connection of an email that took too long, or it might still go out.
      transport?.close({ force: true });
      if (isDown) {
        // 1, 2, 4 … minutes, half an hour at most: a wrong password tried all the time gets the account locked.
        const minutes = Math.min(30, 2 ** strikes);
        strikes += 1;
        notBefore = Date.now() + minutes * 60 * 1000;
        logger.error('the mail server is away or refuses us; emails wait', { minutes });
      }
    }
  }

  return {
    /** @returns {Promise<{ bookings: number, refunds: number }>} how many marks it has dealt with */
    async queueEmails() {
      const bookings = await runBatches(QUEUE_BOOKING_EMAILS, BATCH);
      const refunds = await runBatches(QUEUE_REFUND_EMAILS, BATCH);
      return { bookings: bookings.seen, refunds: refunds.seen };
    },
    async sendEmails(opts) {
      const { late } = await runBatches(SKIP_LATE_EMAILS, BATCH);
      if (!mailer || Date.now() < notBefore) return { late, done: 0, failed: 0 };
      return { late, ...(await sendDue(opts)) };
    },
  };
}

module.exports = { createEmailJobs };
