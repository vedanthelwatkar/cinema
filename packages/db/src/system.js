'use strict';
// R18/A46: string parameters compared with VARCHAR/CHAR key columns are CAST to that type, so the
// lookup is an index seek whatever the database collation (see idempotency.js).
// D13: every lookup that runs BEFORE the tenant is known (or for platform rows with NULL
// TenantId) lives here, as named functions.
//  - Lookups run through withSystemContext(reason, …), which sets the RLS Bypass key and logs
//    the reason, and select only the columns they need.
//  - Writes that follow a lookup run through writeFor(tenantId, …): for a tenant user that is
//    withTransaction({ tenantId }), so the RLS filter AND block predicates apply to the write.
//    Only platform rows (TenantId NULL: platform admins, unknown-account audit) are written under
//    Bypass. Every write statement also filters on TenantId (NULL-safe for platform rows).
// Nothing else may use Bypass except /platform/* handlers and background jobs.
const { QueryTypes } = require('sequelize');
const { withSystemContext, withTransaction } = require('./context');
const state = require('./state');

const LOCKOUT_THRESHOLD = 10;
const LOCKOUT_WINDOW_MINUTES = 15;
const LOCKOUT_MINUTES = 15;

const select = (sql, replacements) => state.sequelize().query(sql, { replacements, type: QueryTypes.SELECT });
const update = async (sql, replacements) => {
  const [, rowCount] = await state.sequelize().query(sql, { replacements, type: QueryTypes.UPDATE });
  return rowCount;
};

const tenantIdOf = (tenantId) => (tenantId === undefined ? null : tenantId);

/** Tenant user → that tenant's RLS transaction; platform row (NULL) → Bypass with a reason. */
function writeFor(tenantId, reason, fn) {
  return tenantIdOf(tenantId) === null ? withSystemContext(reason, fn) : withTransaction({ tenantId }, fn);
}
// Every write below filters with the literal NULL-safe tenant match
//   (TenantId = :tenantId OR (TenantId IS NULL AND :tenantId IS NULL))
// spelled out in each statement: no SQL is assembled from fragments (database.md rule 4).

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
function recordLoginFailure({ userId, tenantId }) {
  return writeFor(tenantId, 'auth:login-failure', async () => {
    const [row] = await select(
      `UPDATE dbo.[User]
          SET FailedLoginCount = CASE WHEN FailedWindowStartUtc IS NULL
                                        OR FailedWindowStartUtc <= DATEADD(MINUTE, 0 - :window, SYSUTCDATETIME())
                                      THEN 1 ELSE FailedLoginCount + 1 END,
              FailedWindowStartUtc = CASE WHEN FailedWindowStartUtc IS NULL
                                            OR FailedWindowStartUtc <= DATEADD(MINUTE, 0 - :window, SYSUTCDATETIME())
                                          THEN SYSUTCDATETIME() ELSE FailedWindowStartUtc END,
              LockedUntilUtc = CASE WHEN (CASE WHEN FailedWindowStartUtc IS NULL
                                                 OR FailedWindowStartUtc <= DATEADD(MINUTE, 0 - :window, SYSUTCDATETIME())
                                               THEN 1 ELSE FailedLoginCount + 1 END) >= :threshold
                                    THEN DATEADD(MINUTE, :lockMinutes, SYSUTCDATETIME())
                                    ELSE LockedUntilUtc END
       OUTPUT CASE WHEN INSERTED.LockedUntilUtc > SYSUTCDATETIME() THEN 1 ELSE 0 END AS locked
        WHERE Id = :userId AND (TenantId = :tenantId OR (TenantId IS NULL AND :tenantId IS NULL))`,
      {
        userId,
        tenantId: tenantIdOf(tenantId),
        window: LOCKOUT_WINDOW_MINUTES,
        threshold: LOCKOUT_THRESHOLD,
        lockMinutes: LOCKOUT_MINUTES,
      },
    );
    return { locked: Boolean(row && row.locked) };
  });
}

/**
 * Finish a successful password check in ONE transaction:
 *   1. compare-and-set the User row: still the password hash we verified, still active, not
 *      locked → reset counters, stamp the login. This takes the User row lock.
 *   2. only then insert the refresh token.
 * A password reset that committed first changes the hash → 0 rows → login refused. A reset that
 * comes second waits on the row lock, and its revoke then sees this token. Returns true/false.
 */
function completeLogin({ userId, tenantId, passwordHashRead, tokenHash, familyId, ttlSeconds }) {
  return writeFor(tenantId, 'auth:login-success', async () => {
    const n = await update(
      `UPDATE dbo.[User]
          SET FailedLoginCount = 0, FailedWindowStartUtc = NULL, LockedUntilUtc = NULL,
              LastLoginAtUtc = SYSUTCDATETIME()
        WHERE Id = :userId AND (TenantId = :tenantId OR (TenantId IS NULL AND :tenantId IS NULL)) AND PasswordHash = :passwordHashRead AND Status = 'ACTIVE'
          AND (LockedUntilUtc IS NULL OR LockedUntilUtc <= SYSUTCDATETIME())`,
      { userId, tenantId: tenantIdOf(tenantId), passwordHashRead },
    );
    if (n !== 1) return false;
    await select(
      `INSERT INTO dbo.RefreshToken (TenantId, UserId, TokenHash, FamilyId, ExpiresAtUtc)
       OUTPUT INSERTED.Id AS id
       VALUES (:tenantId, :userId, :tokenHash, :familyId, DATEADD(SECOND, :ttl, SYSUTCDATETIME()))`,
      { tenantId: tenantIdOf(tenantId), userId, tokenHash, familyId, ttl: ttlSeconds },
    );
    return true;
  });
}

// ---- refresh tokens --------------------------------------------------------------------------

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
          AND (u.TenantId = r.TenantId OR (u.TenantId IS NULL AND r.TenantId IS NULL))
         LEFT JOIN dbo.Tenant t ON t.Id = u.TenantId
        WHERE r.TokenHash = CAST(:tokenHash AS CHAR(64))`,
      { tokenHash },
    );
    return row || null;
  });
}

class RotationRaceError extends Error {}

/**
 * Rotate in one transaction:
 *   1. UPDLOCK the User row, so rotation and password reset (which updates that row) serialise
 *      and a reset's revoke can never miss the successor.
 *   2. compare-and-set the old token to ROTATED (a concurrent use of the same token blocks here
 *      and then finds 0 rows → reuse).
 *   3. insert the successor and link it.
 * Returns the new id, or null when the old token was already used/revoked/expired (reuse).
 */
async function rotateRefreshToken({ oldId, tenantId, userId, familyId, newTokenHash, ttlSeconds }) {
  try {
    return await writeFor(tenantId, 'auth:refresh-rotate', async () => {
      const t = tenantIdOf(tenantId);
      await select(
        `SELECT Id FROM dbo.[User] WITH (UPDLOCK, ROWLOCK) WHERE Id = :userId AND (TenantId = :tenantId OR (TenantId IS NULL AND :tenantId IS NULL))`,
        {
          userId,
          tenantId: t,
        },
      );
      const n = await update(
        `UPDATE dbo.RefreshToken
            SET RevokedAtUtc = SYSUTCDATETIME(), RevokedReason = 'ROTATED'
          WHERE Id = :oldId AND (TenantId = :tenantId OR (TenantId IS NULL AND :tenantId IS NULL)) AND RevokedAtUtc IS NULL AND ExpiresAtUtc > SYSUTCDATETIME()`,
        { oldId, tenantId: t },
      );
      if (n !== 1) throw new RotationRaceError();
      const [row] = await select(
        `INSERT INTO dbo.RefreshToken (TenantId, UserId, TokenHash, FamilyId, ExpiresAtUtc)
         OUTPUT INSERTED.Id AS id
         VALUES (:tenantId, :userId, :tokenHash, :familyId, DATEADD(SECOND, :ttl, SYSUTCDATETIME()))`,
        { tenantId: t, userId, tokenHash: newTokenHash, familyId, ttl: ttlSeconds },
      );
      await update(
        `UPDATE dbo.RefreshToken SET ReplacedById = :newId WHERE Id = :oldId AND (TenantId = :tenantId OR (TenantId IS NULL AND :tenantId IS NULL))`,
        {
          oldId,
          newId: row.id,
          tenantId: t,
        },
      );
      return row.id;
    });
  } catch (err) {
    if (err instanceof RotationRaceError) return null;
    throw err;
  }
}

/** Reuse detected: revoke every live token in the family. Returns how many were revoked. */
function revokeRefreshFamily({ familyId, tenantId, reason = 'REUSE' }) {
  return writeFor(tenantId, 'auth:refresh-revoke-family', () =>
    update(
      `UPDATE dbo.RefreshToken SET RevokedAtUtc = SYSUTCDATETIME(), RevokedReason = :reason
        WHERE FamilyId = :familyId AND (TenantId = :tenantId OR (TenantId IS NULL AND :tenantId IS NULL)) AND RevokedAtUtc IS NULL`,
      { familyId, tenantId: tenantIdOf(tenantId), reason },
    ),
  );
}

/**
 * Logout: revoke the presented token's whole family (even if the presented token was already
 * rotated, e.g. by a thief, the live successor dies too).
 */
async function revokeRefreshToken(tokenHash, reason = 'LOGOUT') {
  const token = await withSystemContext('auth:refresh-revoke-lookup', async () => {
    const [row] = await select(
      'SELECT FamilyId, TenantId FROM dbo.RefreshToken WHERE TokenHash = CAST(:tokenHash AS CHAR(64))',
      {
        tokenHash,
      },
    );
    return row || null;
  });
  if (!token) return 0;
  return revokeRefreshFamily({ familyId: token.FamilyId, tenantId: token.TenantId, reason });
}

// A reset or invite link works only for an ACTIVE user of an ACTIVE tenant (platform admins
// have no tenant), checked again when it is consumed (R10).
// The token's user must be active and, for tenant staff, so must the tenant (R10). Written out in
// both queries below because SQL is never assembled from fragments.

/**
 * Reset token → its user's email (for the "not equal to email" policy) and the token's tenant
 * (for the consuming transaction), if still usable.
 */
function findPasswordResetUser(tokenHash) {
  return withSystemContext('auth:reset-lookup', async () => {
    const [row] = await select(
      `SELECT u.Email, p.TenantId FROM dbo.PasswordResetToken p JOIN dbo.[User] u ON u.Id = p.UserId
          AND (u.TenantId = p.TenantId OR (u.TenantId IS NULL AND p.TenantId IS NULL))
        WHERE p.TokenHash = CAST(:tokenHash AS CHAR(64)) AND p.UsedAtUtc IS NULL AND p.ExpiresAtUtc > SYSUTCDATETIME()
          AND u.Status = 'ACTIVE' AND (u.TenantId IS NULL
            OR EXISTS (SELECT 1 FROM dbo.Tenant t WHERE t.Id = u.TenantId AND t.Status = 'ACTIVE'))`,
      { tokenHash },
    );
    return row ? { email: row.Email, tenantId: row.TenantId } : null;
  });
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

const RESET_TEMPLATES = Object.freeze(['PASSWORD_RESET', 'USER_INVITE']);

/**
 * Store a hashed single-use reset token and queue the email (D18) in one transaction.
 * templateKey: PASSWORD_RESET (forgot / admin-triggered) or USER_INVITE (new staff user sets
 * their first password through the same token flow).
 */
function createPasswordReset({
  userId,
  tenantId,
  tokenHash,
  ttlMinutes,
  to,
  payload,
  cooldownSeconds = 60,
  templateKey = 'PASSWORD_RESET',
}) {
  if (!RESET_TEMPLATES.includes(templateKey)) throw new Error(`unknown reset template ${templateKey}`);
  return writeFor(tenantId, 'auth:reset-create', async () => {
    // Per-account cooldown (no inbox flooding): skip while an unused token newer than the
    // cooldown exists. UPDLOCK + HOLDLOCK serialises concurrent requests for the same user.
    const [created] = await select(
      `INSERT INTO dbo.PasswordResetToken (TenantId, UserId, TokenHash, ExpiresAtUtc)
       OUTPUT INSERTED.Id AS id
       SELECT :tenantId, :userId, :tokenHash, DATEADD(MINUTE, :ttl, SYSUTCDATETIME())
       WHERE NOT EXISTS (
         SELECT 1 FROM dbo.PasswordResetToken WITH (UPDLOCK, HOLDLOCK)
          WHERE UserId = :userId AND (TenantId = :tenantId OR (TenantId IS NULL AND :tenantId IS NULL)) AND UsedAtUtc IS NULL
            AND CreatedAtUtc > DATEADD(SECOND, 0 - :cooldown, SYSUTCDATETIME()))`,
      { tenantId: tenantIdOf(tenantId), userId, tokenHash, ttl: ttlMinutes, cooldown: cooldownSeconds },
    );
    if (!created) return false;
    await select(
      `INSERT INTO dbo.EmailOutbox (TenantId, [To], TemplateKey, PayloadJson)
       OUTPUT INSERTED.Id AS id
       VALUES (:tenantId, :to, :templateKey, :payload)`,
      { tenantId: tenantIdOf(tenantId), to, templateKey, payload: JSON.stringify(payload) },
    );
    return true;
  });
}

/**
 * Consume a reset token (compare-and-set: unused + unexpired), set the new password hash,
 * clear lockout and revoke every refresh token of the user — one transaction.
 * Returns { userId, tenantId } or null when the token is invalid/used/expired.
 */
function consumePasswordReset({ tokenHash, tenantId, newPasswordHash }) {
  const t = tenantIdOf(tenantId);
  return writeFor(t, 'auth:reset-consume', async () => {
    const [tok] = await select(
      `UPDATE p SET UsedAtUtc = SYSUTCDATETIME()
       OUTPUT INSERTED.UserId AS userId, INSERTED.TenantId AS tenantId
         FROM dbo.PasswordResetToken p JOIN dbo.[User] u WITH (UPDLOCK) ON u.Id = p.UserId
          AND (u.TenantId = p.TenantId OR (u.TenantId IS NULL AND p.TenantId IS NULL))
        WHERE p.TokenHash = CAST(:tokenHash AS CHAR(64)) AND (p.TenantId = :tenantId OR (p.TenantId IS NULL AND :tenantId IS NULL))
          AND p.UsedAtUtc IS NULL AND p.ExpiresAtUtc > SYSUTCDATETIME() AND u.Status = 'ACTIVE' AND (u.TenantId IS NULL
            OR EXISTS (SELECT 1 FROM dbo.Tenant t WHERE t.Id = u.TenantId AND t.Status = 'ACTIVE'))`,
      { tokenHash, tenantId: t },
    );
    if (!tok) return null;
    const scoped = { userId: tok.userId, tenantId: t };
    await update(
      `UPDATE dbo.[User]
          SET PasswordHash = :hash, PasswordChangedAtUtc = SYSUTCDATETIME(), FailedLoginCount = 0,
              FailedWindowStartUtc = NULL, LockedUntilUtc = NULL, UpdatedAtUtc = SYSUTCDATETIME(), UpdatedBy = Id
        WHERE Id = :userId AND (TenantId = :tenantId OR (TenantId IS NULL AND :tenantId IS NULL))`,
      { ...scoped, hash: newPasswordHash },
    );
    await update(
      `UPDATE dbo.RefreshToken SET RevokedAtUtc = SYSUTCDATETIME(), RevokedReason = 'PASSWORD_RESET'
        WHERE UserId = :userId AND (TenantId = :tenantId OR (TenantId IS NULL AND :tenantId IS NULL)) AND RevokedAtUtc IS NULL`,
      scoped,
    );
    // Other outstanding reset links for this user become useless too.
    await update(
      `UPDATE dbo.PasswordResetToken SET UsedAtUtc = SYSUTCDATETIME()
        WHERE UserId = :userId AND (TenantId = :tenantId OR (TenantId IS NULL AND :tenantId IS NULL)) AND UsedAtUtc IS NULL`,
      scoped,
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
        WHERE d.Host = CAST(:host AS VARCHAR(254)) AND t.Status = 'ACTIVE'`,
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
  return writeFor(tenantId, 'auth:audit', async () => {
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
  completeLogin,
  findRefreshToken,
  rotateRefreshToken,
  revokeRefreshFamily,
  revokeRefreshToken,
  findUserForPasswordReset,
  createPasswordReset,
  findPasswordResetUser,
  consumePasswordReset,
  loadPlatformAdmin,
  resolveTenantByHost,
  recordAuthAudit,
};
