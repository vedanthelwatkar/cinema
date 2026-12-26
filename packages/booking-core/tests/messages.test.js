'use strict';
// The booking emails without a database or a mail server: what they say, the mail server's settings, and what each
// outcome of sending leads to. What the statements do is tested in messages.int.test.js.
jest.mock('@cbp/db', () => ({
  withTransaction: jest.fn((ctx, fn) => fn()),
  withSystemContext: jest.fn((reason, fn) => fn()),
  withDeadlockRetry: jest.fn((fn) => fn()),
}));
jest.mock('@cbp/common/jobs', () => ({
  runBatches: jest.fn(async () => ({ skipped: false, seen: 0, late: 0 })),
}));
jest.mock('../src/query', () => ({ rows: jest.fn(), count: jest.fn() }));

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const nodemailer = require('nodemailer');
const sharp = require('sharp');
const { logger } = require('@cbp/common/logger');
const { MESSAGE_KINDS } = require('@cbp/common/constants');
const query = require('../src/query');
const { renderMessage, sampleOf } = require('../src/messages/templates');
const {
  createMailer,
  addressOf,
  isRefusedForGood,
  isServerDown,
  isEmailRefused,
  describe: say,
} = require('../src/messages/smtp');
const { createEmailJobs } = require('../src/messages/send');
const { logoPng } = require('../src/messages/images');
const { createTickets } = require('../src/ticket');

const KINDS = Object.values(MESSAGE_KINDS);
const company = { companyName: 'Star Cinemas', supportEmail: 'help@star.test' };

describe('what they say', () => {
  test.each(KINDS)('%s: one line of subject, the same facts in HTML and text', (kind) => {
    const m = renderMessage(kind, { ...sampleOf(kind), ...company, movie: 'Two\r\nLines' });
    expect(m.subject).not.toMatch(/[\r\n]/);
    for (const body of [m.html, m.text]) {
      expect(body).toContain('Sample Cinema');
      expect(body).toContain('Star Cinemas');
      expect(body).toContain('help@star.test');
      expect(body).toContain('₹500.00');
      // On the cinema's clock, not UTC (13:30).
      expect(body).toMatch(/7:00\s*pm/i);
      expect(body).not.toMatch(/undefined|null|\[object/);
    }
  });

  test('a name that mail programs would turn into a link is left out; no hidden characters', () => {
    const say = (extra) =>
      renderMessage('PAYMENT_RETURNED', { ...sampleOf('PAYMENT_RETURNED'), ...company, ...extra }).html;
    for (const customerName of ['Pay at evil.example', 'https://x', 'a@b', 'Call 98000'])
      expect(say({ customerName })).not.toContain(customerName);
    expect(say({ customerName: 'Asha D. Rao' })).toContain('Asha D. Rao');
    expect(say({ movie: 'Film\u202Egpj' })).not.toContain('\u202E');
  });

  test('a second payment for a booking that was cancelled: not "your booking stays"', () => {
    const data = { ...sampleOf('PAYMENT_RETURNED'), ...company, bookingCode: 'ABCDEFGH12' };
    expect(renderMessage('PAYMENT_RETURNED', data).text).toContain('does not change your booking');
    const { text } = renderMessage('PAYMENT_RETURNED', { ...data, isCancelled: true });
    expect(text).not.toContain('does not change your booking');
    expect(text).toContain('was cancelled');
  });

  test.each(['BOOKING_CONFIRMED', 'BOOKING_CANCELLED'])(
    '%s: with a voucher, what was really paid',
    (kind) => {
      const textFor = (discountPaise) =>
        renderMessage(kind, { ...sampleOf(kind), ...company, totalPaise: '50000', discountPaise }).text;
      expect(textFor('0')).toContain('Paid: ₹500.00');
      expect(textFor('0')).not.toContain('Voucher');
      expect(textFor('15000')).toContain('Ticket price: ₹500.00\nVoucher: -₹150.00\nPaid: ₹350.00');
      expect(textFor('50000')).toContain('Voucher: -₹500.00\nPaid: ₹0.00');
      // Money back only when some was paid.
      const isCancelled = kind === 'BOOKING_CANCELLED';
      expect(textFor('15000').includes('get your money back')).toBe(isCancelled);
      expect(textFor('50000')).not.toContain('get your money back');
    },
  );

  test('everything is escaped, whoever typed it', () => {
    const bad = '<img src=x onerror="alert(1)">';
    for (const kind of KINDS) {
      const fields = ['customerName', 'movie', 'cinema', 'screen', 'companyName', 'supportEmail', 'logoSrc'];
      const data = { ...sampleOf(kind), ...Object.fromEntries(fields.map((f) => [f, bad])) };
      data.seats = [{ label: bad, category: bad }];
      const { html } = renderMessage(kind, data);
      expect(html).not.toContain('<img src=x');
      expect(html).toContain('&lt;img src=x onerror=&quot;');
    }
  });

  test('a cancelled show sends people to the box office; a second payment names the booking it was too many for', () => {
    const cancelled = renderMessage(MESSAGE_KINDS.BOOKING_CANCELLED, {
      ...sampleOf(MESSAGE_KINDS.BOOKING_CANCELLED),
      ...company,
    });
    expect(cancelled.text).toContain('box office');
    const kind = MESSAGE_KINDS.PAYMENT_RETURNED;
    expect(renderMessage(kind, { ...sampleOf(kind), ...company }).text).toContain('No booking was made');
    const twice = renderMessage(kind, { ...sampleOf(kind), ...company, bookingCode: 'ABC' }).text;
    expect(twice).toContain('more than one payment');
    expect(twice).toContain('ABC');
    expect(() => renderMessage('toString', {})).toThrow('unknown kind');
  });
});

const SMTP = {
  NODE_ENV: 'test',
  SMTP_HOST: 'mail.example.test',
  SMTP_PORT: 587,
  SMTP_USER: 'user',
  SMTP_PASSWORD: 'pass',
  SMTP_FROM: 'Tickets <tickets@example.test>',
  OUTBOUND_TIMEOUT_MS: 15000,
  CREDENTIALS_ENCRYPTION_KEY: 'ab'.repeat(32),
};

describe('the mail server', () => {
  test('none without a host; a test can never open a real one', () => {
    expect(createMailer({ NODE_ENV: 'production' })).toBeNull();
    expect(() => createMailer(SMTP)).toThrow('tests must not send real emails');
    expect(() => createMailer(SMTP, nodemailer.createTransport)).toThrow('tests must not send real emails');
  });

  test('the password only over an encrypted connection; port 465 is encrypted from the start', () => {
    const make = jest.fn(() => ({}));
    const open = (extra) => {
      createMailer({ ...SMTP, ...extra }, make).open();
      return make.mock.lastCall[0];
    };
    expect(open({})).toMatchObject({
      host: 'mail.example.test',
      port: 587,
      secure: false,
      requireTLS: true,
      auth: { user: 'user', pass: 'pass' },
      connectionTimeout: 15000,
      disableFileAccess: true,
      disableUrlAccess: true,
    });
    expect(open({ SMTP_PORT: 465 })).toMatchObject({ secure: true, requireTLS: false });
    expect(open({ SMTP_USER: '' })).toMatchObject({ auth: undefined, requireTLS: false });
  });

  test('the address of the sender, and what an error means', () => {
    expect(addressOf('Tickets <a@b.test>')).toBe('a@b.test');
    expect(addressOf('a@b.test')).toBe('a@b.test');
    expect(addressOf('')).toBeNull();
    const refused = {
      code: 'EENVELOPE',
      command: 'RCPT TO',
      responseCode: 550,
      response: '550 5.1.1 asha@x.test unknown',
    };
    const saying = (response) => ({ ...refused, response, responseCode: Number(response.slice(0, 3)) });
    expect(isRefusedForGood(refused)).toBe(true);
    expect(isRefusedForGood(saying('550-5.2.1 switched off'))).toBe(true);
    // About us, or nobody knows: a server that is set up wrongly must not use up the queue.
    for (const response of [
      '550 5.7.1 relaying denied',
      '554 blocked',
      '550 unknown',
      '450 4.1.1 later',
      '552 5.2.2 full',
    ])
      expect(isRefusedForGood(saying(response))).toBe(false);
    expect(isServerDown(saying('550 5.7.1 relaying denied'))).toBe(true);
    expect(isServerDown(saying('450 4.1.1 later'))).toBe(false);
    expect(isServerDown({ ...refused, command: 'MAIL FROM' })).toBe(true);
    expect(isEmailRefused({ code: 'EMESSAGE', responseCode: 552 })).toBe(true);
    expect(isEmailRefused({ code: 'EENVELOPE', command: 'DATA', responseCode: 554 })).toBe(true);
    expect(isEmailRefused({ code: 'EMESSAGE', responseCode: 451 })).toBe(false);
    expect(isRefusedForGood({ ...refused, command: 'MAIL FROM' })).toBe(false);
    expect(isServerDown({ code: 'ECONNECTION' })).toBe(true);
    expect(isServerDown(refused)).toBe(false);
    expect(say(refused)).toBe('EENVELOPE RCPT TO 550 5.1.1');
    expect(say(new TypeError('asha@x.test'))).toBe('TypeError while making the email');
  });
});

describe('sending', () => {
  const found = {
    BookingId: 70,
    BookingStatus: 'CONFIRMED',
    BookingCode: 'ABCDEFGH12',
    CustomerName: 'Asha',
    TotalPaise: '20000',
    SupportEmail: 'help@star.test',
    CompanyName: 'Star, Cinemas',
    LogoPath: null,
    Cinema: 'Star One',
    TimeZone: 'Asia/Kolkata',
    Screen: 'Screen 1',
    Title: 'Film',
    Language: 'Hindi',
    Format: '2D',
    CensorRating: 'UA',
    StartsAtUtc: '2030-01-05T13:30:00.000Z',
    IsOver: 0,
    IsOff: 0,
  };
  const email = (extra) => ({
    Id: 5,
    TenantId: 3,
    Address: 'asha@x.test',
    TemplateKey: 'BOOKING_CONFIRMED',
    Attempts: 1,
    ...extra,
  });
  const transport = { sendMail: jest.fn(), close: jest.fn() };
  const mailer = { from: 'tickets@example.test', open: jest.fn(() => transport) };
  const jobs = () => createEmailJobs({ env: SMTP, mailer });
  let due;
  let row;

  beforeEach(() => {
    jest.clearAllMocks();
    due = [email()];
    row = found;
    transport.sendMail.mockResolvedValue({});
    query.count.mockResolvedValue(1);
    query.rows.mockImplementation(async (sql, bind) => {
      if (sql.includes('OPENJSON($busy)')) return due.splice(0, bind.slots);
      if (sql.includes('dbo.BookingSeat')) return [{ SeatLabel: 'A1', Category: 'Gold' }];
      return row ? [row] : [];
    });
    jest.spyOn(logger, 'warn').mockReturnValue(logger);
    jest.spyOn(logger, 'error').mockReturnValue(logger);
  });
  afterAll(() => jest.restoreAllMocks());
  const outcome = () => query.count.mock.calls.map(([, b]) => [b.status, b.error]);

  test('the ticket goes out in the company’s name with its QR code, and is noted as sent', async () => {
    expect(await jobs().sendEmails()).toEqual({ late: 0, done: 1, failed: 0 });
    const [mail] = transport.sendMail.mock.lastCall;
    expect(mail).toMatchObject({
      from: { name: 'Star, Cinemas', address: 'tickets@example.test' },
      to: { address: 'asha@x.test' },
      replyTo: { address: 'help@star.test' },
      messageId: expect.stringMatching(/^<[0-9a-f]{32}@example\.test>$/),
    });
    expect(mail.attachments.map((a) => a.cid)).toEqual(['ticket']);
    expect(mail.html).toContain('src="cid:ticket"');
    expect(mail.html).toContain('A1 (Gold)');
    expect(outcome()).toEqual([['SENT', null]]);
    expect(query.count.mock.lastCall[1]).toMatchObject({ tenantId: 3, emailId: 5, attempts: 1 });
    expect(transport.close).toHaveBeenCalledTimes(1);
    // The code in the picture is one the box office can read.
    const { qrOf, readQr } = createTickets(SMTP);
    expect(readQr(3, qrOf(3, found.BookingCode))).toBe(found.BookingCode);
  });

  test.each([
    ['the show is over', { IsOver: 1 }, 'The show is over'],
    ['switched off since', { IsOff: 1 }, 'Switched off by the company'],
    ['cancelled since', { BookingStatus: 'CANCELLED' }, 'The booking was cancelled'],
    ['gone', null, 'What it was about is gone'],
  ])('not sent after all: %s', async (_, extra, reason) => {
    row = extra && { ...found, ...extra };
    await jobs().sendEmails();
    expect(mailer.open).not.toHaveBeenCalled();
    expect(outcome()).toEqual([['SKIPPED', reason]]);
  });

  test('an address that takes no mail is given up; the log and the row never name the customer', async () => {
    transport.sendMail.mockRejectedValue(
      Object.assign(new Error('550 asha@x.test unknown'), {
        code: 'EENVELOPE',
        command: 'RCPT TO',
        responseCode: 550,
        response: '550 5.1.1 asha@x.test unknown',
      }),
    );
    expect(await jobs().sendEmails()).toMatchObject({ done: 0, failed: 1 });
    expect(outcome()).toEqual([['FAILED', 'EENVELOPE RCPT TO 550 5.1.1']]);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('asha');
  });

  test('anything else is tried again later, loudly after some tries', async () => {
    due = [email({ Attempts: 5 })];
    transport.sendMail.mockRejectedValue(
      Object.assign(new Error('x'), { code: 'EMESSAGE', responseCode: 451 }),
    );
    await jobs().sendEmails();
    expect(query.count.mock.lastCall[0]).toContain('NextAttemptAtUtc = DATEADD(MINUTE');
    expect(outcome()).toEqual([[undefined, 'EMESSAGE 451']]);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('tried again'),
      expect.objectContaining({ tries: 5 }),
    );
  });

  test('a mail server that is away: no more emails are taken in this run', async () => {
    due = Array.from({ length: 30 }, (_, i) => email({ Id: i + 1, TemplateKey: 'BOOKING_CANCELLED' }));
    transport.sendMail.mockRejectedValue(Object.assign(new Error('x'), { code: 'ECONNECTION' }));
    const out = await jobs().sendEmails();
    expect(out.failed).toBeLessThan(30);
    expect(due.length).toBeGreaterThan(0);
    expect(transport.close).toHaveBeenCalledTimes(1);
  });

  test('after that it is left alone for a while, then one email tries it first', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1e12);
    try {
      due = Array.from({ length: 40 }, (_, i) => email({ Id: i + 1, TemplateKey: 'BOOKING_CANCELLED' }));
      transport.sendMail.mockRejectedValue(Object.assign(new Error('x'), { code: 'EAUTH' }));
      const all = jobs();
      await all.sendEmails();
      transport.sendMail.mockClear();
      now.mockReturnValue(1e12 + 59e3);
      await all.sendEmails();
      expect(transport.sendMail).not.toHaveBeenCalled();
      now.mockReturnValue(1e12 + 61e3);
      await all.sendEmails();
      expect(transport.sendMail).toHaveBeenCalledTimes(1);
      // Twice as long the second time.
      now.mockReturnValue(1e12 + 61e3 + 119e3);
      await all.sendEmails();
      expect(transport.sendMail).toHaveBeenCalledTimes(1);
      transport.sendMail.mockResolvedValue({});
      now.mockReturnValue(1e12 + 61e3 + 121e3);
      await all.sendEmails();
      expect(due).toEqual([]);
    } finally {
      now.mockRestore();
    }
  });

  test('an email the server itself refuses is given up after some tries', async () => {
    due = [email({ Attempts: 5 })];
    transport.sendMail.mockRejectedValue(
      Object.assign(new Error('x'), { code: 'EMESSAGE', responseCode: 552 }),
    );
    await jobs().sendEmails();
    expect(outcome()).toEqual([['FAILED', 'EMESSAGE 552']]);
  });

  test('on a test server every email goes to one address of ours', async () => {
    await createEmailJobs({ env: SMTP, mailer: { ...mailer, redirectTo: 'test@example.test' } }).sendEmails();
    expect(transport.sendMail.mock.lastCall[0].to.address).toBe('test@example.test');
  });

  test('a refund settled another way is not promised; one that failed waits for the staff', async () => {
    const refund = { ...found, BookingCode: null, BookingStatus: null, RefundPaise: '20000' };
    due = [email({ TemplateKey: 'PAYMENT_RETURNED' })];
    row = { ...refund, RefundStatus: 'SETTLED_OUTSIDE' };
    await jobs().sendEmails();
    due = [email({ TemplateKey: 'PAYMENT_RETURNED' })];
    row = { ...refund, RefundStatus: 'FAILED' };
    await jobs().sendEmails();
    expect(outcome()).toEqual([
      ['SKIPPED', 'The money went back another way'],
      [undefined, 'The refund has not gone through'],
    ]);
    expect(transport.sendMail).not.toHaveBeenCalled();
  });

  test('sent, and the database is away for a moment: noted a little later, not sent again', async () => {
    query.count.mockRejectedValueOnce(new Error('database'));
    expect(await jobs().sendEmails()).toMatchObject({ done: 1, failed: 0 });
    expect(transport.sendMail).toHaveBeenCalledTimes(1);
    expect(outcome().at(-1)).toEqual(['SENT', null]);
  });

  test('sent but not noted: it isn’t counted as a failed email', async () => {
    query.count.mockRejectedValue(new Error('database'));
    expect(await jobs().sendEmails()).toMatchObject({ failed: 1 });
    expect(query.count.mock.calls.every(([sql]) => !sql.includes('DATEADD(MINUTE'))).toBe(true);
  });

  test('a returned payment needs no seats and no QR code', async () => {
    due = [email({ TemplateKey: 'PAYMENT_RETURNED' })];
    row = {
      ...found,
      BookingId: undefined,
      BookingStatus: undefined,
      BookingCode: null,
      RefundPaise: '20000',
    };
    await jobs().sendEmails();
    const [mail] = transport.sendMail.mock.lastCall;
    expect(mail.attachments).toEqual([]);
    expect(mail.text).toContain('₹200.00');
    expect(query.rows.mock.calls.some(([sql]) => sql.includes('dbo.BookingSeat'))).toBe(false);
  });

  test('the logo of the company, once per run; never another company’s, and none is better than no email', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cbp-logo-'));
    try {
      const stored = `3/company-logo/${'a'.repeat(32)}-md.webp`;
      await fs.mkdir(path.join(root, '3/company-logo'), { recursive: true });
      await fs.writeFile(
        path.join(root, stored),
        await sharp({ create: { width: 600, height: 300, channels: 3, background: 'red' } })
          .webp()
          .toBuffer(),
      );
      const png = await logoPng(3, root, stored);
      expect(await sharp(png).metadata()).toMatchObject({ format: 'png', width: 320, height: 160 });
      expect(await logoPng(4, root, stored)).toBeNull();
      expect(await logoPng(3, root, '../../secret')).toBeNull();
      expect(await logoPng(3, undefined, stored)).toBeNull();
      expect(await logoPng(3, root, stored.replace('aaa', 'bbb'))).toBeNull();
      expect(logger.warn).toHaveBeenCalledTimes(1);

      due = [email(), email({ Id: 6 })];
      row = { ...found, LogoPath: stored };
      await createEmailJobs({ env: { ...SMTP, UPLOAD_ROOT: root }, mailer }).sendEmails();
      for (const [mail] of transport.sendMail.mock.calls)
        expect(mail.attachments.map((a) => a.cid)).toEqual(['logo', 'ticket']);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test('without a mail server late emails are skipped and nothing is taken', async () => {
    const out = await createEmailJobs({ env: { NODE_ENV: 'test' } }).sendEmails();
    expect(out).toEqual({ late: 0, done: 0, failed: 0 });
    expect(query.rows).not.toHaveBeenCalled();
  });
});
