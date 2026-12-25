'use strict';
// POST /api/admin/uploads/:entity — authenticate → tenantContext → validate (the entity) →
// authorize (per entity, A76) → per-user rate limit → multer (memory) → controller.
const { createRouter } = require('@cbp/common/http/createRouter');
const { validate } = require('@cbp/common/validate');
const { authorize } = require('@cbp/common/auth/middleware');
const { uploadLimiter } = require('@cbp/common/rateLimiters');
// ENABLED_ENTITIES is kept in step with the OpenAPI enum below by tests/upload.routes.test.js.
const {
  ENTITY_CONFIG,
  ENABLED_ENTITIES,
  uploadMiddleware,
  uploadRoots,
  storeUpload,
} = require('@cbp/common/upload');
const schemas = require('../validators/upload.validators');
const { assertTenantWide } = require('../services/tenantWide');

// Files of records only a tenant-wide user may save (companyMasters.js, tenantMasters.js): refused before the file is
// read. Films and their people stay open to staff limited to some cinemas (D124).
const TENANT_WIDE = new Set(['company-logo', 'brand', 'company-document']);

/**
 * Per-entity permission. Each authorize() call validates its module/action at mount time. Runs
 * AFTER validate (A76): the permission depends on the entity, so the entity is checked first
 * (400 for an unknown or disabled one) and this only looks it up.
 */
function authorizeEntity() {
  // A Map, not an object: "constructor" or "__proto__" must not resolve to an inherited value.
  const checks = new Map(ENABLED_ENTITIES.map((e) => [e, authorize(...ENTITY_CONFIG[e].permission)]));
  return function authorizeEntityMiddleware(req, res, next) {
    const { entity } = req.params;
    return checks.get(entity)(req, res, (err) => {
      if (err) return next(err);
      if (TENANT_WIDE.has(entity))
        assertTenantWide(req.ctx, 'Company files and brands apply to every cinema');
      return next();
    });
  };
}

/**
 * @openapi
 * components:
 *   schemas:
 *     UploadResult:
 *       type: object
 *       required: [entity, paths, urls]
 *       properties:
 *         entity: { type: string }
 *         paths:
 *           type: object
 *           description: relative paths to store on the owning record (images thumb/md/lg; PDFs document)
 *           properties:
 *             thumb: { type: string }
 *             md: { type: string }
 *             lg: { type: string }
 *             document: { type: string }
 *         urls:
 *           type: object
 *           description: public URLs for images; empty for documents (never public — use the download endpoint)
 *           properties:
 *             thumb: { type: string }
 *             md: { type: string }
 *             lg: { type: string }
 */
function createUploadRouter({ env, authenticate, tenantContext, limits = {} }) {
  const router = createRouter();

  /**
   * @openapi
   * /api/admin/uploads/{entity}:
   *   post:
   *     tags: [Uploads]
   *     summary: Upload an image (JPEG/PNG/WebP by content, no SVG; re-encoded to WebP thumb/md/lg) or, for company-document and movie-certificate, a PDF. Permission per entity - company-logo, brand Masters:create or Masters:edit; person Movies:create or Movies:edit; company-document Masters:edit; movie-poster, movie-still, movie-certificate Movies:edit. company-logo, brand and company-document only for a tenant-wide user.
   *     parameters:
   *       - { in: path, name: entity, required: true, schema: { type: string, enum: [company-logo, brand, company-document, movie-poster, movie-still, person, movie-certificate] } }
   *     requestBody:
   *       required: true
   *       content:
   *         multipart/form-data:
   *           schema:
   *             type: object
   *             required: [file]
   *             properties:
   *               file: { type: string, format: binary, description: 'max MAX_UPLOAD_MB (default 5 MB)' }
   *     responses:
   *       201: { description: Stored, content: { application/json: { schema: { $ref: '#/components/schemas/UploadResult' } } } }
   *       400: { $ref: '#/components/responses/BadRequest' }
   *       401: { $ref: '#/components/responses/Unauthenticated' }
   *       403: { $ref: '#/components/responses/Forbidden' }
   *       413: { description: File too large (PAYLOAD_TOO_LARGE) }
   *       415: { description: Not an accepted file type (UNSUPPORTED_MEDIA_TYPE) }
   *       429: { $ref: '#/components/responses/TooManyRequests' }
   */
  router.post(
    '/:entity',
    authenticate,
    tenantContext,
    validate(schemas.upload),
    authorizeEntity(),
    uploadLimiter(limits.upload),
    uploadMiddleware(env.MAX_UPLOAD_MB),
    async (req, res) => {
      const paths = await storeUpload({
        roots: uploadRoots(env),
        tenantId: req.ctx.tenantId,
        entity: req.params.entity,
        buffer: req.file && req.file.buffer,
      });
      const base = env.UPLOAD_PUBLIC_BASE.replace(/\/$/, '');
      // Documents are never public: no URL (they're fetched through an authenticated download route).
      const isPublic = ENTITY_CONFIG[req.params.entity].kind === 'image';
      const urls = isPublic
        ? Object.fromEntries(Object.entries(paths).map(([k, v]) => [k, `${base}/${v}`]))
        : {};
      res.status(201).json({ entity: req.params.entity, paths, urls });
    },
  );

  return router;
}

module.exports = { createUploadRouter };
