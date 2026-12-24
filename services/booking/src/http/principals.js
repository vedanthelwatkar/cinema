'use strict';
// Who calls the booking service (D113). The company comes from the web address the request was sent to; a guest's
// token must belong to that same company. Only the Host header counts, which the proxy passes on: Express's
// req.hostname would prefer X-Forwarded-Host, a header any client can send.
const { withTransaction, getSequelize, QueryTypes } = require('@cbp/db');
const { resolveTenantByHost } = require('@cbp/db/system');
const { authenticate } = require('@cbp/common/auth/middleware');
const { NotFoundError, UnauthenticatedError } = require('@cbp/common/errors');
const { PRINCIPAL_TYPES } = require('@cbp/common/constants');

// The company's state is asked again: the address lookup may be 45 seconds old.
const SESSION_SQL = `SELECT g.Id FROM dbo.GuestSession g
  JOIN dbo.Tenant t ON t.Id = g.TenantId AND t.Status = 'ACTIVE'
 WHERE g.TenantId = $tenantId AND g.PublicId = CAST($sessionId AS UNIQUEIDENTIFIER) AND g.ExpiresAtUtc > SYSUTCDATETIME();`;

/** Everyone on a company's web address. Unknown address or suspended company: 404. */
function visitor(resolveHost = resolveTenantByHost) {
  return async function visitorMiddleware(req, res, next) {
    const tenantId = await resolveHost(req.get('host'));
    if (!tenantId) return next(new NotFoundError('There is no cinema at this web address.'));
    req.principal = Object.freeze({ tenantId, cinemaIds: null });
    req.principalType = PRINCIPAL_TYPES.VISITOR;
    return next();
  };
}

/** Runs after visitor(): the session must be of the company whose address was called, else 401. */
async function loadGuest(claims, req) {
  if (claims.tenantId !== req.principal.tenantId) throw new UnauthenticatedError();
  const [session] = await withTransaction({ tenantId: claims.tenantId }, () =>
    getSequelize().query(SESSION_SQL, { bind: claims, type: QueryTypes.SELECT }),
  );
  if (!session) throw new UnauthenticatedError();
  // null = every cinema: a guest may buy in any of the company's cinemas.
  return Object.freeze({ tenantId: claims.tenantId, guestSessionId: session.Id, cinemaIds: null });
}

/** @returns {Function[]} the middlewares of a route for guests */
const guest = ({ tokens, resolveHost, loadPrincipal = loadGuest }) => [
  visitor(resolveHost),
  authenticate({ tokens, audience: PRINCIPAL_TYPES.GUEST, loadPrincipal }),
];

module.exports = { visitor, guest };
