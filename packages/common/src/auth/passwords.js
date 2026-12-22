'use strict';
// bcrypt hashing + password policy (tenancy-and-security.md → Authentication). The bcrypt work
// runs on a worker-thread pool (hashPool.js, A42), never on the main event loop.
const { randomBytes } = require('node:crypto');
const { isCommonPassword } = require('./commonPasswords');
const pool = require('./hashPool');

const MIN_LENGTH = 10;
const MAX_BYTES = 72; // bcrypt ignores bytes beyond 72; reject instead of silently truncating

/** Returns a list of policy violations (empty = OK). */
function passwordProblems(password, { email } = {}) {
  const problems = [];
  if (typeof password !== 'string') return ['Password is required.'];
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(password)) problems.push('Password must not contain control characters.');
  if ([...password.trim()].length < MIN_LENGTH)
    problems.push(`Password must have at least ${MIN_LENGTH} characters other than leading/trailing spaces.`);
  if (Buffer.byteLength(password, 'utf8') > MAX_BYTES)
    problems.push(`Password must be at most ${MAX_BYTES} bytes.`);
  if (isCommonPassword(password)) problems.push('Password is too common.');
  if (email && password.trim().toLowerCase() === String(email).trim().toLowerCase())
    problems.push('Password must not equal the email.');
  return problems;
}

function hashPassword(password, cost) {
  return pool.hashOnPool(password, cost);
}

const BCRYPT = /^\$2[aby]\$(\d{2})\$[./A-Za-z0-9]{53}$/;
/** The cost a stored bcrypt hash was made with, or null for anything else (A2.10). */
function hashCost(hash) {
  const m = BCRYPT.exec(String(hash || ''));
  return m ? Number(m[1]) : null;
}

/**
 * Stored instead of a hash for an invited user who hasn't set a password yet (A42): nobody knows
 * a password for it, and it costs nothing to create. verifyPassword never accepts it.
 */
const INVITED_SENTINEL = '!INVITED';

// A real hash of a random value at the configured cost, made once per cost on the pool, so an
// unknown account costs the same bcrypt work as a wrong password (no timing difference → no
// user enumeration).
const dummyHashes = new Map();
function dummyHash(cost) {
  if (!dummyHashes.has(cost)) {
    const made = pool.hashOnPool(randomBytes(24).toString('base64url'), cost);
    made.catch(() => dummyHashes.delete(cost)); // a failed attempt is retried next time
    dummyHashes.set(cost, made);
  }
  return dummyHashes.get(cost);
}

/**
 * Compare a password with a stored hash. A value that isn't a bcrypt hash (the invite sentinel)
 * is never a match, and neither is a password over MAX_BYTES (bcrypt would ignore the rest and let
 * "<real 72 bytes>+anything" in); both still cost the same work as a real compare.
 * @param {string} password
 * @param {string} hash
 * @param {number} [cost] the configured cost, for the stand-in compare
 */
async function verifyPassword(password, hash, cost = 12) {
  if (hashCost(hash) === null || Buffer.byteLength(password, 'utf8') > MAX_BYTES) {
    await pool.compareOnPool(password, await dummyHash(cost));
    return false;
  }
  return pool.compareOnPool(password, hash);
}

module.exports = {
  passwordProblems,
  hashPassword,
  verifyPassword,
  dummyHash,
  hashCost,
  INVITED_SENTINEL,
  MIN_LENGTH,
  MAX_BYTES,
};
