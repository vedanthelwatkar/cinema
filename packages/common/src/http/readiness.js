'use strict';
// GET /health/ready: does the database answer? The route is public and in front of every limit, so
// asking often must cost nothing: at most one query is open, however slow, and its answer is
// shared and kept for a moment.
const { getSequelize, QueryTypes } = require('@cbp/db');

const pingDatabase = () => getSequelize().query('SELECT 1 AS ok', { type: QueryTypes.SELECT });

/** @param {{ ping?: () => Promise<any>, timeoutMs?: number, cacheMs?: number, now?: () => number }} [opts] tests only */
function createReadiness({ ping = pingDatabase, timeoutMs = 2000, cacheMs = 2000, now = Date.now } = {}) {
  let query = null;
  let check = null;
  let last = { ok: false, until: 0 };

  function ask() {
    query ??= Promise.resolve()
      .then(ping)
      .then(
        () => true,
        () => false,
      )
      .finally(() => (query = null));
    let timer;
    const late = new Promise((resolve) => (timer = setTimeout(resolve, timeoutMs, false)));
    return Promise.race([query, late]).finally(() => clearTimeout(timer));
  }

  /** @returns {Promise<boolean>} */
  return function isReady() {
    if (now() < last.until) return Promise.resolve(last.ok);
    check ??= ask().then((ok) => {
      last = { ok, until: now() + cacheMs };
      check = null;
      return ok;
    });
    return check;
  };
}

module.exports = { createReadiness };
