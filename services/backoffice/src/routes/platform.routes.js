'use strict';
// /api/admin/platform/tenants — platform_admin only; handlers run under withSystemContext and audit.
const { createRouter } = require('@cbp/common/http/createRouter');
const { validate } = require('@cbp/common/validate');
const { requirePlatformAdmin } = require('@cbp/common/auth/middleware');
const schemas = require('../validators/platform.validators');
const { createPlatformController } = require('../controllers/platform.controller');

/**
 * @openapi
 * components:
 *   schemas:
 *     Tenant:
 *       type: object
 *       required: [id, code, name, status, defaultTimeZone, createdAtUtc]
 *       properties:
 *         id: { type: integer }
 *         code: { type: string }
 *         name: { type: string }
 *         status: { type: string, enum: [ACTIVE, SUSPENDED] }
 *         defaultTimeZone: { type: string }
 *         supportEmail: { type: string, nullable: true }
 *         primaryColor: { type: string, nullable: true }
 *         secondaryColor: { type: string, nullable: true }
 *         logoPath: { type: string, nullable: true }
 *         createdAtUtc: { type: string, format: date-time }
 *     TenantDetail:
 *       allOf:
 *         - $ref: '#/components/schemas/Tenant'
 *         - type: object
 *           required: [domains, settings]
 *           properties:
 *             domains:
 *               type: array
 *               items:
 *                 type: object
 *                 required: [host, isPrimary]
 *                 properties:
 *                   host: { type: string }
 *                   isPrimary: { type: boolean }
 *             settings: { type: object, additionalProperties: { type: string } }
 *     TenantCreated:
 *       allOf:
 *         - $ref: '#/components/schemas/TenantDetail'
 *         - type: object
 *           required: [admin]
 *           properties:
 *             admin:
 *               type: object
 *               required: [id, email, name]
 *               properties:
 *                 id: { type: integer }
 *                 email: { type: string }
 *                 name: { type: string }
 *     CreateTenantRequest:
 *       type: object
 *       required: [code, name, admin]
 *       properties:
 *         code: { type: string, pattern: '^[a-z0-9][a-z0-9-]{1,29}$' }
 *         name: { type: string, minLength: 2, maxLength: 150 }
 *         defaultTimeZone: { type: string, maxLength: 64, pattern: '^(UTC|[A-Z][A-Za-z_]+(/[A-Z][A-Za-z0-9_+-]+){1,2})$', default: Asia/Kolkata, description: 'IANA name of an active row of the TimeZone master (checked by the server, 400 otherwise); not a fixed list, platform admins add zones' }
 *         supportEmail: { type: string, format: email, maxLength: 254 }
 *         primaryColor: { type: string, pattern: '^#[0-9A-Fa-f]{6}$' }
 *         secondaryColor: { type: string, pattern: '^#[0-9A-Fa-f]{6}$' }
 *         domains: { type: array, maxItems: 10, uniqueItems: true, items: { type: string, maxLength: 253, format: hostname } }
 *         admin:
 *           type: object
 *           required: [email, name, password]
 *           description: the first tenant_admin; they sign in with this password
 *           properties:
 *             email: { type: string, format: email, maxLength: 254 }
 *             name: { type: string, minLength: 2, maxLength: 150 }
 *             password: { $ref: '#/components/schemas/NewPassword' }
 *     SetTenantAdminPasswordRequest:
 *       type: object
 *       required: [email, newPassword]
 *       properties:
 *         email: { type: string, format: email, maxLength: 254, description: 'a tenant_admin of this tenant; anyone else → 404' }
 *         newPassword: { $ref: '#/components/schemas/NewPassword' }
 *     TenantPage:
 *       type: object
 *       required: [items, page, pageSize, total]
 *       properties:
 *         items: { type: array, items: { $ref: '#/components/schemas/Tenant' } }
 *         page: { type: integer }
 *         pageSize: { type: integer }
 *         total: { type: integer }
 */
function createPlatformRouter({ env, throttle, authenticate, tenantContext }) {
  const router = createRouter();
  const c = createPlatformController({ env, throttle });
  const guard = [authenticate, tenantContext, requirePlatformAdmin()];

  /**
   * @openapi
   * /api/admin/platform/tenants:
   *   post:
   *     tags: [Platform]
   *     summary: Create a tenant with domains, system roles, default settings and its first tenant_admin with a password (platform admin only).
   *     requestBody:
   *       required: true
   *       content: { application/json: { schema: { $ref: '#/components/schemas/CreateTenantRequest' } } }
   *     responses:
   *       201: { description: Created, content: { application/json: { schema: { $ref: '#/components/schemas/TenantCreated' } } } }
   *       400: { $ref: '#/components/responses/BadRequest' }
   *       401: { $ref: '#/components/responses/Unauthenticated' }
   *       403: { $ref: '#/components/responses/Forbidden' }
   *       409: { $ref: '#/components/responses/Conflict' }
   *   get:
   *     tags: [Platform]
   *     summary: List tenants (platform admin only).
   *     parameters:
   *       - { in: query, name: page, schema: { type: integer, minimum: 1, maximum: 100000, default: 1 } }
   *       - { in: query, name: pageSize, schema: { type: integer, minimum: 1, maximum: 100, default: 25 } }
   *       - { in: query, name: sort, schema: { type: string, enum: [code, -code, name, -name, createdAt, -createdAt], default: name } }
   *       - { in: query, name: q, schema: { type: string, maxLength: 100 } }
   *       - { in: query, name: status, schema: { type: string, enum: [ACTIVE, SUSPENDED] } }
   *     responses:
   *       200: { description: Page of tenants, content: { application/json: { schema: { $ref: '#/components/schemas/TenantPage' } } } }
   *       400: { $ref: '#/components/responses/BadRequest' }
   *       401: { $ref: '#/components/responses/Unauthenticated' }
   *       403: { $ref: '#/components/responses/Forbidden' }
   */
  router.post('/', ...guard, validate(schemas.create), c.create);
  router.get('/', ...guard, validate(schemas.list), c.list);

  /**
   * @openapi
   * /api/admin/platform/tenants/{id}:
   *   get:
   *     tags: [Platform]
   *     summary: Get one tenant with domains and settings (platform admin only).
   *     parameters:
   *       - { in: path, name: id, required: true, schema: { type: integer, minimum: 1, maximum: 2147483647 } }
   *     responses:
   *       200: { description: Tenant, content: { application/json: { schema: { $ref: '#/components/schemas/TenantDetail' } } } }
   *       400: { $ref: '#/components/responses/BadRequest' }
   *       401: { $ref: '#/components/responses/Unauthenticated' }
   *       403: { $ref: '#/components/responses/Forbidden' }
   *       404: { $ref: '#/components/responses/NotFound' }
   */
  router.get('/:id', ...guard, validate(schemas.get), c.get);

  /**
   * @openapi
   * /api/admin/platform/tenants/{id}/admin-password:
   *   post:
   *     tags: [Platform]
   *     operationId: setTenantAdminPassword
   *     summary: Set a new password for one of the tenant's admins, found by email, and end their sessions (platform admin only).
   *     parameters:
   *       - { in: path, name: id, required: true, schema: { type: integer, minimum: 1, maximum: 2147483647 } }
   *     requestBody:
   *       required: true
   *       content: { application/json: { schema: { $ref: '#/components/schemas/SetTenantAdminPasswordRequest' } } }
   *     responses:
   *       204: { description: Password set }
   *       400: { $ref: '#/components/responses/BadRequest' }
   *       401: { $ref: '#/components/responses/Unauthenticated' }
   *       403: { $ref: '#/components/responses/Forbidden' }
   *       404: { $ref: '#/components/responses/NotFound' }
   */
  router.post('/:id/admin-password', ...guard, validate(schemas.setAdminPassword), c.setAdminPassword);

  return router;
}

module.exports = { createPlatformRouter };
