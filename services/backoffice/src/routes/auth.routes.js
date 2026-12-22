'use strict';
// /api/admin/auth — pre-login routes validate input and are rate-limited per IP;
// /me runs the full authenticate → tenantContext → authorize → validate chain.
const { createRouter } = require('@cbp/common/http/createRouter');
const { validate } = require('@cbp/common/validate');
const { authorize } = require('@cbp/common/auth/middleware');
const schemas = require('../validators/auth.validators');

/**
 * @openapi
 * components:
 *   schemas:
 *     LoginRequest:
 *       type: object
 *       required: [email, password]
 *       properties:
 *         email: { type: string, format: email, maxLength: 254 }
 *         password: { type: string, minLength: 1, maxLength: 200 }
 *     TokenResponse:
 *       type: object
 *       required: [accessToken, tokenType, expiresIn]
 *       properties:
 *         accessToken: { type: string }
 *         tokenType: { type: string, enum: [Bearer] }
 *         expiresIn: { type: integer, description: seconds }
 *     LoginResponse:
 *       allOf:
 *         - $ref: '#/components/schemas/TokenResponse'
 *         - type: object
 *           required: [user]
 *           properties:
 *             user:
 *               type: object
 *               required: [id, email, name, tenantId, isPlatformAdmin]
 *               properties:
 *                 id: { type: integer }
 *                 email: { type: string }
 *                 name: { type: string }
 *                 tenantId: { type: integer, nullable: true }
 *                 isPlatformAdmin: { type: boolean }
 *     MessageResponse:
 *       type: object
 *       required: [message]
 *       properties:
 *         message: { type: string }
 *     ForgotPasswordRequest:
 *       type: object
 *       required: [email]
 *       properties:
 *         email: { type: string, format: email, maxLength: 254 }
 *     ResetPasswordRequest:
 *       type: object
 *       required: [token, newPassword]
 *       properties:
 *         token: { type: string, pattern: '^[0-9a-fA-F]{64}$' }
 *         newPassword: { type: string, minLength: 1, maxLength: 200, description: 'policy: ≥ 10 chars, ≤ 72 bytes, not a common password' }
 *     Me:
 *       type: object
 *       required: [id, email, name, tenantId, isPlatformAdmin, roles, permissions, tenantWide]
 *       properties:
 *         id: { type: integer }
 *         email: { type: string }
 *         name: { type: string }
 *         tenantId: { type: integer, nullable: true }
 *         isPlatformAdmin: { type: boolean }
 *         tenantWide:
 *           type: boolean
 *           description: false for staff limited to some cinemas; they cannot change tax policies, roles, film rebates or a cinema's company, GSTIN override, state, time zone and business-day start
 *         roles: { type: array, items: { type: string } }
 *         permissions:
 *           type: object
 *           description: module → granted actions
 *           additionalProperties:
 *             type: array
 *             items: { type: string, enum: [read, edit, delete] }
 */
/**
 * @param {object} deps
 * @param {import('express').RequestHandler} deps.sameOrigin CSRF guard for the cookie-only routes (A7)
 */
function createAuthRouter({ controller, authenticate, tenantContext, limiters, sameOrigin }) {
  const router = createRouter();

  /**
   * @openapi
   * /api/admin/auth/login:
   *   post:
   *     tags: [Auth]
   *     summary: Staff login (email + password). Sets the refresh cookie. Wrong password, unknown, locked or inactive account all return the same 401.
   *     security: []
   *     requestBody:
   *       required: true
   *       content: { application/json: { schema: { $ref: '#/components/schemas/LoginRequest' } } }
   *     responses:
   *       200: { description: Signed in, content: { application/json: { schema: { $ref: '#/components/schemas/LoginResponse' } } } }
   *       400: { $ref: '#/components/responses/BadRequest' }
   *       401: { $ref: '#/components/responses/Unauthenticated' }
   *       429: { $ref: '#/components/responses/TooManyRequests' }
   */
  router.post('/login', limiters.login, validate(schemas.login), controller.login);

  /**
   * @openapi
   * /api/admin/auth/refresh:
   *   post:
   *     tags: [Auth]
   *     summary: Rotate the refresh cookie and get a new access token. Reusing an old token revokes the family. Needs Content-Type application/json and an allowed Origin.
   *     security: []
   *     responses:
   *       200: { description: New access token, content: { application/json: { schema: { $ref: '#/components/schemas/TokenResponse' } } } }
   *       401: { $ref: '#/components/responses/Unauthenticated' }
   *       403: { $ref: '#/components/responses/Forbidden' }
   *       429: { $ref: '#/components/responses/TooManyRequests' }
   */
  router.post('/refresh', limiters.refresh, sameOrigin, validate(schemas.refresh), controller.refresh);

  /**
   * @openapi
   * /api/admin/auth/logout:
   *   post:
   *     tags: [Auth]
   *     summary: Revoke the refresh cookie's whole token family and clear the cookie. Needs Content-Type application/json and an allowed Origin.
   *     security: []
   *     responses:
   *       204: { description: Signed out }
   *       403: { $ref: '#/components/responses/Forbidden' }
   *       429: { $ref: '#/components/responses/TooManyRequests' }
   */
  router.post('/logout', limiters.logout, sameOrigin, validate(schemas.logout), controller.logout);

  /**
   * @openapi
   * /api/admin/auth/forgot-password:
   *   post:
   *     tags: [Auth]
   *     summary: Queue a reset email. Same response whether or not the account exists.
   *     security: []
   *     requestBody:
   *       required: true
   *       content: { application/json: { schema: { $ref: '#/components/schemas/ForgotPasswordRequest' } } }
   *     responses:
   *       202: { description: Accepted, content: { application/json: { schema: { $ref: '#/components/schemas/MessageResponse' } } } }
   *       400: { $ref: '#/components/responses/BadRequest' }
   *       429: { $ref: '#/components/responses/TooManyRequests' }
   */
  router.post(
    '/forgot-password',
    limiters.forgot,
    validate(schemas.forgotPassword),
    controller.forgotPassword,
  );

  /**
   * @openapi
   * /api/admin/auth/reset-password:
   *   post:
   *     tags: [Auth]
   *     summary: Set a new password with a single-use token (30 min). Revokes every session.
   *     security: []
   *     requestBody:
   *       required: true
   *       content: { application/json: { schema: { $ref: '#/components/schemas/ResetPasswordRequest' } } }
   *     responses:
   *       200: { description: Password changed, content: { application/json: { schema: { $ref: '#/components/schemas/MessageResponse' } } } }
   *       400: { $ref: '#/components/responses/BadRequest' }
   *       429: { $ref: '#/components/responses/TooManyRequests' }
   */
  router.post('/reset-password', limiters.reset, validate(schemas.resetPassword), controller.resetPassword);

  /**
   * @openapi
   * /api/admin/auth/me:
   *   get:
   *     tags: [Auth]
   *     summary: The signed-in user's profile and permissions (drives the admin nav).
   *     responses:
   *       200: { description: Profile, content: { application/json: { schema: { $ref: '#/components/schemas/Me' } } } }
   *       401: { $ref: '#/components/responses/Unauthenticated' }
   *       403: { $ref: '#/components/responses/Forbidden' }
   */
  router.get('/me', authenticate, tenantContext, authorize.self(), validate(schemas.me), controller.me);

  return router;
}

module.exports = { createAuthRouter };
