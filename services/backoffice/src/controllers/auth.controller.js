'use strict';
// Thin: map req → service → response. The refresh token travels only in an httpOnly cookie.
const { UnauthenticatedError, ForbiddenError } = require('@cbp/common/errors');

const REFRESH_COOKIE = 'cbp_rt';
const COOKIE_PATH = '/api/admin/auth';

function cookieOptions(maxAgeSeconds) {
  return {
    httpOnly: true,
    secure: true,
    sameSite: 'strict',
    path: COOKIE_PATH,
    maxAge: maxAgeSeconds * 1000,
  };
}

function createAuthController(service, env) {
  const meta = (req) => ({ ip: req.ip, requestId: req.id });
  const setRefresh = (res, raw) =>
    res.cookie(REFRESH_COOKIE, raw, cookieOptions(env.REFRESH_TOKEN_TTL_SECONDS));
  const clearRefresh = (res) => res.clearCookie(REFRESH_COOKIE, { ...cookieOptions(0), maxAge: undefined });

  return {
    async login(req, res) {
      const out = await service.login(req.body, meta(req));
      setRefresh(res, out.refreshToken);
      res.status(200).json(out.body);
    },
    async refresh(req, res) {
      try {
        const out = await service.refresh(req.cookies[REFRESH_COOKIE], meta(req));
        setRefresh(res, out.refreshToken);
        res.status(200).json(out.body);
      } catch (err) {
        // Only when the session is refused: after a 5xx the same cookie still works on a retry.
        if (err instanceof UnauthenticatedError || err instanceof ForbiddenError) clearRefresh(res);
        throw err;
      }
    },
    async logout(req, res) {
      await service.logout(req.cookies[REFRESH_COOKIE], meta(req));
      clearRefresh(res);
      res.status(204).end();
    },
    async forgotPassword(req, res) {
      res.status(202).json(await service.forgotPassword(req.body, meta(req)));
    },
    async resetPassword(req, res) {
      res.status(200).json(await service.resetPassword(req.body, meta(req)));
    },
    async me(req, res) {
      res.status(200).json(service.me(req.ctx, req.principal));
    },
  };
}

module.exports = { createAuthController, REFRESH_COOKIE, COOKIE_PATH };
