'use strict';
// Setting and checking staff passwords (docs/tenancy-and-security.md → Authentication, D95).
// Every way to set one (create user, set by an admin, first tenant admin, change your own) uses
// hashNewPassword and newPasswordValues or system.changeOwnPassword, so they behave the same.
// A password is never logged, audited, returned or put in an error.
const system = require('@cbp/db/system');
const { literal } = require('@cbp/db');
const { passwordProblems, hashPassword, verifyPassword } = require('@cbp/common/auth/passwords');
const { ValidationError } = require('@cbp/common/errors');
const { reportLock } = require('./accountLock');

/** 400 on `path` when the password breaks the policy. */
function assertPasswordPolicy(password, { email, path }) {
  const problems = passwordProblems(password, { email });
  if (problems.length)
    throw new ValidationError(
      'Password does not meet the policy.',
      problems.map((message) => ({ path, message, type: 'password.policy' })),
    );
}

/**
 * Policy check, then the bcrypt hash. Call it before opening the transaction that stores the
 * hash: hashing takes a while, and a full pool (503 SERVICE_BUSY) must change nothing.
 */
async function hashNewPassword(password, { email, path, cost }) {
  assertPasswordPolicy(password, { email, path });
  return hashPassword(password, cost);
}

/** User columns for a password set by an admin: old access tokens die, the login lock is cleared. */
const newPasswordValues = (hash) => ({
  PasswordHash: hash,
  PasswordChangedAtUtc: new Date(),
  TokenVersion: literal('TokenVersion + 1'),
  FailedLoginCount: 0,
  FailedWindowStartUtc: null,
  LockedUntilUtc: null,
});

const refuse = (message) =>
  new ValidationError('Request validation failed.', [
    { path: 'body.currentPassword', message, type: 'password.current' },
  ]);

/**
 * The signed-in user's current password, needed to change their own email (A2.1) or password.
 * Counted, locked and audited like a login (system.beginLoginAttempt). Run it outside the
 * change's transaction, so a wrong guess stays counted although the change is refused.
 */
async function assertCurrentPassword(ctx, { password, passwordHash, cost, what }) {
  if (!password) throw refuse(`is required to change your own ${what}`);
  const who = { userId: ctx.userId, tenantId: ctx.tenantId };
  const attempt = await system.beginLoginAttempt(who);
  // null is never a match but costs the same bcrypt work.
  const ok = await verifyPassword(password, attempt.allowed ? passwordHash : null, cost);
  if (!ok || !attempt.allowed) {
    // Same trail as a refused login: this is a password guess too.
    const from = { ...who, ip: ctx.ip, requestId: ctx.requestId };
    if (attempt.lockedNow) await reportLock(attempt, from);
    await system.recordAuthAudit({
      ...from,
      action: 'LOGIN_FAILED',
      details: { reason: attempt.allowed ? 'bad_current_password' : 'locked' },
    });
    throw refuse('is not your current password');
  }
  // Right password: end the failure window, as a login would (the check counted an attempt).
  await system.clearLoginFailures(who);
}

module.exports = {
  assertPasswordPolicy,
  hashNewPassword,
  newPasswordValues,
  assertCurrentPassword,
  wrongCurrentPassword: () => refuse('is not your current password'),
};
