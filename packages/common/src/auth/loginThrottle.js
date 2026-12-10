'use strict';
// A2.2 / A9: per (account, IP) progressive delay, in memory (D8: no Redis; per process).
// The first FREE_FAILURES failures from one IP for one account cost nothing; after that each
// attempt must wait 1 s, 2 s, 4 s … (at most MAX_DELAY) after the previous failure. One IP can
// therefore make only ~15 guesses per 15 minutes at an account: far below the account-wide
// lock (LOCKOUT_THRESHOLD in @cbp/db/system), so a single attacker can't keep a real user
// locked out, while a distributed attack still hits the account lock.
const { createHash } = require('node:crypto');
const { ipKeyGenerator } = require('express-rate-limit');

const FREE_FAILURES = 5;
const WINDOW_MS = 15 * 60 * 1000;
const MAX_DELAY_MS = 15 * 60 * 1000;

/**
 * @param {object} [opts]
 * @param {number} [opts.maxKeys] memory bound: the oldest entries are dropped past it
 * @param {() => number} [opts.now] clock (tests)
 */
function createLoginThrottle({ maxKeys = 50000, now = Date.now } = {}) {
  /** key → { failures, first, last } */
  const entries = new Map();

  // An IPv6 client is keyed by its /56 like the rate limiters (ipKeyGenerator): rotating
  // addresses inside one allocation doesn't buy fresh free failures.
  const keyOf = (email, ip) =>
    `${createHash('sha256').update(String(email).toLowerCase()).digest('hex')}|${ip ? ipKeyGenerator(ip) : '?'}`;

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

  return { keyOf, check, fail, succeed, size: () => entries.size };
}

module.exports = { createLoginThrottle, FREE_FAILURES, MAX_DELAY_MS };
