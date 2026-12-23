'use strict';
// audit(ctx, { action, entity, entityId, before, after }) — writes AuditLog inside the CALLER's
// transaction (so the audit row commits or rolls back with the change). Sensitive fields redacted.
const { getModels, currentTransaction } = require('@cbp/db');
const { redact } = require('./logger');

const MAX_JSON = 100000;
// A57: a 1000-seat block must not write 1000 labels into every audit row: arrays longer than
// this keep their first MAX_ITEMS entries plus the total.
const MAX_ITEMS = 100;
// N10: a list replaced by a save (before and after) keeps what CHANGED instead, up to this many
// entries a side: the old rows are gone from their table, so the audit row is their only copy.
const MAX_CHANGED = 1000;

function capArrays(value, depth = 0) {
  if (
    depth > 8 ||
    value === null ||
    typeof value !== 'object' ||
    value instanceof ChangedList ||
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

const isPlain = (v) =>
  v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && !Buffer.isBuffer(v);

/** Entries of `list` that `other` doesn't have (each occurrence counts once). */
function onlyIn(list, other) {
  const left = new Map();
  for (const v of other) {
    const k = JSON.stringify(v);
    left.set(k, (left.get(k) || 0) + 1);
  }
  return list.filter((v) => {
    const k = JSON.stringify(v);
    const n = left.get(k) || 0;
    if (n) left.set(k, n - 1);
    return !n;
  });
}
const changedPart = (list, other) => {
  const changed = onlyIn(list, other);
  return new ChangedList({
    changed: changed.slice(0, MAX_CHANGED).map((v) => capArrays(v, 1)),
    ...(changed.length > MAX_CHANGED ? { changedTotal: changed.length } : {}),
    total: list.length,
  });
};
/** Already cut: capArrays leaves it alone. */
class ChangedList {
  constructor(value) {
    Object.assign(this, value);
  }
}

/** Long lists present on both sides → only the entries that differ. Short ones stay whole. */
function keepChanges(before, after, depth = 0) {
  if (Array.isArray(before) && Array.isArray(after))
    return before.length > MAX_ITEMS || after.length > MAX_ITEMS
      ? [changedPart(before, after), changedPart(after, before)]
      : [before, after];
  if (depth > 8 || !isPlain(before) || !isPlain(after)) return [before, after];
  const b = { ...before };
  const a = { ...after };
  for (const k of Object.keys(b)) if (Object.hasOwn(a, k)) [b[k], a[k]] = keepChanges(b[k], a[k], depth + 1);
  return [b, a];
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
  [before, after] = keepChanges(before, after);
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

module.exports = { audit, MAX_ITEMS, MAX_CHANGED };
