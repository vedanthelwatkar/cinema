'use strict';
// The mail server (D143): plain SMTP with the SMTP_* settings, nothing of any one provider. Without SMTP_HOST there is
// none, and emails stay queued.
const nodemailer = require('nodemailer');

/** The address in SMTP_FROM, which is written `address` or `Name <address>`. */
const addressOf = (from) => /([^\s<>@]+@[^\s<>@]+?)>?\s*$/.exec(from ?? '')?.[1] ?? null;

/**
 * @param {object} env validated config with parts.smtp
 * @param {Function} [createTransport] only tests give their own
 * @returns {{ from: string, open: () => { sendMail: Function, close: Function } }|null} null without a mail server
 */
function createMailer(env, createTransport = nodemailer.createTransport) {
  if (!env.SMTP_HOST) return null;
  // Whatever a test machine has in its settings: a test never talks to a real mail server.
  if (env.NODE_ENV === 'test' && createTransport === nodemailer.createTransport)
    throw new Error('tests must not send real emails');
  const timeout = env.OUTBOUND_TIMEOUT_MS;
  const secure = env.SMTP_PORT === 465;
  const auth = env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASSWORD } : undefined;
  return {
    from: addressOf(env.SMTP_FROM),
    /** On a test server every email goes here (env.js), or a copy of the real database would write to real customers. */
    redirectTo: addressOf(env.SMTP_REDIRECT_TO),
    open: () =>
      createTransport({
        host: env.SMTP_HOST,
        port: env.SMTP_PORT,
        secure,
        auth,
        // The password never travels unencrypted.
        requireTLS: Boolean(auth) && !secure,
        pool: true,
        // As many as are sent at once (drain), so none waits for another's connection.
        maxConnections: 10,
        // Trying again is the queue's business, which knows whether the show is over.
        maxRequeues: 0,
        connectionTimeout: timeout,
        greetingTimeout: timeout,
        socketTimeout: timeout,
        disableFileAccess: true,
        disableUrlAccess: true,
      }),
  };
}

// The mail server itself is away or refuses us: the next email would fare no better.
const SERVER_CODES = new Set([
  'EAUTH',
  'ECONNECTION',
  'ECONNREFUSED',
  'ECONNRESET',
  'EDNS',
  'ENOAUTH',
  'EOAUTH2',
  'ESOCKET',
  'ETIMEDOUT',
  'ETLS',
]);
/** The three numbers after the code, as in "550 5.1.1 no such user": what exactly was refused. */
const reasonOf = (err) => /^\d{3}[ -](\d\.\d{1,3}\.\d{1,3})\b/.exec(err?.response ?? '')?.[1] ?? null;
/** Also when it refuses our sender, or any address because of who we are (5.7: no relaying, blocked, over a limit). */
const isServerDown = (err) =>
  SERVER_CODES.has(err?.code) ||
  (err?.code === 'EENVELOPE' && (err.command === 'MAIL FROM' || /^[45]\.7\./.test(reasonOf(err) ?? '')));
/**
 * The address doesn't exist (5.1) or is switched off (5.2.1): trying again won't help. Any other refusal may be about us
 * and is tried again: a mail server that is set up wrongly must not use up every email that waits.
 */
const isRefusedForGood = (err) =>
  err?.code === 'EENVELOPE' && err.command === 'RCPT TO' && /^5\.(1\.|2\.1$)/.test(reasonOf(err) ?? '');
/** The email itself was refused for good after it was handed over (its size, its content). */
const isEmailRefused = (err) =>
  (err?.code === 'EMESSAGE' || (err?.code === 'EENVELOPE' && err.command === 'DATA')) &&
  err.responseCode >= 500;

/** For the log and LastError: never the server's own words, which repeat the customer's address. */
const describe = (err) =>
  err?.code
    ? [err.code, err.command, err.responseCode, reasonOf(err)].filter(Boolean).join(' ')
    : `${err?.name ?? 'Error'} while making the email`;

module.exports = { createMailer, addressOf, isServerDown, isRefusedForGood, isEmailRefused, describe };
