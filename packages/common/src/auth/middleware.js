'use strict';
// authenticate → tenantContext → authorize(module, action). Services receive req.ctx, never req.
const { UnauthenticatedError, ForbiddenError } = require('../errors');
const { MODULES, ACTIONS, PRINCIPAL_TYPES } = require('../constants');

const BEARER = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/;

/**
 * @param {object} o
 * @param {{ verifyAccess: Function }} o.tokens
 * @param {string} [o.audience] 'staff' | 'customer' | 'guest'
 * @param {(claims, req) => Promise<object>} o.loadPrincipal reloads the principal from the DB
 */
function authenticate({ tokens, audience = PRINCIPAL_TYPES.STAFF, loadPrincipal }) {
  if (!tokens || !loadPrincipal) throw new Error('authenticate(): tokens and loadPrincipal are required');
  // A guest session has claims of its own, so neither kind of token is ever read as the other.
  const read =
    audience === PRINCIPAL_TYPES.GUEST
      ? (token) => tokens.verifyGuest(token)
      : (token) => tokens.verifyAccess(token, audience);
  return async function authenticateMiddleware(req, res, next) {
    try {
      const m = BEARER.exec(req.get('authorization') || '');
      if (!m) throw new UnauthenticatedError();
      const claims = read(m[1]);
      req.principal = await loadPrincipal(claims, req);
      req.principalType = audience;
      next();
    } catch (err) {
      next(err);
    }
  };
}

/** Builds req.ctx from the authenticated principal only (never from body/query/headers). */
function tenantContext() {
  return function tenantContextMiddleware(req, res, next) {
    const p = req.principal;
    if (!p) return next(new UnauthenticatedError());
    req.ctx = Object.freeze({
      tenantId: p.tenantId,
      principalType: req.principalType,
      userId: p.userId,
      guestSessionId: p.guestSessionId,
      isPlatformAdmin: Boolean(p.isPlatformAdmin),
      roles: p.roles,
      permissions: p.permissions,
      // null = every cinema of the tenant (tenant-wide role, D38); an array = only those. A
      // principal without the field (a loader that forgot it) sees no cinema: fail closed.
      cinemaIds: p.cinemaIds === null ? null : Object.freeze([...(p.cinemaIds || [])]),
      requestId: req.id,
      ip: req.ip,
    });
    next();
  };
}

/** Permission check. Module/action names are validated when the route is mounted (typo = boot failure). */
function authorize(module, action) {
  return authorize.any([module], action);
}

/** Whether the caller holds a permission: for a service that answers readers with less (N8, N9). */
const holds = (ctx, module, action) => (ctx.permissions?.[module] || []).includes(action);

/**
 * Like authorize(), satisfied by the action on any one of several modules (shared reference data).
 * `action` may be a list: any one of them is enough (e.g. an upload for a new or an edited record).
 */
authorize.any = function authorizeAny(modules, action) {
  if (!modules.length) throw new Error('authorize(): no module');
  for (const module of modules)
    if (!Object.prototype.hasOwnProperty.call(MODULES, module))
      throw new Error(`authorize(): unknown module "${module}"`);
  const actions = [].concat(action);
  if (!actions.length) throw new Error('authorize(): no action');
  for (const a of actions)
    if (!Object.prototype.hasOwnProperty.call(ACTIONS, a))
      throw new Error(`authorize(): unknown action "${a}"`);
  return function authorizeMiddleware(req, res, next) {
    const ctx = req.ctx;
    if (!ctx) return next(new UnauthenticatedError());
    // Platform admins act on tenants only through /platform/* routes.
    if (ctx.isPlatformAdmin || !Number.isSafeInteger(ctx.tenantId)) return next(new ForbiddenError());
    const granted = ctx.permissions || {};
    if (!modules.some((module) => (granted[module] || []).some((a) => actions.includes(a))))
      return next(new ForbiddenError());
    next();
  };
};

/** For routes about the caller themself (e.g. /auth/me): any authenticated principal. */
authorize.self = function authorizeSelf() {
  return function authorizeSelfMiddleware(req, res, next) {
    next(req.ctx ? undefined : new UnauthenticatedError());
  };
};

/** /platform/* routes. */
function requirePlatformAdmin() {
  return function requirePlatformAdminMiddleware(req, res, next) {
    if (!req.ctx) return next(new UnauthenticatedError()); // not signed in → 401 (R14)
    return next(req.ctx.isPlatformAdmin ? undefined : new ForbiddenError());
  };
}

module.exports = { authenticate, tenantContext, authorize, holds, requirePlatformAdmin };
