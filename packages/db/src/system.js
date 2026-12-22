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

// Account-wide lock (A2.2): above what one IP can reach through the per-(account, IP) delay
// (@cbp/common/auth/loginThrottle), so only a distributed attack locks a real user out.
const LOCKOUT_THRESHOLD = 50;
const LOCKOUT_WINDOW_MINUTES = 15;
const LOCKOUT_MINUTES = 15;

const select = (sql, replacements) => state.sequelize().query(sql, { replacements, type: QueryTypes.SELECT });
const selectBound = (sql, bind) => state.sequelize().query(sql, { bind, type: QueryTypes.SELECT });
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
      `SELECT u.Id, u.TenantId, u.Email, u.Name, u.PasswordHash, u.Status, u.IsPlatformAdmin, u.TokenVersion,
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
 * A9: count the attempt BEFORE the password is checked, in one conditional UPDATE, so a burst of
 * concurrent requests can't all pass a lock check made before any of them fails. Successful
 * logins reset the count (completeLogin). More than LOCKOUT_THRESHOLD attempts in the rolling
 * window lock the account for LOCKOUT_MINUTES.
 * With userId null (unknown account) the same kind of transaction runs and changes nothing, so
 * known and unknown accounts cost the same round trips (A2.10).
 * Returns { allowed, lockedNow, repeated }: lockedNow when this attempt set the lock, repeated
 * when the account was already locked within the last 24 hours (an alert, A2.2).
 */
function beginLoginAttempt({ userId, tenantId }) {
  if (userId === null || userId === undefined)
    return withSystemContext('auth:login-attempt', async () => {
      await update('UPDATE dbo.[User] SET FailedLoginCount = FailedLoginCount WHERE Id = -1', {});
      return { allowed: false, lockedNow: false, repeated: false };
    });
  return writeFor(tenantId, 'auth:login-attempt', async () => {
    const [row] = await select(
      `UPDATE dbo.[User]
          SET FailedLoginCount = CASE WHEN FailedWindowStartUtc > DATEADD(MINUTE, 0 - :window, SYSUTCDATETIME())
                                      THEN FailedLoginCount + 1 ELSE 1 END,
              FailedWindowStartUtc = CASE WHEN FailedWindowStartUtc > DATEADD(MINUTE, 0 - :window, SYSUTCDATETIME())
                                          THEN FailedWindowStartUtc ELSE SYSUTCDATETIME() END,
              LockedUntilUtc = CASE WHEN LockedUntilUtc > SYSUTCDATETIME() THEN LockedUntilUtc
                                    WHEN (CASE WHEN FailedWindowStartUtc > DATEADD(MINUTE, 0 - :window, SYSUTCDATETIME())
                                               THEN FailedLoginCount + 1 ELSE 1 END) > :threshold
                                    THEN DATEADD(MINUTE, :lockMinutes, SYSUTCDATETIME())
                                    ELSE LockedUntilUtc END
       OUTPUT CASE WHEN INSERTED.LockedUntilUtc > SYSUTCDATETIME() THEN 1 ELSE 0 END AS locked,
              CASE WHEN DELETED.LockedUntilUtc > SYSUTCDATETIME() THEN 1 ELSE 0 END AS wasLocked,
              CASE WHEN DELETED.LockedUntilUtc > DATEADD(HOUR, -24, SYSUTCDATETIME()) THEN 1 ELSE 0 END AS lockedLately
        WHERE Id = :userId AND (TenantId = :tenantId OR (TenantId IS NULL AND :tenantId IS NULL))`,
      {
        userId,
        tenantId: tenantIdOf(tenantId),
        window: LOCKOUT_WINDOW_MINUTES,
        threshold: LOCKOUT_THRESHOLD,
        lockMinutes: LOCKOUT_MINUTES,
      },
    );
    if (!row) return { allowed: false, lockedNow: false, repeated: false };
    const lockedNow = Boolean(row.locked) && !row.wasLocked;
    return { allowed: !row.locked, lockedNow, repeated: lockedNow && Boolean(row.lockedLately) };
  });
}

/**
 * Finish a successful password check in ONE transaction:
 *   1. compare-and-set the User row: still the password hash we verified, still active, its
 *      tenant still active (A15), not locked → reset counters, stamp the login, and store
 *      newPasswordHash when the hash is being upgraded to the configured cost (A2.10). This takes
 *      the User row lock.
 *   2. only then insert the refresh token, which starts a family that ends familyMaxAgeSeconds
 *      from now however often it rotates (A2.8);
 *   3. and the LOGIN_SUCCEEDED audit row (A35): no session without its audit, or the reverse.
 * A password reset that committed first changes the hash → 0 rows → login refused. A reset that
 * comes second waits on the row lock, and its revoke then sees this token.
 * Returns { tokenVersion } for the access token, or null.
 */
function completeLogin({
  userId,
  tenantId,
  passwordHashRead,
  newPasswordHash = null,
  tokenHash,
  familyId,
  ttlSeconds,
  familyMaxAgeSeconds,
  audit,
}) {
  return writeFor(tenantId, 'auth:login-success', async () => {
    const [user] = await select(
      `UPDATE dbo.[User]
          SET FailedLoginCount = 0, FailedWindowStartUtc = NULL, LockedUntilUtc = NULL,
              LastLoginAtUtc = SYSUTCDATETIME(), PasswordHash = COALESCE(:newHash, PasswordHash)
       OUTPUT INSERTED.TokenVersion AS tokenVersion
        WHERE Id = :userId AND (TenantId = :tenantId OR (TenantId IS NULL AND :tenantId IS NULL)) AND PasswordHash = :passwordHashRead AND Status = 'ACTIVE'
          AND (LockedUntilUtc IS NULL OR LockedUntilUtc <= SYSUTCDATETIME())
          AND (TenantId IS NULL OR EXISTS (SELECT 1 FROM dbo.Tenant t WHERE t.Id = TenantId AND t.Status = 'ACTIVE'))`,
      { userId, tenantId: tenantIdOf(tenantId), passwordHashRead, newHash: newPasswordHash },
    );
    if (!user) return null;
    await select(
      `INSERT INTO dbo.RefreshToken (TenantId, UserId, TokenHash, FamilyId, ExpiresAtUtc, FamilyExpiresAtUtc)
       OUTPUT INSERTED.Id AS id
       VALUES (:tenantId, :userId, :tokenHash, :familyId, DATEADD(SECOND, :ttl, SYSUTCDATETIME()),
               DATEADD(SECOND, :familyMaxAge, SYSUTCDATETIME()))`,
      {
        tenantId: tenantIdOf(tenantId),
        userId,
        tokenHash,
        familyId,
        ttl: Math.min(ttlSeconds, familyMaxAgeSeconds),
        familyMaxAge: familyMaxAgeSeconds,
      },
    );
    await insertAudit({ ...audit, tenantId: tenantIdOf(tenantId), userId, action: 'LOGIN_SUCCEEDED' });
    return { tokenVersion: user.tokenVersion };
  });
}

// ---- refresh tokens --------------------------------------------------------------------------

/**
 * Refresh token by hash, with what's needed to re-issue an access token. IsJustRotated: rotated
 * less than reuseGraceSeconds ago (D87). Bound parameters: one cached plan for every token.
 */
function findRefreshToken(tokenHash, reuseGraceSeconds = 0) {
  return withSystemContext('auth:refresh-lookup', async () => {
    const [row] = await selectBound(
      `SELECT r.Id, r.TenantId, r.UserId, r.FamilyId, r.RevokedReason,
              CASE WHEN r.RevokedAtUtc IS NULL THEN 0 ELSE 1 END AS IsRevoked,
              CASE WHEN r.ExpiresAtUtc <= SYSUTCDATETIME() OR r.FamilyExpiresAtUtc <= SYSUTCDATETIME()
                   THEN 1 ELSE 0 END AS IsExpired,
              CASE WHEN r.RevokedReason = 'ROTATED' AND r.RevokedAtUtc > DATEADD(SECOND, 0 - $grace, SYSUTCDATETIME())
                   THEN 1 ELSE 0 END AS IsJustRotated,
              u.Status AS UserStatus, u.TenantId AS UserTenantId, u.IsPlatformAdmin, u.TokenVersion,
              t.Status AS TenantStatus
         FROM dbo.RefreshToken r
         JOIN dbo.[User] u ON u.Id = r.UserId
          AND (u.TenantId = r.TenantId OR (u.TenantId IS NULL AND r.TenantId IS NULL))
         LEFT JOIN dbo.Tenant t ON t.Id = u.TenantId
        WHERE r.TokenHash = CAST($tokenHash AS CHAR(64))`,
      { tokenHash, grace: reuseGraceSeconds },
    );
    return row || null;
  });
}

class RotationAbort extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

/**
 * Rotate in one transaction:
 *   1. UPDLOCK the User row, and require it ACTIVE with an ACTIVE tenant (A15/A1.1), so rotation
 *      and password reset or deactivation (which update that row) serialise: a reset's revoke
 *      can never miss the successor, and a deactivated user gets no new token.
 *   2. compare-and-set the old token to ROTATED (a concurrent use of the same token blocks here
 *      and then finds 0 rows).
 *      D87: when it was rotated less than reuseGraceSeconds ago, the response was lost or two tabs
 *      refreshed at once: the family's live token is rotated instead, so there is still only one
 *      live token and a later use of any older one is still reuse.
 *   3. insert the successor, which inherits the family's end (A2.8; families from before it was
 *      recorded end familyMaxAgeSeconds after the presented token was created), and link it.
 * Returns { id, tokenVersion }, or { failed: 'INACTIVE' } (user or tenant not active),
 * { failed: 'REUSE' } (the old token was already rotated: someone else used it) or
 * { failed: 'GONE' } (revoked by logout/reset, or expired, meanwhile: not theft).
 */
async function rotateRefreshToken({
  oldId,
  tenantId,
  userId,
  familyId,
  newTokenHash,
  ttlSeconds,
  familyMaxAgeSeconds,
  reuseGraceSeconds = 0,
}) {
  try {
    return await writeFor(tenantId, 'auth:refresh-rotate', async () => {
      const t = tenantIdOf(tenantId);
      const [user] = await select(
        `SELECT u.Id, u.TokenVersion FROM dbo.[User] u WITH (UPDLOCK, ROWLOCK)
          WHERE u.Id = :userId AND (u.TenantId = :tenantId OR (u.TenantId IS NULL AND :tenantId IS NULL))
            AND u.Status = 'ACTIVE'
            AND (u.TenantId IS NULL OR EXISTS (SELECT 1 FROM dbo.Tenant x WHERE x.Id = u.TenantId AND x.Status = 'ACTIVE'))`,
        { userId, tenantId: t },
      );
      if (!user) throw new RotationAbort('INACTIVE');
      const markRotated = (id) =>
        update(
          `UPDATE dbo.RefreshToken
              SET RevokedAtUtc = SYSUTCDATETIME(), RevokedReason = 'ROTATED'
            WHERE Id = :id AND (TenantId = :tenantId OR (TenantId IS NULL AND :tenantId IS NULL)) AND RevokedAtUtc IS NULL
              AND ExpiresAtUtc > SYSUTCDATETIME()
              AND (FamilyExpiresAtUtc IS NULL OR FamilyExpiresAtUtc > SYSUTCDATETIME())`,
          { id, tenantId: t },
        );
      let fromId = oldId;
      if ((await markRotated(oldId)) !== 1) {
        const [old] = await select(
          `SELECT o.RevokedReason,
                  CASE WHEN o.RevokedAtUtc > DATEADD(SECOND, 0 - :grace, SYSUTCDATETIME()) THEN 1 ELSE 0 END AS Recent,
                  (SELECT TOP 1 l.Id FROM dbo.RefreshToken l
                    WHERE l.FamilyId = o.FamilyId AND l.RevokedAtUtc IS NULL
                      AND (l.TenantId = :tenantId OR (l.TenantId IS NULL AND :tenantId IS NULL))
                    ORDER BY l.Id DESC) AS LiveId
             FROM dbo.RefreshToken o
            WHERE o.Id = :oldId AND (o.TenantId = :tenantId OR (o.TenantId IS NULL AND :tenantId IS NULL))`,
          { oldId, tenantId: t, grace: reuseGraceSeconds },
        );
        if (!old || old.RevokedReason !== 'ROTATED') throw new RotationAbort('GONE');
        if (!old.Recent) throw new RotationAbort('REUSE');
        // No live token left: the family was signed out meanwhile.
        if (!old.LiveId || (await markRotated(old.LiveId)) !== 1) throw new RotationAbort('GONE');
        fromId = old.LiveId;
      }
      const [row] = await select(
        `INSERT INTO dbo.RefreshToken (TenantId, UserId, TokenHash, FamilyId, ExpiresAtUtc, FamilyExpiresAtUtc)
         OUTPUT INSERTED.Id AS id
         SELECT :tenantId, :userId, :tokenHash, :familyId,
                CASE WHEN f.EndsAt < DATEADD(SECOND, :ttl, SYSUTCDATETIME()) THEN f.EndsAt
                     ELSE DATEADD(SECOND, :ttl, SYSUTCDATETIME()) END,
                f.EndsAt
           FROM dbo.RefreshToken o
          CROSS APPLY (SELECT COALESCE(o.FamilyExpiresAtUtc, DATEADD(SECOND, :familyMaxAge, o.CreatedAtUtc)) AS EndsAt) f
          WHERE o.Id = :oldId AND (o.TenantId = :tenantId OR (o.TenantId IS NULL AND :tenantId IS NULL))`,
        {
          tenantId: t,
          userId,
          tokenHash: newTokenHash,
          familyId,
          ttl: ttlSeconds,
          familyMaxAge: familyMaxAgeSeconds,
          oldId: fromId,
        },
      );
      await update(
        `UPDATE dbo.RefreshToken SET ReplacedById = :newId WHERE Id = :oldId AND (TenantId = :tenantId OR (TenantId IS NULL AND :tenantId IS NULL))`,
        {
          oldId: fromId,
          newId: row.id,
          tenantId: t,
        },
      );
      return { id: row.id, tokenVersion: user.TokenVersion };
    });
  } catch (err) {
    if (err instanceof RotationAbort) return { failed: err.reason };
    throw err;
  }
}

/**
 * A correct password outside login (the current-password check on an email change) ends the
 * failure window like a successful login does; it leaves an active lock alone.
 */
function clearLoginFailures({ userId, tenantId }) {
  return writeFor(tenantId, 'auth:login-failures-clear', () =>
    update(
      `UPDATE dbo.[User] SET FailedLoginCount = 0, FailedWindowStartUtc = NULL
        WHERE Id = :userId AND (TenantId = :tenantId OR (TenantId IS NULL AND :tenantId IS NULL))
          AND (LockedUntilUtc IS NULL OR LockedUntilUtc <= SYSUTCDATETIME())`,
      { userId, tenantId: tenantIdOf(tenantId) },
    ),
  );
}

/**
 * Revoke every live token in the family and bump the user's TokenVersion (A6), so the access
 * tokens already issued die with it; with `audit`, its row is written in the same transaction
 * (A35). Used for reuse detection and logout. Returns how many tokens were revoked. Replaying a
 * token of a family that is already dead changes nothing: otherwise an old token could be used to
 * sign the user out again and again.
 */
function revokeRefreshFamily({ familyId, tenantId, userId, reason = 'REUSE', audit = null }) {
  return writeFor(tenantId, 'auth:refresh-revoke-family', async () => {
    const t = tenantIdOf(tenantId);
    // Lock the user first, in the same order as rotateRefreshToken (user, then tokens): a rotation
    // in flight finishes before we read the family, so its new token is revoked too, and the two
    // can't deadlock on opposite lock orders.
    await select(
      `SELECT Id FROM dbo.[User] WITH (UPDLOCK, ROWLOCK)
        WHERE Id = :userId AND (TenantId = :tenantId OR (TenantId IS NULL AND :tenantId IS NULL))`,
      { userId, tenantId: t },
    );
    const n = await update(
      `UPDATE dbo.RefreshToken SET RevokedAtUtc = SYSUTCDATETIME(), RevokedReason = :reason
        WHERE FamilyId = :familyId AND (TenantId = :tenantId OR (TenantId IS NULL AND :tenantId IS NULL)) AND RevokedAtUtc IS NULL`,
      { familyId, tenantId: t, reason },
    );
    if (!n && reason === 'REUSE') return 0;
    await bumpTokenVersion({ userId, tenantId: t });
    if (audit) await insertAudit({ ...audit, tenantId: t, userId });
    return n;
  });
}

/**
 * Logout: revoke the presented token's whole family (even if the presented token was already
 * rotated, e.g. by a thief, the live successor dies too), end the user's access tokens and
 * audit it (A35).
 */
async function revokeRefreshToken(tokenHash, reason = 'LOGOUT', audit = null) {
  const token = await withSystemContext('auth:refresh-revoke-lookup', async () => {
    const [row] = await select(
      'SELECT FamilyId, TenantId, UserId FROM dbo.RefreshToken WHERE TokenHash = CAST(:tokenHash AS CHAR(64))',
      {
        tokenHash,
      },
    );
    return row || null;
  });
  if (!token) return 0;
  return revokeRefreshFamily({
    familyId: token.FamilyId,
    tenantId: token.TenantId,
    userId: token.UserId,
    reason,
    audit,
  });
}

/** TokenVersion + 1: every access token the user holds stops working on its next request. */
function bumpTokenVersion({ userId, tenantId }) {
  return update(
    `UPDATE dbo.[User] SET TokenVersion = TokenVersion + 1
      WHERE Id = :userId AND (TenantId = :tenantId OR (TenantId IS NULL AND :tenantId IS NULL))`,
    { userId, tenantId: tenantIdOf(tenantId) },
  );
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

const RESET_DAILY_CAP = 10;

/**
 * Store a hashed single-use reset token and queue the email (D18) in one transaction.
 * templateKey: PASSWORD_RESET (forgot / admin-triggered) or USER_INVITE (new staff user sets
 * their first password through the same token flow). `payloadJson` arrives sealed by the caller
 * (AES-256-GCM, A10): the link is a password for the next 30 minutes (24 h for invites).
 *
 * The insert happens only while, under an update lock on the User row (A30):
 *   - the user is ACTIVE, of an ACTIVE tenant, and still has the address the link goes to, so an
 *     email correction or deactivation that commits first wins, and one that comes second waits
 *     and then voids this link;
 *   - no unused link is newer than the cooldown (no inbox flooding);
 *   - fewer than RESET_DAILY_CAP links were made in the last 24 hours (A2.14). `dailyCap: null`
 *     (an admin sending the link) skips the cap: a stranger who used up a user's self-service
 *     links must not also block the admin's way to let them back in (adversarial review).
 * Returns true when a link was queued.
 */
function createPasswordReset({
  userId,
  tenantId,
  tokenHash,
  ttlMinutes,
  to,
  payloadJson,
  cooldownSeconds = 60,
  dailyCap = RESET_DAILY_CAP,
  templateKey = 'PASSWORD_RESET',
}) {
  if (!RESET_TEMPLATES.includes(templateKey)) throw new Error(`unknown reset template ${templateKey}`);
  if (typeof payloadJson !== 'string') throw new Error('createPasswordReset needs the sealed payloadJson');
  return writeFor(tenantId, 'auth:reset-create', async () => {
    const [created] = await select(
      `INSERT INTO dbo.PasswordResetToken (TenantId, UserId, TokenHash, ExpiresAtUtc)
       OUTPUT INSERTED.Id AS id
       SELECT :tenantId, :userId, :tokenHash, DATEADD(MINUTE, :ttl, SYSUTCDATETIME())
         FROM dbo.[User] u WITH (UPDLOCK, ROWLOCK)
        WHERE u.Id = :userId AND (u.TenantId = :tenantId OR (u.TenantId IS NULL AND :tenantId IS NULL))
          AND u.Status = 'ACTIVE' AND u.Email = :to
          AND (u.TenantId IS NULL OR EXISTS (SELECT 1 FROM dbo.Tenant t WHERE t.Id = u.TenantId AND t.Status = 'ACTIVE'))
          AND NOT EXISTS (
            SELECT 1 FROM dbo.PasswordResetToken WITH (UPDLOCK, HOLDLOCK)
             WHERE UserId = :userId AND (TenantId = :tenantId OR (TenantId IS NULL AND :tenantId IS NULL)) AND UsedAtUtc IS NULL
               AND CreatedAtUtc > DATEADD(SECOND, 0 - :cooldown, SYSUTCDATETIME()))
          AND (:dailyCap IS NULL OR (SELECT COUNT(*) FROM dbo.PasswordResetToken WITH (UPDLOCK, HOLDLOCK)
                WHERE UserId = :userId AND (TenantId = :tenantId OR (TenantId IS NULL AND :tenantId IS NULL))
                  AND CreatedAtUtc > DATEADD(HOUR, -24, SYSUTCDATETIME())) < :dailyCap)`,
      {
        tenantId: tenantIdOf(tenantId),
        userId,
        tokenHash,
        ttl: ttlMinutes,
        cooldown: cooldownSeconds,
        dailyCap,
        to,
      },
    );
    if (!created) return false;
    await select(
      `INSERT INTO dbo.EmailOutbox (TenantId, [To], TemplateKey, PayloadJson)
       OUTPUT INSERTED.Id AS id
       VALUES (:tenantId, :to, :templateKey, :payload)`,
      { tenantId: tenantIdOf(tenantId), to, templateKey, payload: payloadJson },
    );
    return true;
  });
}

/**
 * Consume a reset token (compare-and-set: unused + unexpired), set the new password hash,
 * clear lockout, revoke every refresh token and access token (TokenVersion) of the user, and
 * write the audit row (A35) — one transaction.
 * Returns { userId, tenantId } or null when the token is invalid/used/expired.
 */
function consumePasswordReset({ tokenHash, tenantId, newPasswordHash, audit = null }) {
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
              TokenVersion = TokenVersion + 1,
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
    if (audit) await insertAudit({ ...audit, tenantId: t, userId: tok.userId, action: 'PASSWORD_RESET' });
    return { userId: tok.userId, tenantId: tok.tenantId };
  });
}

// ---- principals & tenants --------------------------------------------------------------------

/** Platform admin principal (TenantId NULL rows are only visible under Bypass). */
function loadPlatformAdmin(userId) {
  return withSystemContext('auth:platform-principal', async () => {
    const [row] = await select(
      `SELECT Id, Email, Name, Status, TokenVersion
         FROM dbo.[User] WHERE Id = :userId AND TenantId IS NULL AND IsPlatformAdmin = 1`,
      { userId },
    );
    return row || null;
  });
}

// A5.5: every anonymous customer-app request resolves its host, so the answer is kept in a small
// LRU for HOST_CACHE_TTL_MS. A domain or tenant-status change reaches the customer app within
// that TTL (booking and backoffice are separate processes; nothing to invalidate across them).
const HOST_CACHE_TTL_MS = 45 * 1000;
const HOST_CACHE_MAX = 1000;
let hostCache = { entries: new Map(), max: HOST_CACHE_MAX, now: Date.now };

/** Tests and shutdown: empty the host cache (optionally with another size or clock). */
function clearHostCache({ max = HOST_CACHE_MAX, now = Date.now } = {}) {
  hostCache = { entries: new Map(), max, now };
}

/**
 * One spelling per host, so case, a port, a trailing dot or padding can't each take a cache slot
 * (or be cut to fit the column). null when it can't be a host name.
 */
function normaliseHost(raw) {
  if (typeof raw !== 'string') return null;
  const host = raw
    .trim()
    .toLowerCase()
    .replace(/:\d{1,5}$/, '')
    .replace(/\.$/, '');
  return host && host.length <= 253 && /^[a-z0-9.-]+$/.test(host) ? host : null;
}

/** Customer app: request host → tenant (Week 5). null if the host is unknown or suspended. */
async function resolveTenantByHost(rawHost) {
  const host = normaliseHost(rawHost);
  if (!host) return null;
  const c = hostCache;
  const hit = c.entries.get(host);
  if (hit && hit.expiresAt > c.now()) {
    c.entries.delete(host); // re-insert: Map order is the LRU order
    c.entries.set(host, hit);
    return hit.tenantId;
  }
  const tenantId = await withSystemContext(
    'tenant:resolve-host',
    async () => {
      const [row] = await select(
        `SELECT d.TenantId FROM dbo.TenantDomain d JOIN dbo.Tenant t ON t.Id = d.TenantId
        WHERE d.Host = CAST(:host AS VARCHAR(255)) AND t.Status = 'ACTIVE'`,
        { host },
      );
      return row ? row.TenantId : null;
    },
    { level: 'debug' }, // one per uncached host: routine, not an audit event
  );
  c.entries.delete(host);
  c.entries.set(host, { tenantId, expiresAt: c.now() + HOST_CACHE_TTL_MS });
  while (c.entries.size > c.max) c.entries.delete(c.entries.keys().next().value);
  return tenantId;
}

/** The AuditLog insert, inside whatever transaction is open (A35 folds it into the write). */
async function insertAudit({
  tenantId = null,
  userId = null,
  action,
  entityId = null,
  details = null,
  ip,
  requestId,
}) {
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
}

/** Audit row for pre-tenant auth events that write nothing else (failed logins). */
function recordAuthAudit(entry) {
  return writeFor(entry.tenantId === undefined ? null : entry.tenantId, 'auth:audit', () =>
    insertAudit({ ...entry, tenantId: tenantIdOf(entry.tenantId) }),
  );
}

module.exports = {
  RESET_DAILY_CAP,
  LOCKOUT_THRESHOLD,
  LOCKOUT_WINDOW_MINUTES,
  LOCKOUT_MINUTES,
  findStaffForLogin,
  beginLoginAttempt,
  clearLoginFailures,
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
  clearHostCache,
  normaliseHost,
  HOST_CACHE_TTL_MS,
  recordAuthAudit,
};
