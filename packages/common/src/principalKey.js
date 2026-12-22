'use strict';

/** The principal a request runs as (`staff:5`, `customer:9`, `partner:2`); undefined without one. */
function principalKeyOf(ctx) {
  if (!ctx || !ctx.principalType) return undefined;
  const id = ctx.userId || ctx.customerId || ctx.partnerId;
  return Number.isSafeInteger(id) ? `${ctx.principalType}:${id}` : undefined;
}

module.exports = { principalKeyOf };
