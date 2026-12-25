'use strict';
// /api/admin/auth — pre-login routes validate input and are rate-limited per IP;
// /me and /change-password run the full authenticate → tenantContext → authorize → validate chain.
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
 *     NewPassword:
 *       type: string
 *       minLength: 1
 *       maxLength: 200
 *       description: 'policy: at least 10 characters, at most 72 bytes, not a common password, not the email'
 *     ChangePasswordRequest:
 *       type: object
 *       required: [currentPassword, newPassword]
 *       properties:
 *         currentPassword: { type: string, minLength: 1, maxLength: 200 }
 *         newPassword: { $ref: '#/components/schemas/NewPassword' }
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
 *           description: false for staff limited to some cinemas; they cannot change tax policies, roles, companies, films (except their own cinemas' interval), film rebates or a cinema's company, GSTIN override, state, time zone and business-day start
 *         roles: { type: array, items: { type: string } }
 *         permissions:
 *           type: object
 *           description: module → granted actions
 *           additionalProperties:
 *             type: array
 *             items: { type: string, enum: [read, create, edit, delete] }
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
   * /api/admin/auth/change-password:
   *   post:
   *     tags: [Auth]
   *     operationId: changePassword
   *     summary: Change your own password with the current one; the new one must differ from it. Every other session ends; this one continues with the new access token and refresh cookie in the answer.
   *     requestBody:
   *       required: true
   *       content: { application/json: { schema: { $ref: '#/components/schemas/ChangePasswordRequest' } } }
   *     responses:
   *       200: { description: Password changed, content: { application/json: { schema: { $ref: '#/components/schemas/TokenResponse' } } } }
   *       400: { $ref: '#/components/responses/BadRequest' }
   *       401: { $ref: '#/components/responses/Unauthenticated' }
   *       403: { $ref: '#/components/responses/Forbidden' }
   *       429: { $ref: '#/components/responses/TooManyRequests' }
   */
  router.post(
    '/change-password',
    authenticate,
    tenantContext,
    authorize.self(),
    limiters.changePassword,
    validate(schemas.changePassword),
    controller.changePassword,
  );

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
