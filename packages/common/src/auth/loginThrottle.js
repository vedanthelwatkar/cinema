'use strict';
// A2.2 / A9 / F4: per (account, IP) progressive delay, in memory (D8: no Redis; per process).
// The first FREE_FAILURES attempts from one IP for one account cost nothing; after that each
// attempt must wait 1 s, 2 s, 4 s … (at most MAX_DELAY) after the previous one. An attempt is
// counted as a failure the moment it starts (`begin`, synchronously, before the login does any
// await) and the count is cleared when it succeeds; at most MAX_IN_FLIGHT logins per (account,
// IP) run at once. So a burst sent at the same instant gets no more through than a slow stream:
// one IP can make ~15 counted guesses per 15 minutes at an account, far below the account-wide
// lock (LOCKOUT_THRESHOLD in @cbp/db/system), and a single attacker can't keep a real user locked
// out, while a distributed attack still hits the account lock. (F4: before, the failure was only
// recorded after the password check, so 60 parallel guesses all passed the check and locked the
// account.)
const { createHash } = require('node:crypto');
const { ipKeyGenerator } = require('express-rate-limit');

const FREE_FAILURES = 5;
const WINDOW_MS = 15 * 60 * 1000;
const MAX_DELAY_MS = 15 * 60 * 1000;
const MAX_IN_FLIGHT = 4;

/**
 * @param {object} [opts]
 * @param {number} [opts.maxKeys] memory bound: the oldest entries are dropped past it
 * @param {() => number} [opts.now] clock (tests)
 */
function createLoginThrottle({ maxKeys = 50000, now = Date.now } = {}) {
  /** key → { failures, first, last } */
  const entries = new Map();
  /** key → logins from this (account, IP) still running (bounded by MAX_IN_FLIGHT each) */
  const inFlight = new Map();

  // An IPv6 client is keyed by its /56 like the rate limiters (ipKeyGenerator): rotating
  // addresses inside one allocation doesn't buy fresh free failures.
  const accountOf = (email) => `${createHash('sha256').update(String(email).toLowerCase()).digest('hex')}|`;
  const keyOf = (email, ip) => `${accountOf(email)}${ip ? ipKeyGenerator(ip) : '?'}`;

  function live(key) {
    const e = entries.get(key);
    if (!e) return null;
    if (now() - e.first > WINDOW_MS && now() - e.last > MAX_DELAY_MS) {
      entries.delete(key);
      return null;
    }
    return e;
  }

  /** @returns {{ allowed: boolean, retryAfterMs: number }} */
  function check(key) {
    const e = live(key);
    if (!e || e.failures < FREE_FAILURES) return { allowed: true, retryAfterMs: 0 };
    const delay = Math.min(MAX_DELAY_MS, 1000 * 2 ** (e.failures - FREE_FAILURES));
    const wait = e.last + delay - now();
    return wait > 0 ? { allowed: false, retryAfterMs: wait } : { allowed: true, retryAfterMs: 0 };
  }

  function fail(key) {
    const e = live(key) || { failures: 0, first: now(), last: 0 };
    e.failures += 1;
    e.last = now();
    entries.delete(key); // re-insert: Map order is then least recently failed first
    entries.set(key, e);
    while (entries.size > maxKeys) entries.delete(entries.keys().next().value);
  }

  function succeed(key) {
    entries.delete(key);
  }

  /** An admin gave this account a new password: its failures, from every address, were about the old one. */
  function clearAccount(email) {
    const account = accountOf(email);
    for (const key of entries.keys()) if (key.startsWith(account)) entries.delete(key);
  }

  /**
   * Start a login attempt. Synchronous on purpose: call it before the first await. When allowed,
   * the attempt is already counted as a failure; call `succeed(key)` if it logs in, and always
   * `release()` when it ends (finally). A refused attempt (throttled, or too many at once) counts
   * nothing, so retrying while throttled doesn't lengthen the wait. `refund()` takes the count back
   * for an attempt our own failure ended before the password was judged (N4): an outage must not
   * keep the right password out afterwards.
   * @returns {{ allowed: boolean, retryAfterMs: number, release: () => void, refund: () => void }}
   */
  function begin(key) {
    const gate = check(key);
    const running = inFlight.get(key) || 0;
    if (!gate.allowed || running >= MAX_IN_FLIGHT)
      return { allowed: false, retryAfterMs: gate.retryAfterMs || 1000, release: () => {}, refund: () => {} };
    const lastBefore = live(key)?.last ?? 0;
    fail(key);
    const counted = entries.get(key);
    const at = counted.last;
    let refunded = false;
    inFlight.set(key, running + 1);
    let released = false;
    return {
      allowed: true,
      retryAfterMs: 0,
      refund() {
        // the same entry only: a success or an expiry in between already cleared the count
        if (refunded || entries.get(key) !== counted) return;
        refunded = true;
        counted.failures -= 1;
        if (counted.failures <= 0) entries.delete(key);
        else if (counted.last === at) counted.last = lastBefore;
      },
      release() {
        if (released) return;
        released = true;
        const n = (inFlight.get(key) || 1) - 1;
        if (n > 0) inFlight.set(key, n);
        else inFlight.delete(key);
      },
    };
  }

  return {
    keyOf,
    begin,
    check,
    fail,
    succeed,
    clearAccount,
    size: () => entries.size,
    inFlight: (key) => inFlight.get(key) || 0,
  };
}

module.exports = { createLoginThrottle, FREE_FAILURES, MAX_DELAY_MS, MAX_IN_FLIGHT };
