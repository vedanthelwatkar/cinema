'use strict';
// D13: every lookup that runs BEFORE the tenant is known (or for platform rows with NULL
// TenantId) lives here, as named functions. Each runs through withSystemContext(reason, …),
// which sets the RLS Bypass key and logs the reason, and selects only the columns it needs.
// Nothing else may use Bypass except /platform/* handlers and background jobs.
const { QueryTypes } = require('sequelize');
const { withSystemContext } = require('./context');
const state = require('./state');

const LOCKOUT_THRESHOLD = 10;
const LOCKOUT_WINDOW_MINUTES = 15;
const LOCKOUT_MINUTES = 15;

const select = (sql, replacements) => state.sequelize().query(sql, { replacements, type: QueryTypes.SELECT });
const update = async (sql, replacements) => {
  const [, rowCount] = await state.sequelize().query(sql, { replacements, type: QueryTypes.UPDATE });
  return rowCount;
};

// ---- staff login -----------------------------------------------------------------------------

/** Staff row for login by email (platform-wide unique, D13). null if unknown. */
function findStaffForLogin(email) {
  return withSystemContext('auth:login-lookup', async () => {
    const [row] = await select(
      `SELECT u.Id, u.TenantId, u.Email, u.Name, u.PasswordHash, u.Status, u.IsPlatformAdmin,
              u.LockedUntilUtc, CASE WHEN u.LockedUntilUtc > SYSUTCDATETIME() THEN 1 ELSE 0 END AS IsLocked,
              t.Status AS TenantStatus
         FROM dbo.[User] u
         LEFT JOIN dbo.Tenant t ON t.Id = u.TenantId
        WHERE u.Email = :email`,
      { email },
    );
    return row || null;
  });
}

/**
 * One conditional UPDATE (no read-then-write): count the failure inside a rolling 15-minute
 * window and lock for 15 minutes on the 10th. Returns { locked }.
 */
function recordLoginFailure(userId) {
  return withSystemContext('auth:login-failure', async () => {
    const [row] = await select(
      `UPDATE dbo.[User]
          SET FailedLoginCount = CASE WHEN FailedWindowStartUtc IS NULL
                                        OR FailedWindowStartUtc <= DATEADD(MINUTE, -:window, SYSUTCDATETIME())
                                      THEN 1 ELSE FailedLoginCount + 1 END,
              FailedWindowStartUtc = CASE WHEN FailedWindowStartUtc IS NULL
                                            OR FailedWindowStartUtc <= DATEADD(MINUTE, -:window, SYSUTCDATETIME())
                                          THEN SYSUTCDATETIME() ELSE FailedWindowStartUtc END,
              LockedUntilUtc = CASE WHEN (CASE WHEN FailedWindowStartUtc IS NULL
                                                 OR FailedWindowStartUtc <= DATEADD(MINUTE, -:window, SYSUTCDATETIME())
                                               THEN 1 ELSE FailedLoginCount + 1 END) >= :threshold
                                    THEN DATEADD(MINUTE, :lockMinutes, SYSUTCDATETIME())
                                    ELSE LockedUntilUtc END
       OUTPUT CASE WHEN INSERTED.LockedUntilUtc > SYSUTCDATETIME() THEN 1 ELSE 0 END AS locked
        WHERE Id = :userId`,
      { userId, window: LOCKOUT_WINDOW_MINUTES, threshold: LOCKOUT_THRESHOLD, lockMinutes: LOCKOUT_MINUTES },
    );
    return { locked: Boolean(row && row.locked) };
  });
}

/** Reset counters and stamp the login, only if the account is not (or no longer) locked. */
function recordLoginSuccess(userId) {
  return withSystemContext('auth:login-success', async () => {
    const n = await update(
      `UPDATE dbo.[User]
          SET FailedLoginCount = 0, FailedWindowStartUtc = NULL, LockedUntilUtc = NULL,
              LastLoginAtUtc = SYSUTCDATETIME()
        WHERE Id = :userId AND (LockedUntilUtc IS NULL OR LockedUntilUtc <= SYSUTCDATETIME())`,
      { userId },
    );
    return n === 1;
  });
}

// ---- refresh tokens --------------------------------------------------------------------------

function insertRefreshToken({ tenantId, userId, tokenHash, familyId, ttlSeconds }) {
  return withSystemContext('auth:refresh-issue', async () => {
    const [row] = await select(
      `INSERT INTO dbo.RefreshToken (TenantId, UserId, TokenHash, FamilyId, ExpiresAtUtc)
       OUTPUT INSERTED.Id AS id
       VALUES (:tenantId, :userId, :tokenHash, :familyId, DATEADD(SECOND, :ttl, SYSUTCDATETIME()))`,
      { tenantId, userId, tokenHash, familyId, ttl: ttlSeconds },
    );
    return row.id;
  });
}

/** Refresh token by hash, with what's needed to re-issue an access token. */
function findRefreshToken(tokenHash) {
  return withSystemContext('auth:refresh-lookup', async () => {
    const [row] = await select(
      `SELECT r.Id, r.TenantId, r.UserId, r.FamilyId, r.RevokedReason,
              CASE WHEN r.RevokedAtUtc IS NULL THEN 0 ELSE 1 END AS IsRevoked,
              CASE WHEN r.ExpiresAtUtc <= SYSUTCDATETIME() THEN 1 ELSE 0 END AS IsExpired,
              u.Status AS UserStatus, u.TenantId AS UserTenantId, u.IsPlatformAdmin,
              t.Status AS TenantStatus
         FROM dbo.RefreshToken r
         JOIN dbo.[User] u ON u.Id = r.UserId
         LEFT JOIN dbo.Tenant t ON t.Id = u.TenantId
        WHERE r.TokenHash = :tokenHash`,
      { tokenHash },
    );
    return row || null;
  });
}

class RotationRaceError extends Error {}

/**
 * Rotate: insert the successor and compare-and-set the old token to ROTATED in one transaction.
 * Returns the new id, or null when the old token was already used/revoked/expired (reuse).
 */
async function rotateRefreshToken({ oldId, tenantId, userId, familyId, newTokenHash, ttlSeconds }) {
  try {
    return await withSystemContext('auth:refresh-rotate', async () => {
      const [row] = await select(
        `INSERT INTO dbo.RefreshToken (TenantId, UserId, TokenHash, FamilyId, ExpiresAtUtc)
         OUTPUT INSERTED.Id AS id
         VALUES (:tenantId, :userId, :tokenHash, :familyId, DATEADD(SECOND, :ttl, SYSUTCDATETIME()))`,
        { tenantId, userId, tokenHash: newTokenHash, familyId, ttl: ttlSeconds },
      );
      const n = await update(
        `UPDATE dbo.RefreshToken
            SET RevokedAtUtc = SYSUTCDATETIME(), RevokedReason = 'ROTATED', ReplacedById = :newId
          WHERE Id = :oldId AND RevokedAtUtc IS NULL AND ExpiresAtUtc > SYSUTCDATETIME()`,
        { oldId, newId: row.id },
      );
      if (n !== 1) throw new RotationRaceError();
      return row.id;
    });
  } catch (err) {
    if (err instanceof RotationRaceError) return null;
    throw err;
  }
}

/** Reuse detected: revoke every live token in the family. Returns how many were revoked. */
function revokeRefreshFamily(familyId, reason = 'REUSE') {
  return withSystemContext('auth:refresh-revoke-family', () =>
    update(
      `UPDATE dbo.RefreshToken SET RevokedAtUtc = SYSUTCDATETIME(), RevokedReason = :reason
        WHERE FamilyId = :familyId AND RevokedAtUtc IS NULL`,
      { familyId, reason },
    ),
  );
}

/** Logout: revoke one token if still live. */
function revokeRefreshToken(tokenHash, reason = 'LOGOUT') {
  return withSystemContext('auth:refresh-revoke', () =>
    update(
      `UPDATE dbo.RefreshToken SET RevokedAtUtc = SYSUTCDATETIME(), RevokedReason = :reason
        WHERE TokenHash = :tokenHash AND RevokedAtUtc IS NULL`,
      { tokenHash, reason },
    ),
  );
}

// ---- password reset --------------------------------------------------------------------------

/** User for forgot-password, by email. null if unknown. */
function findUserForPasswordReset(email) {
  return withSystemContext('auth:reset-lookup', async () => {
    const [row] = await select(
      `SELECT u.Id, u.TenantId, u.Email, u.Name, u.Status, t.Status AS TenantStatus
         FROM dbo.[User] u LEFT JOIN dbo.Tenant t ON t.Id = u.TenantId
        WHERE u.Email = :email`,
      { email },
    );
    return row || null;
  });
}

/** Store a hashed single-use reset token and queue the email (D18) in one transaction. */
function createPasswordReset({ userId, tenantId, tokenHash, ttlMinutes, to, payload }) {
  return withSystemContext('auth:reset-create', async () => {
    await select(
      `INSERT INTO dbo.PasswordResetToken (TenantId, UserId, TokenHash, ExpiresAtUtc)
       OUTPUT INSERTED.Id AS id
       VALUES (:tenantId, :userId, :tokenHash, DATEADD(MINUTE, :ttl, SYSUTCDATETIME()))`,
      { tenantId, userId, tokenHash, ttl: ttlMinutes },
    );
    await select(
      `INSERT INTO dbo.EmailOutbox (TenantId, [To], TemplateKey, PayloadJson)
       OUTPUT INSERTED.Id AS id
       VALUES (:tenantId, :to, 'PASSWORD_RESET', :payload)`,
      { tenantId, to, payload: JSON.stringify(payload) },
    );
  });
}

/**
 * Consume a reset token (compare-and-set: unused + unexpired), set the new password hash,
 * clear lockout and revoke every refresh token of the user — one transaction.
 * Returns { userId, tenantId } or null when the token is invalid/used/expired.
 */
function consumePasswordReset({ tokenHash, newPasswordHash }) {
  return withSystemContext('auth:reset-consume', async () => {
    const [tok] = await select(
      `UPDATE dbo.PasswordResetToken SET UsedAtUtc = SYSUTCDATETIME()
       OUTPUT INSERTED.UserId AS userId, INSERTED.TenantId AS tenantId
        WHERE TokenHash = :tokenHash AND UsedAtUtc IS NULL AND ExpiresAtUtc > SYSUTCDATETIME()`,
      { tokenHash },
    );
    if (!tok) return null;
    await update(
      `UPDATE dbo.[User]
          SET PasswordHash = :hash, PasswordChangedAtUtc = SYSUTCDATETIME(), FailedLoginCount = 0,
              FailedWindowStartUtc = NULL, LockedUntilUtc = NULL, UpdatedAtUtc = SYSUTCDATETIME(), UpdatedBy = Id
        WHERE Id = :userId`,
      { hash: newPasswordHash, userId: tok.userId },
    );
    await update(
      `UPDATE dbo.RefreshToken SET RevokedAtUtc = SYSUTCDATETIME(), RevokedReason = 'PASSWORD_RESET'
        WHERE UserId = :userId AND RevokedAtUtc IS NULL`,
      { userId: tok.userId },
    );
    // Other outstanding reset links for this user become useless too.
    await update(
      `UPDATE dbo.PasswordResetToken SET UsedAtUtc = SYSUTCDATETIME()
        WHERE UserId = :userId AND UsedAtUtc IS NULL`,
      { userId: tok.userId },
    );
    return { userId: tok.userId, tenantId: tok.tenantId };
  });
}

// ---- principals & tenants --------------------------------------------------------------------

/** Platform admin principal (TenantId NULL rows are only visible under Bypass). */
function loadPlatformAdmin(userId) {
  return withSystemContext('auth:platform-principal', async () => {
    const [row] = await select(
      `SELECT Id, Email, Name, Status, PasswordChangedAtUtc
         FROM dbo.[User] WHERE Id = :userId AND TenantId IS NULL AND IsPlatformAdmin = 1`,
      { userId },
    );
    return row || null;
  });
}

/** Customer app: request host → tenant (Week 5). null if the host is unknown or suspended. */
function resolveTenantByHost(host) {
  return withSystemContext('tenant:resolve-host', async () => {
    const [row] = await select(
      `SELECT d.TenantId FROM dbo.TenantDomain d JOIN dbo.Tenant t ON t.Id = d.TenantId
        WHERE d.Host = :host AND t.Status = 'ACTIVE'`,
      { host },
    );
    return row ? row.TenantId : null;
  });
}

/** Audit row for pre-tenant auth events (login success/failure, token reuse). */
function recordAuthAudit({
  tenantId = null,
  userId = null,
  action,
  entityId = null,
  details = null,
  ip,
  requestId,
}) {
  return withSystemContext('auth:audit', async () => {
    await select(
      `INSERT INTO dbo.AuditLog (TenantId, UserId, Action, Entity, EntityId, AfterJson, Ip, RequestId)
       OUTPUT INSERTED.Id AS id
       VALUES (:tenantId, :userId, :action, 'Auth', :entityId, :details, :ip, :requestId)`,
      {
        tenantId,
        userId,
        action,
        entityId: entityId === null ? null : String(entityId),
        details: details ? JSON.stringify(details) : null,
        ip: ip ? String(ip).slice(0, 45) : null,
        requestId: requestId ? String(requestId).slice(0, 64) : null,
      },
    );
  });
}

module.exports = {
  LOCKOUT_THRESHOLD,
  LOCKOUT_WINDOW_MINUTES,
  LOCKOUT_MINUTES,
  findStaffForLogin,
  recordLoginFailure,
  recordLoginSuccess,
  insertRefreshToken,
  findRefreshToken,
  rotateRefreshToken,
  revokeRefreshFamily,
  revokeRefreshToken,
  findUserForPasswordReset,
  createPasswordReset,
  consumePasswordReset,
  loadPlatformAdmin,
  resolveTenantByHost,
  recordAuthAudit,
};
