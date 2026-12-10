'use strict';
// audit(ctx, { action, entity, entityId, before, after }) — writes AuditLog inside the CALLER's
// transaction (so the audit row commits or rolls back with the change). Sensitive fields redacted.
const { getModels, currentTransaction } = require('@cbp/db');
const { redact } = require('./logger');

const MAX_JSON = 100000;
// A57: a 1000-seat block must not write 1000 labels into every audit row: arrays longer than
// this keep their first MAX_ITEMS entries plus the total.
const MAX_ITEMS = 100;

function capArrays(value, depth = 0) {
  if (
    depth > 8 ||
    value === null ||
    typeof value !== 'object' ||
    value instanceof Date ||
    Buffer.isBuffer(value)
  )
    return value;
  if (Array.isArray(value)) {
    const head = value.slice(0, MAX_ITEMS).map((v) => capArrays(v, depth + 1));
    return value.length > MAX_ITEMS ? { first: head, total: value.length } : head;
  }
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, capArrays(v, depth + 1)]));
}

function toJson(value) {
  if (value === undefined || value === null) return null;
  const s = JSON.stringify(redact(capArrays(value)));
  return s.length > MAX_JSON ? JSON.stringify({ truncated: true }) : s;
}

async function audit(ctx, { action, entity, entityId, before, after }) {
  const transaction = currentTransaction();
  if (!transaction) throw new Error('audit() must run inside the caller’s withTransaction/withSystemContext');
  if (!action || !entity) throw new Error('audit(): action and entity are required');
  const { AuditLog } = getModels();
  await AuditLog.create(
    {
      TenantId: ctx && Number.isInteger(ctx.tenantId) ? ctx.tenantId : null,
      UserId: ctx && Number.isInteger(ctx.userId) ? ctx.userId : null,
      Action: String(action).slice(0, 50),
      Entity: String(entity).slice(0, 50),
      EntityId: entityId === undefined || entityId === null ? null : String(entityId).slice(0, 64),
      BeforeJson: toJson(before),
      AfterJson: toJson(after),
      Ip: ctx && ctx.ip ? String(ctx.ip).slice(0, 45) : null,
      RequestId: ctx && ctx.requestId ? String(ctx.requestId).slice(0, 64) : null,
      AtUtc: new Date(),
    },
    { transaction },
  );
}

module.exports = { audit, MAX_ITEMS };
