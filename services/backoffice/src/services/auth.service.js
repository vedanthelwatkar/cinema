'use strict';
const { isTenantWide } = require('./tenantWide');
// Staff authentication (docs/tenancy-and-security.md → Authentication). Pre-tenant lookups go
// through @cbp/db/system (D13); nothing here takes a tenant id from the request.
const { randomUUID } = require('node:crypto');
const system = require('@cbp/db/system');
const { withoutRequestSignal } = require('@cbp/db');
const {
  passwordProblems,
  hashPassword,
  verifyPassword,
  dummyHash,
  hashCost,
} = require('@cbp/common/auth/passwords');
const { newOpaqueToken, sha256 } = require('@cbp/common/auth/tokens');
const { buildResetLink, RESET_TTL_MINUTES } = require('./resetLinks');
const { createLoginThrottle } = require('@cbp/common/auth/loginThrottle');
const {
  UnauthenticatedError,
  ForbiddenError,
  ValidationError,
  AppError,
  CODES,
} = require('@cbp/common/errors');
const { logger } = require('@cbp/common/logger');
const { PRINCIPAL_TYPES, USER_STATUS, TENANT_STATUS } = require('@cbp/common/constants');

const INVALID_LOGIN = 'Invalid email or password.';
const MAX_PENDING_RESETS = 100;

/** The attempt that locks an account is logged (as an error when it repeats) and audited (A2.2). */
async function reportLock({ repeated }, { userId, tenantId, ip, requestId }) {
  // An account lock is either a real user forgetting or an attack from many addresses.
  const log = repeated ? logger.error : logger.warn;
  log.call(logger, repeated ? 'account locked again within 24 h' : 'account locked', {
    userId,
    tenantId,
    requestId,
  });
  await system.recordAuthAudit({
    tenantId,
    userId,
    action: 'ACCOUNT_LOCKED',
    details: { repeated },
    ip,
    requestId,
  });
}

/**
 * @param {object} deps
 * @param {{ signAccess: Function }} deps.tokens
 * @param {object} [deps.throttle] per (account, IP) login delay (A2.2); tests pass their own
 * @param {object} deps.env validated env (BCRYPT_COST, REFRESH_TOKEN_TTL_SECONDS,
 *   REFRESH_FAMILY_MAX_AGE_SECONDS, ADMIN_APP_URL, NODE_ENV)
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
    try {
      return await attemptLogin({ email, password }, meta, throttleKey, gate);
    } finally {
      gate.release();
    }
  }

  async function attemptLogin({ email, password }, meta, throttleKey, gate) {
    const user = await system.findStaffForLogin(email);
    // A9: the attempt is counted before the password is checked (unknown accounts run the same
    // kind of transaction, A2.10). A throttled IP doesn't count against the account.
    const attempt = gate.allowed
      ? await system.beginLoginAttempt({
          userId: user ? user.Id : null,
          tenantId: user ? user.TenantId : null,
        })
      : { allowed: false, lockedNow: false, repeated: false };
    // Always do the bcrypt work, so unknown, locked and throttled accounts and over-long passwords
    // (refused by verifyPassword) take as long as wrong passwords.
    const usable = user && gate.allowed && attempt.allowed;
    const hash = usable ? user.PasswordHash : await dummyHash(env.BCRYPT_COST);
    // A 503 SERVICE_BUSY from a full hash pool still costs the attempt: `begin` counted it, so a
    // busy pool doesn't make guesses free.
    const verified = await verifyPassword(password, hash, env.BCRYPT_COST);
    const ok = verified && usable;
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
      // Already counted by `begin`; a throttled retry was not counted (it would double the wait
      // for everyone behind the same address).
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
    if (!gate.allowed) await refuse('throttled');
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
      // or the password was reset. No session is created.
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
    // A15: deactivated meanwhile is not theft; neither is a logout or reset that got there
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

  async function issueReset(email, meta) {
    const user = await system.findUserForPasswordReset(email);
    if (
      !user ||
      user.Status !== USER_STATUS.ACTIVE ||
      (user.TenantId !== null && user.TenantStatus !== TENANT_STATUS.ACTIVE)
    )
      return;
    const link = buildResetLink(env, { name: user.Name, templateKey: 'PASSWORD_RESET' });
    const queued = await system.createPasswordReset({
      userId: user.Id,
      tenantId: user.TenantId,
      tokenHash: link.tokenHash,
      ttlMinutes: link.ttlMinutes,
      to: user.Email,
      payloadJson: link.payloadJson,
    });
    if (queued && env.NODE_ENV === 'development') {
      // D18: no email worker until Week 5. Development only.
      logger.debug('password reset link (development only)', { link: link.url, requestId: meta.requestId });
    }
  }

  /**
   * Always the same answer, returned before any account-dependent work runs, so neither the
   * body nor the response time tells whether the account exists. Errors are logged only.
   */
  // A55: the work after the 202 is tracked: at most MAX_PENDING_RESETS at once (more are dropped
  // with a warning; the answer is the same either way), and shutdown waits for them (drain).
  // It runs without the request's signal (A5.2): the client has its answer and may be gone.
  const pending = new Set();
  async function forgotPassword({ email }, meta) {
    if (pending.size >= MAX_PENDING_RESETS) {
      logger.warn('forgot-password dropped: too many pending', { requestId: meta.requestId });
    } else {
      const job = withoutRequestSignal(() => issueReset(email, meta))
        .catch((err) => logger.error('forgot-password processing failed', { err, requestId: meta.requestId }))
        .finally(() => pending.delete(job));
      pending.add(job);
    }
    return { message: 'If the account exists, a reset link has been sent.' };
  }

  /** Wait for queued forgot-password work (graceful shutdown, before the pool closes). */
  async function drain() {
    await Promise.allSettled([...pending]);
  }

  async function resetPassword({ token, newPassword }, meta) {
    const tokenHash = sha256(token);
    const holder = await system.findPasswordResetUser(tokenHash);
    if (!holder)
      throw new AppError(400, CODES.INVALID_RESET_TOKEN, 'This reset link is invalid or has expired.');
    const problems = passwordProblems(newPassword, { email: holder.email });
    if (problems.length) {
      throw new ValidationError(
        'Password does not meet the policy.',
        problems.map((message) => ({ path: 'body.newPassword', message, type: 'password.policy' })),
      );
    }
    const hash = await hashPassword(newPassword, env.BCRYPT_COST);
    const result = await system.consumePasswordReset({
      tokenHash,
      tenantId: holder.tenantId,
      newPasswordHash: hash,
      audit: { ip: meta.ip, requestId: meta.requestId },
    });
    if (!result)
      throw new AppError(400, CODES.INVALID_RESET_TOKEN, 'This reset link is invalid or has expired.');
    return { message: 'Password updated. Sign in again on every device.' };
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

  return {
    login,
    refresh,
    logout,
    forgotPassword,
    resetPassword,
    me,
    drain,
    pendingResets: () => pending.size,
  };
}

module.exports = { createAuthService, reportLock, RESET_TTL_MINUTES, MAX_PENDING_RESETS };
