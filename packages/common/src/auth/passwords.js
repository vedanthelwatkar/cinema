'use strict';
// bcrypt hashing + password policy (tenancy-and-security.md → Authentication).
const bcrypt = require('bcryptjs');
const { isCommonPassword } = require('./commonPasswords');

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
  return bcrypt.hash(password, cost);
}

function verifyPassword(password, hash) {
  return bcrypt.compare(password, hash);
}

// A real hash of a random value at the configured cost, so an unknown account costs the same
// bcrypt work as a wrong password (no timing difference → no user enumeration).
const dummyHashes = new Map();
function dummyHash(cost) {
  if (!dummyHashes.has(cost)) {
    dummyHashes.set(cost, bcrypt.hashSync(`dummy-${Math.random()}-${Date.now()}`, cost));
  }
  return dummyHashes.get(cost);
}

module.exports = { passwordProblems, hashPassword, verifyPassword, dummyHash, MIN_LENGTH, MAX_BYTES };
