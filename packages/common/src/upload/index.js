'use strict';
// Upload pipeline (docs/tenancy-and-security.md → Uploads).
//  - entity allow-list decides folder + permission
//  - multer memory storage; nothing touches disk before validation
//  - type by magic number (JPEG/PNG/WebP for images; PDF only for 'pdf' entities); no SVG
//  - images re-encoded by sharp to WebP thumb/md/lg, metadata stripped
//  - {UPLOAD_ROOT}/{tenantId}/{entity}/{random32hex}-{variant}.webp written with flag wx
//  - stored paths parsed with a strict regex before any filesystem call
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const multer = require('multer');
const sharp = require('sharp');
const { AppError, ValidationError, NotFoundError, CODES } = require('../errors');
const { MODULES, ACTIONS, UPLOAD_ENTITIES } = require('../constants');

const VARIANTS = Object.freeze({ thumb: 200, md: 600, lg: 1200 });

/** Entity → kind + permission. Only entities with a permission are enabled. */
const ENTITY_CONFIG = Object.freeze({
  'tenant-logo': { kind: 'image', permission: [MODULES.Settings, ACTIONS.edit] },
  'company-logo': { kind: 'image', permission: [MODULES.Masters, ACTIONS.edit] },
  brand: { kind: 'image', permission: [MODULES.Masters, ACTIONS.edit] },
  cinema: { kind: 'image', permission: null },
  'movie-poster': { kind: 'image', permission: [MODULES.Movies, ACTIONS.edit] },
  'movie-still': { kind: 'image', permission: [MODULES.Movies, ACTIONS.edit] },
  person: { kind: 'image', permission: [MODULES.Movies, ACTIONS.edit] },
  product: { kind: 'image', permission: null },
  // Never public: served only by the authenticated, tenant-checked download endpoint.
  'company-document': { kind: 'pdf', permission: [MODULES.Masters, ACTIONS.edit] },
});
for (const e of UPLOAD_ENTITIES) if (!ENTITY_CONFIG[e]) throw new Error(`upload: no config for entity ${e}`);

const ENABLED_ENTITIES = Object.freeze(Object.keys(ENTITY_CONFIG).filter((e) => ENTITY_CONFIG[e].permission));

/** Magic-number sniffing. Browser MIME type and file extension are ignored. */
function detectType(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP')
    return 'webp';
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  return null;
}

const ENTITY_ALT = Object.keys(ENTITY_CONFIG).join('|');
const STORED_PATH = new RegExp(
  `^([1-9][0-9]{0,9})/(${ENTITY_ALT})/([0-9a-f]{32})-(thumb|md|lg)\\.webp$|^([1-9][0-9]{0,9})/(${ENTITY_ALT})/([0-9a-f]{32})\\.pdf$`,
);

/**
 * Parse a stored relative path. Anything that isn't exactly one of our generated names
 * (no "..", no absolute paths, no backslashes, no extra segments) → null.
 */
function parseStoredPath(rel) {
  if (typeof rel !== 'string' || rel.length > 200) return null;
  const m = STORED_PATH.exec(rel);
  if (!m) return null;
  if (m[1]) return { tenantId: Number(m[1]), entity: m[2], name: m[3], variant: m[4], ext: 'webp' };
  return { tenantId: Number(m[5]), entity: m[6], name: m[7], variant: null, ext: 'pdf' };
}

/** Absolute path for a stored relative path, refusing anything outside UPLOAD_ROOT. */
function resolveStoredPath(root, rel) {
  const parsed = parseStoredPath(rel);
  if (!parsed) return null;
  const base = path.resolve(root);
  const abs = path.resolve(base, ...rel.split('/'));
  if (!abs.startsWith(base + path.sep)) return null;
  return abs;
}

/**
 * A request may only reference its own tenant's files of the expected entity.
 * Another tenant's (or a malformed) path → 404, never 403.
 */
function assertOwnUploadPath(ctx, rel, entity) {
  const parsed = parseStoredPath(rel);
  if (!parsed || parsed.tenantId !== ctx.tenantId || (entity && parsed.entity !== entity))
    throw new NotFoundError();
  return parsed;
}

function uploadMiddleware(maxMb) {
  return multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxMb * 1024 * 1024, files: 1, fields: 0, parts: 1, headerPairs: 50 },
  }).single('file');
}

async function writeExclusive(abs, data) {
  await fs.mkdir(path.dirname(abs), { recursive: true, mode: 0o750 });
  await fs.writeFile(abs, data, { flag: 'wx', mode: 0o640 });
}

/**
 * Validate + re-encode + store. Returns relative paths keyed by variant.
 * @param {{ root: string, tenantId: number, entity: string, buffer: Buffer }} o
 */
async function storeUpload({ root, tenantId, entity, buffer }) {
  const cfg = Object.hasOwn(ENTITY_CONFIG, entity) ? ENTITY_CONFIG[entity] : null; // A27
  if (!cfg) throw new ValidationError('Unknown upload entity.');
  if (!Number.isSafeInteger(tenantId) || tenantId <= 0) throw new Error('storeUpload: tenantId');
  if (!buffer || !buffer.length)
    throw new ValidationError('A file is required.', [
      { path: 'file', message: 'required', type: 'any.required' },
    ]);
  const type = detectType(buffer);
  const allowed = cfg.kind === 'pdf' ? ['pdf'] : ['jpeg', 'png', 'webp'];
  if (!type || !allowed.includes(type)) {
    throw new AppError(
      415,
      CODES.UNSUPPORTED_MEDIA_TYPE,
      `Only ${allowed.join(', ').toUpperCase()} files are accepted.`,
    );
  }
  const name = randomBytes(16).toString('hex');
  const dir = `${tenantId}/${entity}`;

  if (type === 'pdf') {
    const rel = `${dir}/${name}.pdf`;
    await writeExclusive(resolveStoredPath(root, rel), buffer);
    return { document: rel };
  }

  let image;
  try {
    // failOn 'warning' rejects truncated/corrupt input; the pixel limit stops decompression bombs.
    image = sharp(buffer, { failOn: 'warning', limitInputPixels: 40_000_000 }).rotate();
    await image.metadata();
  } catch {
    throw new AppError(415, CODES.UNSUPPORTED_MEDIA_TYPE, 'The file is not a readable image.');
  }
  // Encode every variant first, then write: a decode failure never leaves files behind, and a
  // write failure removes what was already written.
  const encoded = [];
  for (const [variant, width] of Object.entries(VARIANTS)) {
    try {
      encoded.push([
        variant,
        await image.clone().resize({ width, withoutEnlargement: true }).webp({ quality: 82 }).toBuffer(),
      ]);
    } catch {
      throw new AppError(415, CODES.UNSUPPORTED_MEDIA_TYPE, 'The file is not a readable image.');
    }
  }
  const out = {};
  try {
    for (const [variant, data] of encoded) {
      const rel = `${dir}/${name}-${variant}.webp`;
      await writeExclusive(resolveStoredPath(root, rel), data);
      out[variant] = rel;
    }
  } catch (err) {
    await Promise.allSettled(Object.values(out).map((rel) => fs.unlink(resolveStoredPath(root, rel))));
    throw err;
  }
  return out;
}

async function deleteStored(root, rel) {
  const abs = resolveStoredPath(root, rel);
  if (!abs) return false;
  try {
    await fs.unlink(abs);
  } catch (err) {
    if (err.code === 'ENOENT') return false; // already gone (a retried replace): not an error
    throw err;
  }
  return true;
}

module.exports = {
  ENTITY_CONFIG,
  ENABLED_ENTITIES,
  VARIANTS,
  detectType,
  parseStoredPath,
  resolveStoredPath,
  assertOwnUploadPath,
  uploadMiddleware,
  storeUpload,
  deleteStored,
};
