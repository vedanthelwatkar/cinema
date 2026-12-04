'use strict';
// Idempotency-Key middleware (docs/api-conventions.md → Idempotency, D14, D22).
//
//  1. requestHash = sha256(method + path + canonicalJson(body)).
//  2. INSERT IdempotencyKey (TenantId, PrincipalKey, Scope, Key, …, IN_PROGRESS) in its own short
//     transaction. On a unique-key clash read the existing row:
//       same hash + DONE        → replay the stored status + body
//       same hash + IN_PROGRESS → 409 IDEMPOTENCY_IN_PROGRESS
//       different hash          → 409 IDEMPOTENCY_KEY_REUSED
//  3. Handlers that write use respondIdempotent(), which stores the response + DONE inside the
//     SAME transaction as the business write. Anything else is finalised when the response
//     finishes: a 5xx deletes the row (client may retry); a 2xx/4xx is stored as DONE.
// Concurrent requests with one key: the second INSERT waits on the first's key lock, then hits
// the unique constraint → exactly one handler runs.
const { createHash } = require('node:crypto');
const { withTransaction, getSequelize, QueryTypes, UniqueConstraintError } = require('@cbp/db');
const { ValidationError, ConflictError, CODES } = require('./errors');
const { logger } = require('./logger');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TTL_HOURS = 24;
const STALE_IN_PROGRESS_SECONDS = 300; // an IN_PROGRESS row older than this was abandoned (crash)
const MAX_STORED_BODY = 64 * 1024;

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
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

function principalKeyOf(ctx) {
  const id = ctx.userId || ctx.customerId || ctx.partnerId;
  if (!ctx.principalType || !Number.isSafeInteger(id)) throw new Error('idempotency: ctx has no principal');
  return `${ctx.principalType}:${id}`;
}

const q = (sql, replacements, type = QueryTypes.SELECT) => getSequelize().query(sql, { replacements, type });

const INSERT_SQL = `
INSERT INTO dbo.IdempotencyKey (TenantId, PrincipalKey, Scope, [Key], RequestHash, Status, ExpiresAtUtc)
OUTPUT INSERTED.Id AS id
VALUES (:tenantId, :principalKey, :scope, :key, :hash, 'IN_PROGRESS', DATEADD(HOUR, :ttlHours, SYSUTCDATETIME()));`;

const SELECT_SQL = `
SELECT Id, RequestHash, Status, ResponseCode, ResponseBody,
       CASE WHEN ExpiresAtUtc <= SYSUTCDATETIME() THEN 1 ELSE 0 END AS Expired,
       CASE WHEN Status = 'IN_PROGRESS' AND CreatedAtUtc <= DATEADD(SECOND, -:staleSeconds, SYSUTCDATETIME()) THEN 1 ELSE 0 END AS Stale
FROM dbo.IdempotencyKey
WHERE TenantId = :tenantId AND PrincipalKey = :principalKey AND Scope = :scope AND [Key] = :key;`;

const DELETE_SQL = 'DELETE FROM dbo.IdempotencyKey WHERE TenantId = :tenantId AND Id = :id';

const DONE_SQL = `
UPDATE dbo.IdempotencyKey SET Status = 'DONE', ResponseCode = :code, ResponseBody = :body
WHERE TenantId = :tenantId AND Id = :id AND Status = 'IN_PROGRESS';`;

async function tryInsert(ctx, rec) {
  return withTransaction(ctx, async () => {
    const [row] = await q(INSERT_SQL, rec);
    return row.id;
  });
}

async function claim(ctx, rec) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return { id: await tryInsert(ctx, rec) };
    } catch (err) {
      if (!(err instanceof UniqueConstraintError)) throw err;
    }
    const existing = await withTransaction(ctx, async () => (await q(SELECT_SQL, rec))[0]);
    if (!existing) continue; // deleted in between (5xx cleanup) → try again
    if (existing.Expired || existing.Stale) {
      await withTransaction(ctx, () =>
        q(DELETE_SQL, { tenantId: rec.tenantId, id: existing.Id }, QueryTypes.DELETE),
      );
      continue;
    }
    if (existing.RequestHash !== rec.hash) {
      throw new ConflictError(
        CODES.IDEMPOTENCY_KEY_REUSED,
        'This Idempotency-Key was used for a different request.',
      );
    }
    if (existing.Status === 'DONE') {
      return {
        replay: {
          code: existing.ResponseCode,
          body: existing.ResponseBody ? JSON.parse(existing.ResponseBody) : null,
        },
      };
    }
    throw new ConflictError(
      CODES.IDEMPOTENCY_IN_PROGRESS,
      'A request with this Idempotency-Key is still in progress. Retry shortly.',
    );
  }
  throw new ConflictError(
    CODES.IDEMPOTENCY_IN_PROGRESS,
    'A request with this Idempotency-Key is still in progress. Retry shortly.',
  );
}

function serialise(body) {
  const s = JSON.stringify(body === undefined ? null : body);
  return s.length > MAX_STORED_BODY ? JSON.stringify({ error: { code: 'RESPONSE_TOO_LARGE_TO_REPLAY' } }) : s;
}

/** Store DONE inside the current (business) transaction. */
async function storeDone(handle, code, body) {
  const affected = await q(
    DONE_SQL,
    { tenantId: handle.tenantId, id: handle.id, code, body: serialise(body) },
    QueryTypes.UPDATE,
  );
  const n = Array.isArray(affected) ? affected[1] : affected;
  if (n !== 1) throw new Error('idempotency: key row was not IN_PROGRESS');
}

/**
 * @param {{ required?: boolean, scope?: string }} [opts]
 *   required: reject requests without the header (booking/payment/partner/stock flows)
 *   scope: override the default "<METHOD> <route pattern>"
 */
function idempotency({ required = true, scope } = {}) {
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
        principalKey: principalKeyOf(ctx),
        scope: (
          scope || `${req.method} ${req.routerBase || ''}${req.route ? req.route.path : req.path}`
        ).slice(0, 150),
        key: key.toLowerCase(),
        hash: requestHash(req.method, req.originalUrl, req.body),
        ttlHours: TTL_HOURS,
        staleSeconds: STALE_IN_PROGRESS_SECONDS,
      };
      const result = await claim(ctx, rec);
      if (result.replay) {
        res.set('Idempotent-Replayed', 'true');
        return res.status(result.replay.code).json(result.replay.body);
      }

      const handle = { id: result.id, tenantId: ctx.tenantId, finalized: false };
      req.idempotency = handle;
      let captured;
      const json = res.json.bind(res);
      res.json = (body) => {
        captured = body;
        return json(body);
      };
      res.on('finish', () => {
        if (handle.finalized) return;
        handle.finalized = true;
        const code = res.statusCode;
        const work =
          code >= 500
            ? withTransaction(ctx, () =>
                q(DELETE_SQL, { tenantId: ctx.tenantId, id: handle.id }, QueryTypes.DELETE),
              )
            : withTransaction(ctx, () =>
                q(
                  DONE_SQL,
                  { tenantId: ctx.tenantId, id: handle.id, code, body: serialise(captured) },
                  QueryTypes.UPDATE,
                ),
              );
        work.catch((err) => logger.error('idempotency finalise failed', { err, requestId: req.id }));
      });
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
  respondIdempotent,
  requestHash,
  canonicalJson,
  IDEMPOTENCY_KEY_PATTERN: UUID,
};
