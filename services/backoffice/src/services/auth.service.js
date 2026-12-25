'use strict';
const { isTenantWide } = require('./tenantWide');
// Staff authentication (docs/tenancy-and-security.md → Authentication). Pre-tenant lookups go
// through @cbp/db/system (D13); nothing here takes a tenant id from the request.
const { randomUUID } = require('node:crypto');
const system = require('@cbp/db/system');
const { hashPassword, verifyPassword, dummyHash, hashCost } = require('@cbp/common/auth/passwords');
const { newOpaqueToken, sha256 } = require('@cbp/common/auth/tokens');
const { reportLock } = require('./accountLock');
const { assertPasswordPolicy, hashNewPassword, assertCurrentPassword } = require('./passwords');
const { createLoginThrottle } = require('@cbp/common/auth/loginThrottle');
const { logger } = require('@cbp/common/logger');
const {
  AppError,
  UnauthenticatedError,
  ForbiddenError,
  RateLimitedError,
  ValidationError,
  CODES,
} = require('@cbp/common/errors');
const { PRINCIPAL_TYPES, USER_STATUS, TENANT_STATUS } = require('@cbp/common/constants');

const INVALID_LOGIN = 'Invalid email or password.';

/**
 * @param {object} deps
 * @param {{ signAccess: Function }} deps.tokens
 * @param {object} [deps.throttle] per (account, IP) login delay (A2.2); tests pass their own
 * @param {object} deps.env validated env (BCRYPT_COST, REFRESH_TOKEN_TTL_SECONDS,
 *   REFRESH_FAMILY_MAX_AGE_SECONDS)
 */
function createAuthService({ tokens, env, throttle = createLoginThrottle() }) {
  const refreshTtl = env.REFRESH_TOKEN_TTL_SECONDS;
  const familyMaxAge = env.REFRESH_FAMILY_MAX_AGE_SECONDS;
  const reuseGrace = env.REFRESH_REUSE_GRACE_SECONDS || 0;

  function issueAccess(user, tokenVersion) {
    return tokens.signAccess({
      userId: user.Id,
      tenantId: user.TenantId === undefined ? null : user.TenantId,
      typ: PRINCIPAL_TYPES.STAFF,
      aud: PRINCIPAL_TYPES.STAFF,
      tokenVersion,
    });
  }

  async function login({ email, password }, meta) {
    // A2.2 / F4: one IP gets a few free attempts per account, then a doubling delay (in memory).
    // `begin` counts this attempt as a failure now, before the first await, so parallel attempts
    // see each other; at most a few run at once per (account, IP). Success clears the count.
    const throttleKey = throttle.keyOf(email, meta.ip);
    const gate = throttle.begin(throttleKey);
    // N4: refused before any database or bcrypt work, and said plainly. The delay is kept per email
    // as typed and address, whether or not such an account exists, so 429 tells nothing about it.
    if (!gate.allowed) {
      logger.warn('login throttled', { ip: meta.ip, requestId: meta.requestId });
      const seconds = Math.ceil(gate.retryAfterMs / 1000);
      throw new RateLimitedError('Too many sign-in attempts. Wait a little and try again.', seconds);
    }
    const progress = { judged: false };
    try {
      return await attemptLogin({ email, password }, meta, throttleKey, progress);
    } catch (err) {
      // N4: our own failure before the password was judged (database down, request out of time or
      // dropped) isn't the caller's. Any other AppError is a decision, and a full hash pool's 503
      // still counts: guesses never become free.
      const ours =
        !(err instanceof AppError) ||
        err.code === CODES.CLIENT_CLOSED ||
        (err.code === CODES.SERVICE_BUSY && err.details?.reason === 'DEADLINE');
      if (!progress.judged && ours) gate.refund();
      throw err;
    } finally {
      gate.release();
    }
  }

  async function attemptLogin({ email, password }, meta, throttleKey, progress) {
    const user = await system.findStaffForLogin(email);
    // A9: the attempt is counted before the password is checked (unknown accounts run the same
    // kind of transaction, A2.10).
    const attempt = await system.beginLoginAttempt({
      userId: user ? user.Id : null,
      tenantId: user ? user.TenantId : null,
    });
    // Always do the bcrypt work, so unknown and locked accounts and over-long passwords (refused by
    // verifyPassword) take as long as wrong passwords.
    const usable = user && attempt.allowed;
    const hash = usable ? user.PasswordHash : await dummyHash(env.BCRYPT_COST);
    // A 503 SERVICE_BUSY from a full hash pool still costs the attempt: `begin` counted it, so a
    // busy pool doesn't make guesses free.
    const verified = await verifyPassword(password, hash, env.BCRYPT_COST);
    const ok = verified && usable;
    progress.judged = !ok; // a wrong password stays counted even if recording it fails
    const audit = (action, details) =>
      system.recordAuthAudit({
        tenantId: user ? user.TenantId : null,
        userId: user ? user.Id : null,
        action,
        details,
        ip: meta.ip,
        requestId: meta.requestId,
      });
    const refuse = async (reason) => {
      await audit('LOGIN_FAILED', { reason });
      throw new UnauthenticatedError(INVALID_LOGIN);
    };

    if (attempt.lockedNow)
      await reportLock(attempt, {
        userId: user.Id,
        tenantId: user.TenantId,
        ip: meta.ip,
        requestId: meta.requestId,
      });
    if (!user) await refuse('unknown_account');
    if (!attempt.allowed) await refuse('locked');
    if (!ok) await refuse('bad_password');
    if (
      user.Status !== USER_STATUS.ACTIVE ||
      (!user.IsPlatformAdmin && user.TenantStatus !== TENANT_STATUS.ACTIVE)
    ) {
      // Same 401 as a wrong password: a distinct answer would confirm the password is right.
      await audit('LOGIN_FAILED', { reason: 'inactive' });
      throw new UnauthenticatedError(INVALID_LOGIN);
    }

    const refresh = newOpaqueToken();
    // A2.10: a hash made at another cost is replaced by one at the configured cost, in the same
    // compare-and-set that starts the session.
    const newPasswordHash =
      hashCost(user.PasswordHash) === env.BCRYPT_COST ? null : await hashPassword(password, env.BCRYPT_COST);
    const completed = await system.completeLogin({
      userId: user.Id,
      tenantId: user.TenantId,
      passwordHashRead: user.PasswordHash,
      newPasswordHash,
      tokenHash: refresh.hash,
      familyId: randomUUID(),
      ttlSeconds: refreshTtl,
      familyMaxAgeSeconds: familyMaxAge,
      audit: { ip: meta.ip, requestId: meta.requestId },
    });
    if (!completed) {
      // Between our read and now: locked by concurrent failures, deactivated (user or tenant),
      // or the password was changed. No session is created.
      await audit('LOGIN_FAILED', { reason: 'changed_concurrently' });
      throw new UnauthenticatedError(INVALID_LOGIN);
    }
    throttle.succeed(throttleKey);
    const access = issueAccess(user, completed.tokenVersion);
    return {
      refreshToken: refresh.raw,
      body: {
        accessToken: access.token,
        tokenType: 'Bearer',
        expiresIn: access.expiresIn,
        user: {
          id: user.Id,
          email: user.Email,
          name: user.Name,
          tenantId: user.TenantId,
          isPlatformAdmin: Boolean(user.IsPlatformAdmin),
        },
      },
    };
  }

  async function refresh(rawToken, meta) {
    if (!rawToken || !/^[0-9a-f]{64}$/.test(rawToken)) throw new UnauthenticatedError();
    const row = await system.findRefreshToken(sha256(rawToken), reuseGrace);
    if (!row) throw new UnauthenticatedError();
    if (row.IsRevoked && !row.IsJustRotated) {
      // An already-rotated token came back later: assume theft, kill the whole family.
      if (row.RevokedReason === 'ROTATED') await revokeForReuse(row, meta);
      throw new UnauthenticatedError();
    }
    if (row.IsExpired) throw new UnauthenticatedError();
    // Hardening: the token's tenant must be the user's (platform admins: both NULL).
    const userTenant = row.UserTenantId === undefined ? row.TenantId : row.UserTenantId;
    if (
      (row.TenantId ?? null) !== (userTenant ?? null) ||
      Boolean(row.IsPlatformAdmin) !== (row.TenantId === null)
    )
      throw new UnauthenticatedError();
    if (
      row.UserStatus !== USER_STATUS.ACTIVE ||
      (!row.IsPlatformAdmin && row.TenantStatus !== TENANT_STATUS.ACTIVE)
    ) {
      throw new ForbiddenError('Account is inactive.', CODES.ACCOUNT_INACTIVE);
    }
    const next = newOpaqueToken();
    const rotated = await system.rotateRefreshToken({
      oldId: row.Id,
      tenantId: row.TenantId,
      userId: row.UserId,
      familyId: row.FamilyId,
      newTokenHash: next.hash,
      ttlSeconds: refreshTtl,
      familyMaxAgeSeconds: familyMaxAge,
      reuseGraceSeconds: reuseGrace,
    });
    // A15: deactivated meanwhile is not theft; neither is a logout or password change that got there
    // first. Only a token that was already rotated (used twice) revokes the family.
    if (rotated.failed === 'INACTIVE')
      throw new ForbiddenError('Account is inactive.', CODES.ACCOUNT_INACTIVE);
    if (rotated.failed === 'REUSE') await revokeForReuse(row, meta);
    if (rotated.failed) throw new UnauthenticatedError();
    const access = issueAccess({ Id: row.UserId, TenantId: row.TenantId }, rotated.tokenVersion);
    return {
      refreshToken: next.raw,
      body: { accessToken: access.token, tokenType: 'Bearer', expiresIn: access.expiresIn },
    };
  }

  function revokeForReuse(row, meta) {
    return system.revokeRefreshFamily({
      familyId: row.FamilyId,
      tenantId: row.TenantId,
      userId: row.UserId,
      reason: 'REUSE',
      audit: { action: 'REFRESH_REUSE_DETECTED', ip: meta.ip, requestId: meta.requestId },
    });
  }

  /** Revokes the cookie's family and the user's access tokens; audited (A35). */
  async function logout(rawToken, meta = {}) {
    if (rawToken && /^[0-9a-f]{64}$/.test(rawToken))
      await system.revokeRefreshToken(sha256(rawToken), 'LOGOUT', {
        action: 'LOGOUT',
        ip: meta.ip,
        requestId: meta.requestId,
      });
  }

  /**
   * Change your own password (tenant staff and platform admins). Every session ends, access
   * tokens included; this one continues on the new tokens in the answer.
   */
  async function changePassword(ctx, { currentPassword, newPassword }) {
    const who = { userId: ctx.userId, tenantId: ctx.tenantId };
    const own = await system.findOwnPassword(who);
    if (!own) throw new UnauthenticatedError();
    const policy = { email: own.email, path: 'body.newPassword' };
    // Before the guess is counted: a weak new password says nothing about the current one.
    assertPasswordPolicy(newPassword, policy);
    if (newPassword === currentPassword)
      throw new ValidationError('Request validation failed.', [
        { path: policy.path, message: 'must differ from your current password', type: 'password.policy' },
      ]);
    await assertCurrentPassword(ctx, {
      password: currentPassword,
      passwordHash: own.passwordHash,
      cost: env.BCRYPT_COST,
      what: 'password',
    });
    const newPasswordHash = await hashNewPassword(newPassword, { ...policy, cost: env.BCRYPT_COST });
    const next = newOpaqueToken();
    const changed = await system.changeOwnPassword({
      ...who,
      passwordHashRead: own.passwordHash,
      tokenVersionRead: own.tokenVersion,
      newPasswordHash,
      tokenHash: next.hash,
      familyId: randomUUID(),
      ttlSeconds: refreshTtl,
      familyMaxAgeSeconds: familyMaxAge,
      audit: { ip: ctx.ip, requestId: ctx.requestId },
    });
    // Signed out, deactivated or given another password since we read the row: this session is over.
    if (!changed) throw new UnauthenticatedError();
    const access = issueAccess({ Id: who.userId, TenantId: who.tenantId }, changed.tokenVersion);
    return {
      refreshToken: next.raw,
      body: { accessToken: access.token, tokenType: 'Bearer', expiresIn: access.expiresIn },
    };
  }

  /** The caller's profile + permissions (for the admin nav). No extra query: authenticate loaded it. */
  function me(ctx, principal) {
    return {
      id: principal.userId,
      email: principal.email,
      name: principal.name,
      tenantId: ctx.tenantId,
      isPlatformAdmin: ctx.isPlatformAdmin,
      roles: ctx.roles,
      permissions: ctx.permissions,
      // F10: false for staff limited to some cinemas; the admin shows tenant-wide fields read-only.
      tenantWide: isTenantWide(ctx),
    };
  }

  return { login, refresh, logout, changePassword, me };
}

module.exports = { createAuthService };
