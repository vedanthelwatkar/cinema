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
const { withoutRequestSignal } = require('./requestSignal');
const state = require('./state');

// Account-wide lock (A2.2): above what one IP can reach through the per-(account, IP) delay
// (@cbp/common/auth/loginThrottle), so only a distributed attack locks a real user out.
const LOCKOUT_THRESHOLD = 50;
const LOCKOUT_WINDOW_MINUTES = 15;
const LOCKOUT_MINUTES = 15;

// Bound, never replacements (F11): no value, a password hash least of all, becomes part of the text, and every
// call shares one plan.
const select = (sql, bind) => state.sequelize().query(sql, { bind, type: QueryTypes.SELECT });
const update = async (sql, bind) => {
  const [, rowCount] = await state.sequelize().query(sql, { bind, type: QueryTypes.UPDATE });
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
        WHERE u.Email = $email`,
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
          SET FailedLoginCount = CASE WHEN FailedWindowStartUtc > DATEADD(MINUTE, 0 - $window, SYSUTCDATETIME())
                                      THEN FailedLoginCount + 1 ELSE 1 END,
              FailedWindowStartUtc = CASE WHEN FailedWindowStartUtc > DATEADD(MINUTE, 0 - $window, SYSUTCDATETIME())
                                          THEN FailedWindowStartUtc ELSE SYSUTCDATETIME() END,
              LockedUntilUtc = CASE WHEN LockedUntilUtc > SYSUTCDATETIME() THEN LockedUntilUtc
                                    WHEN (CASE WHEN FailedWindowStartUtc > DATEADD(MINUTE, 0 - $window, SYSUTCDATETIME())
                                               THEN FailedLoginCount + 1 ELSE 1 END) > $threshold
                                    THEN DATEADD(MINUTE, $lockMinutes, SYSUTCDATETIME())
                                    ELSE LockedUntilUtc END
       OUTPUT CASE WHEN INSERTED.LockedUntilUtc > SYSUTCDATETIME() THEN 1 ELSE 0 END AS locked,
              CASE WHEN DELETED.LockedUntilUtc > SYSUTCDATETIME() THEN 1 ELSE 0 END AS wasLocked,
              CASE WHEN DELETED.LockedUntilUtc > DATEADD(HOUR, -24, SYSUTCDATETIME()) THEN 1 ELSE 0 END AS lockedLately
        WHERE Id = $userId AND (TenantId = $tenantId OR (TenantId IS NULL AND $tenantId IS NULL))`,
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

/** The first refresh token of a new family, inside the transaction that starts the session. */
async function insertRefreshFamily({
  userId,
  tenantId,
  tokenHash,
  familyId,
  ttlSeconds,
  familyMaxAgeSeconds,
}) {
  await select(
    `INSERT INTO dbo.RefreshToken (TenantId, UserId, TokenHash, FamilyId, ExpiresAtUtc, FamilyExpiresAtUtc)
     OUTPUT INSERTED.Id AS id
     VALUES ($tenantId, $userId, $tokenHash, $familyId, DATEADD(SECOND, $ttl, SYSUTCDATETIME()),
             DATEADD(SECOND, $familyMaxAge, SYSUTCDATETIME()))`,
    {
      tenantId,
      userId,
      tokenHash,
      familyId,
      ttl: Math.min(ttlSeconds, familyMaxAgeSeconds),
      familyMaxAge: familyMaxAgeSeconds,
    },
  );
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
 * A new password that committed first changes the hash → 0 rows → login refused. One that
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
              LastLoginAtUtc = SYSUTCDATETIME(), PasswordHash = COALESCE($newHash, PasswordHash)
       OUTPUT INSERTED.TokenVersion AS tokenVersion
        WHERE Id = $userId AND (TenantId = $tenantId OR (TenantId IS NULL AND $tenantId IS NULL)) AND PasswordHash = $passwordHashRead AND Status = 'ACTIVE'
          AND (LockedUntilUtc IS NULL OR LockedUntilUtc <= SYSUTCDATETIME())
          AND (TenantId IS NULL OR EXISTS (SELECT 1 FROM dbo.Tenant t WHERE t.Id = TenantId AND t.Status = 'ACTIVE'))`,
      { userId, tenantId: tenantIdOf(tenantId), passwordHashRead, newHash: newPasswordHash },
    );
    if (!user) return null;
    await insertRefreshFamily({
      userId,
      tenantId: tenantIdOf(tenantId),
      tokenHash,
      familyId,
      ttlSeconds,
      familyMaxAgeSeconds,
    });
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
    const [row] = await select(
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
 *      and a new password or deactivation (which update that row) serialise: their revoke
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
 * { failed: 'GONE' } (revoked by logout or a new password, or expired, meanwhile: not theft).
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
          WHERE u.Id = $userId AND (u.TenantId = $tenantId OR (u.TenantId IS NULL AND $tenantId IS NULL))
            AND u.Status = 'ACTIVE'
            AND (u.TenantId IS NULL OR EXISTS (SELECT 1 FROM dbo.Tenant x WHERE x.Id = u.TenantId AND x.Status = 'ACTIVE'))`,
        { userId, tenantId: t },
      );
      if (!user) throw new RotationAbort('INACTIVE');
      const markRotated = (id) =>
        update(
          `UPDATE dbo.RefreshToken
              SET RevokedAtUtc = SYSUTCDATETIME(), RevokedReason = 'ROTATED'
            WHERE Id = $id AND (TenantId = $tenantId OR (TenantId IS NULL AND $tenantId IS NULL)) AND RevokedAtUtc IS NULL
              AND ExpiresAtUtc > SYSUTCDATETIME()
              AND (FamilyExpiresAtUtc IS NULL OR FamilyExpiresAtUtc > SYSUTCDATETIME())`,
          { id, tenantId: t },
        );
      let fromId = oldId;
      if ((await markRotated(oldId)) !== 1) {
        const [old] = await select(
          `SELECT o.RevokedReason,
                  CASE WHEN o.RevokedAtUtc > DATEADD(SECOND, 0 - $grace, SYSUTCDATETIME()) THEN 1 ELSE 0 END AS Recent,
                  (SELECT TOP 1 l.Id FROM dbo.RefreshToken l
                    WHERE l.FamilyId = o.FamilyId AND l.RevokedAtUtc IS NULL
                      AND (l.TenantId = $tenantId OR (l.TenantId IS NULL AND $tenantId IS NULL))
                    ORDER BY l.Id DESC) AS LiveId
             FROM dbo.RefreshToken o
            WHERE o.Id = $oldId AND (o.TenantId = $tenantId OR (o.TenantId IS NULL AND $tenantId IS NULL))`,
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
         SELECT $tenantId, $userId, $tokenHash, $familyId,
                CASE WHEN f.EndsAt < DATEADD(SECOND, $ttl, SYSUTCDATETIME()) THEN f.EndsAt
                     ELSE DATEADD(SECOND, $ttl, SYSUTCDATETIME()) END,
                f.EndsAt
           FROM dbo.RefreshToken o
          CROSS APPLY (SELECT COALESCE(o.FamilyExpiresAtUtc, DATEADD(SECOND, $familyMaxAge, o.CreatedAtUtc)) AS EndsAt) f
          WHERE o.Id = $oldId AND (o.TenantId = $tenantId OR (o.TenantId IS NULL AND $tenantId IS NULL))`,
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
        `UPDATE dbo.RefreshToken SET ReplacedById = $newId WHERE Id = $oldId AND (TenantId = $tenantId OR (TenantId IS NULL AND $tenantId IS NULL))`,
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
 * A correct password outside login (the current-password check on an email or password change) ends the
 * failure window like a successful login does; it leaves an active lock alone.
 */
function clearLoginFailures({ userId, tenantId }) {
  return writeFor(tenantId, 'auth:login-failures-clear', () =>
    update(
      `UPDATE dbo.[User] SET FailedLoginCount = 0, FailedWindowStartUtc = NULL
        WHERE Id = $userId AND (TenantId = $tenantId OR (TenantId IS NULL AND $tenantId IS NULL))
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
        WHERE Id = $userId AND (TenantId = $tenantId OR (TenantId IS NULL AND $tenantId IS NULL))`,
      { userId, tenantId: t },
    );
    const n = await update(
      `UPDATE dbo.RefreshToken SET RevokedAtUtc = SYSUTCDATETIME(), RevokedReason = $reason
        WHERE FamilyId = $familyId AND (TenantId = $tenantId OR (TenantId IS NULL AND $tenantId IS NULL)) AND RevokedAtUtc IS NULL`,
      { familyId, tenantId: t, reason },
    );
    if (!n) return 0;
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
      'SELECT FamilyId, TenantId, UserId FROM dbo.RefreshToken WHERE TokenHash = CAST($tokenHash AS CHAR(64))',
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
      WHERE Id = $userId AND (TenantId = $tenantId OR (TenantId IS NULL AND $tenantId IS NULL))`,
    { userId, tenantId: tenantIdOf(tenantId) },
  );
}

// ---- changing your own password -------------------------------------------------------------

/**
 * The signed-in user's email (for the policy), stored hash (for the current-password check) and
 * TokenVersion (changeOwnPassword compares both, to see what happened since).
 */
function findOwnPassword({ userId, tenantId }) {
  return writeFor(tenantId, 'auth:own-password-lookup', async () => {
    const [row] = await select(
      `SELECT Email AS email, PasswordHash AS passwordHash, TokenVersion AS tokenVersion FROM dbo.[User]
        WHERE Id = $userId AND (TenantId = $tenantId OR (TenantId IS NULL AND $tenantId IS NULL)) AND Status = 'ACTIVE'`,
      { userId, tenantId: tenantIdOf(tenantId) },
    );
    return row || null;
  });
}

/**
 * Store a new password for its owner, in ONE transaction:
 *   1. compare-and-set the User row: still the hash the current password was checked against (an
 *      admin's new password that commits first wins), still active, and TokenVersion as it was, so
 *      a sign-out while the hashes were being made is not followed by a new session. TokenVersion + 1 ends every
 *      access token, EditVersion + 1 refuses an email change checked with the old password.
 *   2. revoke every refresh token, then start one new family for this session;
 *   3. audit (A35).
 * Returns { tokenVersion } for the new access token, or null when nothing was changed.
 */
function changeOwnPassword({
  userId,
  tenantId,
  passwordHashRead,
  tokenVersionRead,
  newPasswordHash,
  tokenHash,
  familyId,
  ttlSeconds,
  familyMaxAgeSeconds,
  audit,
}) {
  const t = tenantIdOf(tenantId);
  return writeFor(t, 'auth:own-password-change', async () => {
    const [user] = await select(
      `UPDATE dbo.[User]
          SET PasswordHash = $newHash, PasswordChangedAtUtc = SYSUTCDATETIME(),
              TokenVersion = TokenVersion + 1, EditVersion = EditVersion + 1,
              FailedLoginCount = 0, FailedWindowStartUtc = NULL, LockedUntilUtc = NULL,
              UpdatedAtUtc = SYSUTCDATETIME(), UpdatedBy = Id
       OUTPUT INSERTED.TokenVersion AS tokenVersion
        WHERE Id = $userId AND (TenantId = $tenantId OR (TenantId IS NULL AND $tenantId IS NULL))
          AND PasswordHash = $passwordHashRead AND TokenVersion = $tokenVersionRead AND Status = 'ACTIVE'`,
      { userId, tenantId: t, passwordHashRead, tokenVersionRead, newHash: newPasswordHash },
    );
    if (!user) return null;
    await update(
      `UPDATE dbo.RefreshToken SET RevokedAtUtc = SYSUTCDATETIME(), RevokedReason = 'PASSWORD_RESET'
        WHERE UserId = $userId AND (TenantId = $tenantId OR (TenantId IS NULL AND $tenantId IS NULL)) AND RevokedAtUtc IS NULL`,
      { userId, tenantId: t },
    );
    await insertRefreshFamily({ userId, tenantId: t, tokenHash, familyId, ttlSeconds, familyMaxAgeSeconds });
    await insertAudit({ ...audit, tenantId: t, userId, action: 'PASSWORD_CHANGED' });
    return { tokenVersion: user.tokenVersion };
  });
}

// ---- principals & tenants --------------------------------------------------------------------

/** Platform admin principal (TenantId NULL rows are only visible under Bypass). */
function loadPlatformAdmin(userId) {
  return withSystemContext('auth:platform-principal', async () => {
    const [row] = await select(
      `SELECT Id, Email, Name, Status, TokenVersion
         FROM dbo.[User] WHERE Id = $userId AND TenantId IS NULL AND IsPlatformAdmin = 1`,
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
// Unknown hosts have their own map (D122): made-up Host headers must not push the real ones out.
// `lookups`: one per host at a time; when a busy host's entry runs out, everybody else waits for that answer.
const newHostCache = (max, now) => ({ known: new Map(), unknown: new Map(), lookups: new Map(), max, now });
let hostCache = newHostCache(HOST_CACHE_MAX, Date.now);

/** Tests and shutdown: empty the host cache (optionally with another size or clock). */
function clearHostCache({ max = HOST_CACHE_MAX, now = Date.now } = {}) {
  hostCache = newHostCache(max, now);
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

async function lookUpHost(host, c) {
  const tenantId = await withSystemContext(
    'tenant:resolve-host',
    async () => {
      const [row] = await select(
        `SELECT d.TenantId FROM dbo.TenantDomain d JOIN dbo.Tenant t ON t.Id = d.TenantId
        WHERE d.Host = CAST($host AS VARCHAR(255)) AND t.Status = 'ACTIVE'`,
        { host },
      );
      return row ? row.TenantId : null;
    },
    { level: 'debug' }, // one per uncached host: routine, not an audit event
  );
  c.known.delete(host);
  c.unknown.delete(host);
  const entries = tenantId === null ? c.unknown : c.known;
  entries.set(host, { tenantId, expiresAt: c.now() + HOST_CACHE_TTL_MS });
  while (entries.size > c.max) entries.delete(entries.keys().next().value);
  return tenantId;
}

/** Customer app: request host → tenant (Week 5). null if the host is unknown or suspended. */
async function resolveTenantByHost(rawHost) {
  const host = normaliseHost(rawHost);
  if (!host) return null;
  const c = hostCache;
  for (const entries of [c.known, c.unknown]) {
    const hit = entries.get(host);
    if (hit && hit.expiresAt > c.now()) {
      entries.delete(host); // re-insert: Map order is the LRU order
      entries.set(host, hit);
      return hit.tenantId;
    }
  }
  let lookup = c.lookups.get(host);
  if (!lookup) {
    // Others wait for it too, so it goes on when the visitor who asked first has left.
    lookup = withoutRequestSignal(() => lookUpHost(host, c)).finally(() => c.lookups.delete(host));
    c.lookups.set(host, lookup);
  }
  return lookup;
}

// ---- payment gateway -------------------------------------------------------------------------

/**
 * The account a gateway's message names in its address, with its sealed keys. Also one that isn't used for new payments
 * any more, and one of a suspended company: money that was taken must still end as a ticket or a refund.
 */
function findPaymentAccount({ publicId, provider, environment }) {
  // The message has to be stored even when its sender hangs up.
  return withoutRequestSignal(
    () =>
      withSystemContext(
        'payment:webhook-account',
        async () => {
          const [row] = await select(
            `SELECT Id, TenantId, Provider, Environment, MerchantId, SecretEncrypted, SecretOldEncrypted,
                TenantId AS AccountTenantId, PublicId AS AccountPublicId
           FROM dbo.PaymentGatewayConfig
          WHERE PublicId = CAST($publicId AS UNIQUEIDENTIFIER) AND Provider = $provider AND Environment = $environment`,
            { publicId, provider, environment },
          );
          return row || null;
        },
        { level: 'debug' },
      ), // one per message: routine, not an audit event
  );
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
     VALUES ($tenantId, $userId, $action, 'Auth', $entityId, $details, $ip, $requestId)`,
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
  findOwnPassword,
  changeOwnPassword,
  loadPlatformAdmin,
  resolveTenantByHost,
  clearHostCache,
  normaliseHost,
  HOST_CACHE_TTL_MS,
  findPaymentAccount,
  recordAuthAudit,
};
