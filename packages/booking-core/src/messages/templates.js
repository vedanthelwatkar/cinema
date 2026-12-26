'use strict';
// What the emails about a booking say (docs/backoffice.md → Booking emails, D143). Templates are code, the same for every
// company; the company's name and logo come from its own record. The job that sends them and the preview in the
// dashboard both call renderMessage. Every value is escaped by `html`; nothing here reads the database.
const { MESSAGE_KINDS } = require('@cbp/common/constants');

const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
// Control characters and those that turn the direction of the text around; the joiners of Indian scripts stay.
const HIDDEN = /[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+/gu;
const clean = (value) => String(value ?? '').replace(HIDDEN, ' ');
const escape = (value) => clean(value).replace(/[&<>"']/g, (c) => ENTITIES[c]);

/** Markup that has been escaped already. */
class Markup {
  constructor(text) {
    this.text = text;
  }
}
const markupOf = (value) => {
  if (value instanceof Markup) return value.text;
  if (Array.isArray(value)) return value.map(markupOf).join('');
  return value === null || value === undefined || value === false ? '' : escape(value);
};
/** Tagged template: every value in it is escaped unless it is Markup itself. */
const html = (strings, ...values) =>
  new Markup(strings.reduce((out, s, i) => out + markupOf(values[i - 1]) + s));

const RUPEES = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
const moneyOf = (paise) => RUPEES.format(Number(paise) / 100);

/** The show's start on the cinema's own clock. */
const startOf = (utc, timeZone) =>
  new Intl.DateTimeFormat('en-IN', {
    timeZone,
    weekday: 'short',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(new Date(utc));

const showLines = (d) => [
  ['Film', `${d.movie} (${[d.language, d.format, d.censorRating].filter(Boolean).join(', ')})`],
  ['Cinema', d.cinema],
  ['Screen', d.screen],
  ['Show', startOf(d.startsAtUtc, d.timeZone)],
];
const seatLine = (d) => ['Seats', d.seats.map((s) => `${s.label} (${s.category})`).join(', ')];

/** What the voucher took off, and what the customer paid (D142: the total is the price before the discount). */
const discountOf = (d) => Number(d.discountPaise ?? 0);
const paidOf = (d) => Number(d.totalPaise) - discountOf(d);
const paidLines = (d) => [
  ...(discountOf(d)
    ? [
        ['Ticket price', moneyOf(d.totalPaise)],
        ['Voucher', `-${moneyOf(d.discountPaise)}`],
      ]
    : []),
  ['Paid', moneyOf(paidOf(d))],
];

/** What each kind says: subject, heading, paragraphs, and the lines of the table. */
const KINDS = Object.freeze({
  [MESSAGE_KINDS.BOOKING_CONFIRMED]: (d) => ({
    subject: `Your tickets for ${d.movie} (${d.bookingCode})`,
    heading: 'Your booking is confirmed',
    before: ['Show this code at the entrance of the cinema.'],
    code: d.bookingCode,
    qrSrc: d.qrSrc,
    lines: [
      ...showLines(d),
      seatLine(d),
      ...paidLines(d),
      ['Sold by', [d.sellerLegalName, d.sellerGstin && `GSTIN ${d.sellerGstin}`].filter(Boolean).join(', ')],
    ],
    after: [],
  }),
  // Money for a cancelled show is given back at the counter, never by this system (D107).
  [MESSAGE_KINDS.BOOKING_CANCELLED]: (d) => ({
    subject: `Your booking ${d.bookingCode} was cancelled`,
    heading: 'Your booking was cancelled',
    before: ['We are sorry: this booking was cancelled, and its tickets are no longer valid.'],
    code: d.bookingCode,
    lines: [...showLines(d), seatLine(d), ...paidLines(d)],
    // A voucher that covered everything: nothing was paid, so nothing is given back.
    after: paidOf(d)
      ? ["To get your money back, please go to the cinema's box office with this booking code."]
      : [],
  }),
  [MESSAGE_KINDS.PAYMENT_RETURNED]: (d) => ({
    subject: `We are returning your payment for ${d.movie}`,
    heading: 'Your payment is being returned',
    before: [
      d.isCancelled
        ? "We received more than one payment for the same seats, and the extra one goes back to you. The booking itself was cancelled: for the payment that belongs to it, please go to the cinema's box office."
        : d.bookingCode
          ? 'We received more than one payment for the same seats. This does not change your booking, and the extra payment goes back to you.'
          : 'We received your payment, but could not give you the tickets. No booking was made, and your money goes back to you.',
    ],
    code: d.bookingCode,
    lines: [...showLines(d), ['Amount returned', moneyOf(d.refundPaise)]],
    after: [
      'The money goes back the way you paid. Your bank may need a few working days to show it. You do not have to do anything.',
    ],
  }),
});

const FONT = 'font-family:Arial,Helvetica,sans-serif;';
const paragraph = (text) =>
  html`<p style="margin:0 0 16px;font-size:15px;line-height:22px;color:#333333;">${text}</p>`;

// Tables and inline styles, because mail programs know little else.
function htmlOf(d, m) {
  const logo = d.logoSrc
    ? html`<img
        src="${d.logoSrc}"
        alt="${d.companyName}"
        style="display:block;max-width:200px;max-height:80px;border:0;"
      />`
    : html`<span style="font-size:20px;font-weight:bold;color:#111111;">${d.companyName}</span>`;
  const code =
    m.code &&
    html`<div style="margin:0 0 16px;padding:16px;background:#f5f5f5;text-align:center;">
      ${
        m.qrSrc &&
        html`<img
          src="${m.qrSrc}"
          alt="QR code of booking ${m.code}"
          width="200"
          height="200"
          style="display:block;margin:0 auto 12px;border:0;"
        />`
      }
      <div style="font-size:13px;color:#666666;">Booking code</div>
      <div style="font-size:24px;font-weight:bold;letter-spacing:2px;color:#111111;">${m.code}</div>
    </div>`;
  const lines = m.lines.map(
    ([label, value]) =>
      html`<tr>
        <td style="padding:6px 16px 6px 0;font-size:14px;color:#666666;vertical-align:top;">${label}</td>
        <td style="padding:6px 0;font-size:14px;color:#111111;">${value}</td>
      </tr>`,
  );
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${m.subject}</title>
      </head>
      <body style="margin:0;padding:0;background:#eeeeee;${FONT}">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eeeeee;">
          <tr>
            <td align="center" style="padding:24px 12px;">
              <table
                role="presentation"
                width="600"
                cellpadding="0"
                cellspacing="0"
                style="width:100%;max-width:600px;background:#ffffff;"
              >
                <tr>
                  <td style="padding:24px;border-bottom:1px solid #e5e5e5;">${logo}</td>
                </tr>
                <tr>
                  <td style="padding:24px;${FONT}">
                    <h1 style="margin:0 0 16px;font-size:22px;color:#111111;">${m.heading}</h1>
                    ${d.customerName && paragraph(`Hello ${d.customerName},`)} ${m.before.map(paragraph)}
                    ${code}
                    <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 16px;">
                      ${lines}
                    </table>
                    ${m.after.map(paragraph)}
                  </td>
                </tr>
                <tr>
                  <td style="padding:16px 24px;border-top:1px solid #e5e5e5;font-size:12px;color:#666666;">
                    ${footerOf(d)}
                  </td>
                </tr>
              </table>
            </td>
          </tr>
        </table>
      </body>
    </html>`.text;
}

const footerOf = (d) =>
  [d.companyName, d.supportEmail && `Questions? Write to ${d.supportEmail}`].filter(Boolean).join('. ');

const textOf = (d, m) =>
  [
    m.heading,
    d.customerName && `Hello ${d.customerName},`,
    ...m.before,
    m.code && `Booking code: ${m.code}`,
    m.lines.map(([label, value]) => `${label}: ${clean(value)}`).join('\n'),
    ...m.after,
    footerOf(d),
  ]
    .filter(Boolean)
    .join('\n\n');

/**
 * @param {keyof typeof MESSAGE_KINDS} kind
 * @param {{ companyName: string, logoSrc?: string|null, supportEmail?: string|null, customerName?: string|null,
 *   bookingCode?: string|null, qrSrc?: string|null, movie: string, language: string, format: string, censorRating: string,
 *   cinema: string, screen: string, startsAtUtc: Date|string, timeZone: string, seats?: { label: string, category: string }[],
 *   totalPaise?: number, discountPaise?: number, sellerLegalName?: string|null, sellerGstin?: string|null, refundPaise?: number }} data
 *   logoSrc and qrSrc: a cid: of an attachment, or a data: address in the preview
 * @returns {{ subject: string, html: string, text: string }}
 */
function renderMessage(kind, data) {
  if (!Object.hasOwn(KINDS, kind)) throw new Error('unknown kind of message');
  // The name is what the buyer typed, and the address too: one that mail programs turn into a link is left out.
  if (/[/:@\\\d]|\S\.\S/.test(data.customerName ?? '')) data = { ...data, customerName: null };
  const message = KINDS[kind](data);
  // A film title may hold anything; a subject is one line.
  message.subject = clean(message.subject).replace(/\s+/g, ' ').trim();
  message.lines = message.lines.filter(([, value]) => value);
  return { subject: message.subject, html: htmlOf(data, message), text: textOf(data, message) };
}

/** Made-up values for the preview. */
const SAMPLE = Object.freeze({
  customerName: 'Asha Rao',
  bookingCode: 'SAMP1E0000',
  movie: 'Sample Film',
  language: 'Hindi',
  format: '2D',
  censorRating: 'UA',
  cinema: 'Sample Cinema',
  screen: 'Screen 1',
  startsAtUtc: '2030-01-05T13:30:00.000Z',
  timeZone: 'Asia/Kolkata',
  seats: Object.freeze([
    Object.freeze({ label: 'F7', category: 'Gold' }),
    Object.freeze({ label: 'F8', category: 'Gold' }),
  ]),
  totalPaise: 50000,
  refundPaise: 50000,
  sellerLegalName: 'Sample Cinemas Private Limited',
});
/** @returns the data of a sample email of this kind; the caller adds the company and the pictures */
const sampleOf = (kind) =>
  kind === MESSAGE_KINDS.PAYMENT_RETURNED ? { ...SAMPLE, bookingCode: null } : { ...SAMPLE };

module.exports = { renderMessage, sampleOf };
