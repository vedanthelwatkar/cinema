'use strict';
// Idempotency-Key middleware (docs/api-conventions.md → Idempotency, D14, D22).
//
//  1. requestHash = sha256(method + path + canonicalJson(body)).
//  2. INSERT IdempotencyKey (TenantId, PrincipalKey, Scope, Key, …, IN_PROGRESS) in its own short
//     transaction. On a unique-key clash read the existing row:
//       same hash + DONE        → replay the stored status + body
//       same hash + IN_PROGRESS → 409 IDEMPOTENCY_IN_PROGRESS
//       different hash          → 409 IDEMPOTENCY_KEY_REUSED
//  3. Handlers that write use respondIdempotent(). Its business transaction first takes an
//     update lock on the key row (still IN_PROGRESS, or the handler is refused), then stores the
//     response + DONE in that SAME transaction. Required-key routes must use it: a 2xx that
//     bypasses it is logged at error level, and fails the request under NODE_ENV=test. On
//     optional-key routes a response that did not go through it is finalised when it is ended,
//     before it is sent, in a transaction of its own (never the handler's, A4.20): a 5xx deletes
//     the row (only while still IN_PROGRESS) so the client may retry, waiting at most
//     releaseWaitMs before the 5xx goes out (A52); a 2xx/4xx is stored as DONE. A non-JSON body
//     is stored as "not replayable" (409 on replay, never a 2xx with a null body; A33).
//     On required-key routes a client that disconnects before any answer releases the key: the
//     handler's respondIdempotent then finds no IN_PROGRESS row and does not run (A33).
//  4. An expired row, or an IN_PROGRESS row older than the abandon threshold, is reclaimed with a
//     compare-and-set DELETE. A request whose handler is still inside its business transaction
//     holds the row lock, so the DELETE waits, finds the row DONE and deletes nothing: the
//     retry replays instead of running the handler twice. Request, DB and outbound timeouts are
//     bounded well under the threshold at boot (env.js → IDEMPOTENCY_STALE_SECONDS).
// Concurrent requests with one key: the claim INSERT commits in its own short transaction. A
// second INSERT either waits for that commit (if it lands while the first is still open) or
// sees the committed row. Either way it hits the unique constraint, reads IN_PROGRESS and gets
// 409, so exactly one handler runs.
const { createHash } = require('node:crypto');
const {
  withTransaction,
  withDetachedTransaction,
  getSequelize,
  QueryTypes,
  UniqueConstraintError,
  isDeadlock,
} = require('@cbp/db');
const { ValidationError, ConflictError, CODES } = require('./errors');
const { logger } = require('./logger');
const { principalKeyOf } = require('./principalKey');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TTL_HOURS = 24;
// An IN_PROGRESS row older than this was abandoned (crash). Set at boot from
// env.IDEMPOTENCY_STALE_SECONDS via configureIdempotency(); a route may override it (tests).
let staleSecondsDefault = 300;
// NODE_ENV=test: a required-key route answering 2xx without respondIdempotent fails loudly.
let strictFinalize = false;
const MAX_CLAIM_ATTEMPTS = 3;
const MAX_STORED_BODY = 64 * 1024; // UTF-8 bytes (A52)
// A52: the longest a 5xx waits for its key release before it is sent; the release goes on behind.
const RELEASE_WAIT_MS = 2000;

/**
 * Key-order-independent JSON, otherwise as JSON.stringify: a Date (validate() has already
 * converted date fields) or a Buffer hashes through its toJSON, and undefined keys are omitted.
 */
function canonicalJson(value) {
  if (value && typeof value.toJSON === 'function') return canonicalJson(value.toJSON());
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

function requestHash(method, path, body) {
  return createHash('sha256')
    .update(`${method.toUpperCase()}\n${path}\n${canonicalJson(body === undefined ? {} : body)}`, 'utf8')
    .digest('hex');
}

function requiredPrincipalKey(ctx) {
  const key = principalKeyOf(ctx);
  if (!key) throw new Error('idempotency: ctx has no principal');
  return key;
}

// Values travel as parameters (`bind`), never as text in the statement (F11).
const q = (sql, bind, type = QueryTypes.SELECT) => getSequelize().query(sql, { bind, type });

const INSERT_SQL = `
INSERT INTO dbo.IdempotencyKey (TenantId, PrincipalKey, Scope, [Key], RequestHash, Status, ExpiresAtUtc)
OUTPUT INSERTED.Id AS id
VALUES ($tenantId, $principalKey, $scope, $key, $hash, 'IN_PROGRESS', DATEADD(HOUR, $ttlHours, SYSUTCDATETIME()));`;

// R18/A46: JS strings bind as NVARCHAR; against these VARCHAR key columns that forces a
// CONVERT_IMPLICIT scan under SQL_* collations. Each parameter is cast to VARCHAR one character
// wider than its column, so the seek stays a seek and an over-long value can never be truncated
// into a match (it simply finds nothing).
const SELECT_SQL = `
SELECT Id, RequestHash, Status, ResponseCode, ResponseBody,
       CASE WHEN ExpiresAtUtc <= SYSUTCDATETIME() THEN 1 ELSE 0 END AS Expired,
       CASE WHEN Status = 'IN_PROGRESS' AND CreatedAtUtc <= DATEADD(SECOND, 0 - $staleSeconds, SYSUTCDATETIME()) THEN 1 ELSE 0 END AS Stale
FROM dbo.IdempotencyKey
WHERE TenantId = $tenantId
  AND PrincipalKey = CAST($principalKey AS VARCHAR(41))
  AND Scope = CAST($scope AS VARCHAR(151))
  AND [Key] = CAST($key AS VARCHAR(65));`;

// Compare-and-set reclaim: deletes only if the row is STILL expired or abandoned at the time of
// the delete. READCOMMITTEDLOCK makes it wait for a business transaction holding the row.
const RECLAIM_SQL = `
DELETE FROM dbo.IdempotencyKey WITH (READCOMMITTEDLOCK)
WHERE TenantId = $tenantId AND Id = $id
  AND (ExpiresAtUtc <= SYSUTCDATETIME()
       OR (Status = 'IN_PROGRESS' AND CreatedAtUtc <= DATEADD(SECOND, 0 - $staleSeconds, SYSUTCDATETIME())));`;

// 5xx cleanup: never removes a row that another path already finalised.
const RELEASE_SQL = `
DELETE FROM dbo.IdempotencyKey WITH (READCOMMITTEDLOCK)
WHERE TenantId = $tenantId AND Id = $id AND Status = 'IN_PROGRESS';`;

// First statement of the business transaction: pin the claim. 0 rows → our claim was
// reclaimed as abandoned (or finalised elsewhere) and the handler must not run.
const LOCK_SQL = `
SELECT Id FROM dbo.IdempotencyKey WITH (UPDLOCK, ROWLOCK, READCOMMITTEDLOCK)
WHERE TenantId = $tenantId AND Id = $id AND Status = 'IN_PROGRESS';`;

const DONE_SQL = `
UPDATE dbo.IdempotencyKey SET Status = 'DONE', ResponseCode = $code, ResponseBody = $body
WHERE TenantId = $tenantId AND Id = $id AND Status = 'IN_PROGRESS';`;

async function tryInsert(ctx, rec) {
  return withTransaction(ctx, async () => {
    const [row] = await q(INSERT_SQL, rec);
    return row.id;
  });
}

const affectedRows = (result) => (Array.isArray(result) ? result[1] : result);

const inProgress = () =>
  new ConflictError(
    CODES.IDEMPOTENCY_IN_PROGRESS,
    'A request with this Idempotency-Key is still in progress. Retry shortly.',
  );

async function claim(ctx, rec) {
  for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS; attempt += 1) {
    try {
      return { id: await tryInsert(ctx, rec) };
    } catch (err) {
      if (!(err instanceof UniqueConstraintError)) throw err;
    }
    const existing = await withTransaction(ctx, async () => (await q(SELECT_SQL, rec))[0]);
    if (!existing) continue; // deleted in between (5xx cleanup) → try again
    if (existing.Expired || existing.Stale) {
      // Whether it is reclaimed or not (0 rows: finalised or retried meanwhile), the next
      // attempt re-reads and decides again. Attempts are bounded.
      try {
        await withTransaction(ctx, () =>
          q(
            RECLAIM_SQL,
            { tenantId: rec.tenantId, id: existing.Id, staleSeconds: rec.staleSeconds },
            QueryTypes.DELETE,
          ),
        );
      } catch (err) {
        // A deadlock with the purge job deleting the same expired row (it walks the ExpiresAtUtc
        // index first, we the clustered key): the next attempt re-reads and finds it gone.
        if (!isDeadlock(err)) throw err;
      }
      continue;
    }
    if (existing.RequestHash !== rec.hash) {
      throw new ConflictError(
        CODES.IDEMPOTENCY_KEY_REUSED,
        'This Idempotency-Key was used for a different request.',
      );
    }
    if (existing.Status === 'DONE') {
      if (existing.ResponseBody === TOO_LARGE || existing.ResponseBody === NOT_JSON)
        throw new ConflictError(
          CODES.IDEMPOTENCY_RESPONSE_UNAVAILABLE,
          'This request was already answered, but its response cannot be replayed. Read the resource instead.',
          { originalStatus: existing.ResponseCode },
        );
      // A52: the stored text goes out as is; no parse and re-stringify on the replay path.
      return { replay: { code: existing.ResponseCode, text: existing.ResponseBody } };
    }
    throw inProgress();
  }
  throw inProgress();
}

// A body too large to store is stored as this marker; its replay is a 409, never the original
// 2xx status with a body that isn't the original's.
const TOO_LARGE = '{"__idempotencyTooLarge":true}';
// A33: a body that wasn't sent through res.json (text, CSV, a file) is not stored at all.
const NOT_JSON = '{"__idempotencyNotJson":true}';

function serialise(body) {
  const s = JSON.stringify(body === undefined ? null : body);
  return Buffer.byteLength(s, 'utf8') > MAX_STORED_BODY ? TOO_LARGE : s;
}

const hasBody = (chunk) =>
  chunk !== undefined && chunk !== null && typeof chunk !== 'function' && chunk.length > 0;

/** Store DONE inside the current (business) transaction. */
async function storeDone(handle, code, body) {
  const affected = await q(
    DONE_SQL,
    { tenantId: handle.tenantId, id: handle.id, code, body: serialise(body) },
    QueryTypes.UPDATE,
  );
  if (affectedRows(affected) !== 1) throw new Error('idempotency: key row was not IN_PROGRESS');
}

/** Called once at boot (buildApp) with the validated env. */
function configureIdempotency({ staleSeconds, nodeEnv }) {
  if (staleSeconds !== undefined) {
    if (!Number.isSafeInteger(staleSeconds) || staleSeconds < 1)
      throw new Error('idempotency: staleSeconds must be a positive integer');
    staleSecondsDefault = staleSeconds;
  }
  if (nodeEnv !== undefined) strictFinalize = nodeEnv === 'test';
}

/**
 * @param {{ required?: boolean, scope?: string, staleSeconds?: number }} [opts]
 *   required: reject requests without the header (booking/payment/partner/stock flows)
 *   scope: override the default "<METHOD> <route pattern>"
 *   staleSeconds: override the abandon threshold (tests only)
 *   releaseWaitMs: override how long a 5xx waits for its key release (tests only)
 */
function idempotency({ required = true, scope, staleSeconds, releaseWaitMs = RELEASE_WAIT_MS } = {}) {
  return async function idempotencyMiddleware(req, res, next) {
    try {
      const key = req.get('idempotency-key');
      if (!key) {
        if (!required) return next();
        throw new ValidationError('Idempotency-Key header is required.', [
          { path: 'headers.idempotency-key', message: 'required', type: 'any.required' },
        ]);
      }
      if (!UUID.test(key)) {
        throw new ValidationError('Idempotency-Key must be a UUID.', [
          { path: 'headers.idempotency-key', message: 'must be a UUID', type: 'string.guid' },
        ]);
      }
      const ctx = req.ctx;
      if (!ctx || !Number.isSafeInteger(ctx.tenantId))
        throw new Error('idempotency: mount after tenantContext');
      const rec = {
        tenantId: ctx.tenantId,
        principalKey: requiredPrincipalKey(ctx),
        scope: (
          scope ||
          `${req.method} ${req.routerBase || req.baseUrl || ''}${req.route ? req.route.path : req.path}`
        ).slice(0, 150),
        key: key.toLowerCase(),
        hash: requestHash(req.method, req.originalUrl, req.body),
        ttlHours: TTL_HOURS,
        staleSeconds: staleSeconds || staleSecondsDefault,
      };
      const result = await claim(ctx, rec);
      if (result.replay) {
        res.set('Idempotent-Replayed', 'true');
        res.status(result.replay.code);
        if (result.replay.text === null || result.replay.text === undefined) return res.end();
        return res.type('application/json').send(result.replay.text);
      }

      const handle = { id: result.id, tenantId: ctx.tenantId, finalized: false };
      req.idempotency = handle;
      let captured;
      let viaJson = false;
      let ending = false;
      const route = rec.scope;
      const bypassed = () => required && !handle.finalized && res.statusCode >= 200 && res.statusCode < 300;
      const notFinalised = () => {
        // Test builds: make the route's own tests fail instead of shipping a write whose DONE is
        // stored outside its business transaction (A33: res.json, res.send and res.end alike).
        logger.error('idempotent write answered without respondIdempotent', { route, requestId: req.id });
        res.status(500);
        return {
          error: {
            code: CODES.IDEMPOTENCY_NOT_FINALISED,
            message: `${route} must use respondIdempotent()`,
            requestId: req.id,
          },
        };
      };
      const json = res.json.bind(res);
      res.json = (body) => {
        if (ending) return res.end();
        captured = bypassed() && strictFinalize ? notFinalised() : body;
        viaJson = true;
        return json(captured);
      };
      // Fallback finalisation (responses that didn't go through respondIdempotent): runs when
      // the response is ended (res.json/res.send/res.end all end here) and BEFORE it is sent, so
      // an immediate retry sees DONE (or no row) instead of a 409, and a client that has gone
      // away doesn't leave the key IN_PROGRESS (nothing waits for 'finish').
      // While finalisation runs the real end is held back, so res.headersSent is still false:
      // `res.locals.responseEnding` tells the error handler a response is already on its way, and
      // any later end (a handler that answered, then threw) is dropped with the status and headers
      // of the first answer restored, so the client gets exactly the response that was stored.
      const end = res.end.bind(res);
      res.end = (...args) => {
        if (ending) {
          logger.warn('second response ignored while the first is finalised', { route, requestId: req.id });
          return res;
        }
        if (handle.finalized) return end(...args);
        ending = true;
        res.locals.responseEnding = true;
        // F7: a streamed answer (res.write before res.end) has its status and headers on the wire
        // already: they can be neither replaced nor restored, and the body can't be swapped.
        const streamed = res.headersSent;
        if (bypassed()) {
          if (strictFinalize && !streamed) {
            captured = notFinalised();
            viaJson = true;
            const text = JSON.stringify(captured);
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('Content-Length', Buffer.byteLength(text));
            args = [text];
          } else {
            logger.error('idempotent write answered without respondIdempotent', { route, requestId: req.id });
          }
        }
        const headers = res.getHeaders();
        handle.finalized = true;
        const code = res.statusCode;
        // A 499 (the client left before an answer) is not an answer either: release like a 5xx, so
        // the client's retry runs instead of replaying "you left" for 24 h.
        const release = code >= 500 || code === 499;
        let stored = null; // an empty answer (204, res.end()) replays as an empty answer
        if (viaJson) stored = serialise(captured);
        else if (streamed || hasBody(args[0])) stored = NOT_JSON; // F7: chunks already written
        // A4.20: a transaction of its own, never the handler's (which may still roll back), and
        // outside the request signal (the deadline may have passed; the client may be gone).
        const work = release
          ? withDetachedTransaction(ctx, () =>
              q(RELEASE_SQL, { tenantId: ctx.tenantId, id: handle.id }, QueryTypes.DELETE),
            )
          : withDetachedTransaction(ctx, () =>
              q(DONE_SQL, { tenantId: ctx.tenantId, id: handle.id, code, body: stored }, QueryTypes.UPDATE),
            );
        const logged = work.catch((err) =>
          logger.error('idempotency finalise failed', { err, requestId: req.id }),
        );
        // A52: a 5xx is not held hostage by a slow release (the pool is likely why it failed);
        // the release goes on behind it, and stale reclaim covers it if it never lands.
        let timer;
        const bounded = release
          ? Promise.race([logged, new Promise((r) => (timer = setTimeout(r, releaseWaitMs)))])
          : logged;
        // F7: never a rejected promise nobody handles. A throw here (headers restored after the
        // stream started, a socket already destroyed) would also leave the response unended.
        bounded
          .finally(() => {
            clearTimeout(timer);
            if (!res.headersSent) {
              res.statusCode = code;
              for (const name of res.getHeaderNames()) if (!(name in headers)) res.removeHeader(name);
              for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
            }
            end(...args);
          })
          .catch((err) => {
            logger.error('idempotent response could not be sent', { err, route, requestId: req.id });
            if (!res.writableEnded) res.destroy(err);
          });
        return res;
      };
      // A33: a required-key client that leaves before any answer: release the key now instead of
      // leaving it IN_PROGRESS until stale. Safe because required routes write through
      // respondIdempotent: its business transaction holds the row (UPDLOCK), so this DELETE waits
      // for it and then finds DONE; a handler that hasn't started finds no row and doesn't run.
      // Optional-key routes may write without that lock, so theirs waits for stale reclaim.
      if (required) {
        res.once('close', () => {
          if (handle.finalized || ending) return;
          handle.finalized = true;
          withDetachedTransaction(ctx, () =>
            q(RELEASE_SQL, { tenantId: ctx.tenantId, id: handle.id }, QueryTypes.DELETE),
          ).catch((err) =>
            logger.error('idempotency release after disconnect failed', { err, requestId: req.id }),
          );
        });
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}

/**
 * Run `fn` in the request's tenant transaction, store the response as DONE in that same
 * transaction, then send it. Use in controllers of idempotent write routes.
 */
async function respondIdempotent(req, res, status, fn) {
  const body = await withTransaction(req.ctx, async () => {
    if (req.idempotency) {
      const locked = await q(LOCK_SQL, { tenantId: req.idempotency.tenantId, id: req.idempotency.id });
      if (locked.length !== 1) {
        // Reclaimed as abandoned by a retry (which now owns the key), so this handler must not
        // run. Nothing to clean up.
        req.idempotency.finalized = true;
        throw inProgress();
      }
    }
    const out = await fn();
    if (req.idempotency) await storeDone(req.idempotency, status, out);
    return out;
  });
  // Only after COMMIT: if the commit fails the row is back to IN_PROGRESS and the
  // finish handler must still clean it up (5xx → delete).
  if (req.idempotency) req.idempotency.finalized = true;
  return res.status(status).json(body);
}

module.exports = {
  idempotency,
  configureIdempotency,
  respondIdempotent,
  requestHash,
  canonicalJson,
  IDEMPOTENCY_KEY_PATTERN: UUID,
};
