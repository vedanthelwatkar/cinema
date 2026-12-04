'use strict';
// POST /api/admin/uploads/:entity — authenticate → tenantContext → authorize (per entity,
// checked at mount) → validate → per-user rate limit → multer (memory) → controller.
const { createRouter } = require('@cbp/common/http/createRouter');
const { validate } = require('@cbp/common/validate');
const { authorize } = require('@cbp/common/auth/middleware');
const { uploadLimiter } = require('@cbp/common/rateLimiters');
const { ENTITY_CONFIG, ENABLED_ENTITIES, uploadMiddleware, storeUpload } = require('@cbp/common/upload');
const { ValidationError } = require('@cbp/common/errors');
const schemas = require('../validators/upload.validators');

/** Per-entity permission. Each authorize() call validates its module/action at mount time. */
function authorizeEntity() {
  const checks = Object.fromEntries(
    ENABLED_ENTITIES.map((e) => [e, authorize(...ENTITY_CONFIG[e].permission)]),
  );
  return function authorizeEntityMiddleware(req, res, next) {
    const check = checks[req.params.entity];
    if (!check)
      return next(
        new ValidationError('Unknown or disabled upload entity.', [
          {
            path: 'params.entity',
            message: `must be one of ${ENABLED_ENTITIES.join(', ')}`,
            type: 'any.only',
          },
        ]),
      );
    return check(req, res, next);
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
 *           description: relative paths to store on the owning record
 *           properties:
 *             thumb: { type: string }
 *             md: { type: string }
 *             lg: { type: string }
 *         urls:
 *           type: object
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
   *     summary: Upload an image (JPEG/PNG/WebP, detected by content; no SVG). Re-encoded to WebP thumb/md/lg.
   *     parameters:
   *       - { in: path, name: entity, required: true, schema: { type: string, enum: [tenant-logo] } }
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
    authorizeEntity(),
    validate(schemas.upload),
    uploadLimiter(limits.upload),
    uploadMiddleware(env.MAX_UPLOAD_MB),
    async (req, res) => {
      const paths = await storeUpload({
        root: env.UPLOAD_ROOT,
        tenantId: req.ctx.tenantId,
        entity: req.params.entity,
        buffer: req.file && req.file.buffer,
      });
      const base = env.UPLOAD_PUBLIC_BASE.replace(/\/$/, '');
      const urls = Object.fromEntries(Object.entries(paths).map(([k, v]) => [k, `${base}/${v}`]));
      res.status(201).json({ entity: req.params.entity, paths, urls });
    },
  );

  return router;
}

module.exports = { createUploadRouter };
