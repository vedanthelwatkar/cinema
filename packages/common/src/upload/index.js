'use strict';
// Upload pipeline (docs/tenancy-and-security.md → Uploads).
//  - entity allow-list decides folder + permission
//  - multer memory storage; nothing touches disk before validation
//  - type by magic number (JPEG/PNG/WebP for images; PDF only for 'pdf' entities); no SVG
//  - images re-encoded by sharp to WebP thumb/md/lg, metadata stripped
//  - images {UPLOAD_ROOT}/{tenantId}/{entity}/{random32hex}-{variant}.webp, PDFs in the separate
//    {UPLOAD_PRIVATE_ROOT} (N8: the proxy serves only the first), written with flag wx
//  - stored paths parsed with a strict regex before any filesystem call
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomBytes, createHash } = require('node:crypto');
const multer = require('multer');
const sharp = require('sharp');
const { AppError, ServiceBusyError, ValidationError, NotFoundError, CODES } = require('../errors');
const { MODULES, ACTIONS, UPLOAD_ENTITIES } = require('../constants');

const VARIANTS = Object.freeze({ thumb: 200, md: 600, lg: 1200 });

// libvips memory is native (outside the JS heap): no cache, two threads per encode, at most
// MAX_ENCODES images at once, and a 16-megapixel input cap (~64 MB decoded RGBA). A request that
// can't get a slot within ENCODE_WAIT_MS gets 503 SERVICE_BUSY instead of queuing forever (A47).
sharp.cache(false);
sharp.concurrency(2);
const MAX_INPUT_PIXELS = 16_000_000;
const MAX_ENCODES = 2;
const ENCODE_WAIT_MS = 10_000;

/** A counting gate: run(fn) waits for a free slot up to waitMs, else throws SERVICE_BUSY. */
function createGate(max, waitMs) {
  let active = 0;
  const queue = [];
  const busy = () =>
    new ServiceBusyError('Too many images are being processed. Try again shortly.', { reason: 'ENCODING' });
  async function acquire() {
    if (active < max) {
      active += 1;
      return;
    }
    await new Promise((resolve, reject) => {
      const entry = { resolve };
      entry.timer = setTimeout(() => {
        queue.splice(queue.indexOf(entry), 1);
        reject(busy());
      }, waitMs);
      queue.push(entry);
    });
  }
  function release() {
    const next = queue.shift();
    if (!next) {
      active -= 1;
      return;
    }
    clearTimeout(next.timer);
    next.resolve(); // the slot passes straight to the next waiter
  }
  return {
    async run(fn) {
      await acquire();
      try {
        return await fn();
      } finally {
        release();
      }
    },
    get active() {
      return active;
    },
    get waiting() {
      return queue.length;
    },
  };
}
const encodeGate = createGate(MAX_ENCODES, ENCODE_WAIT_MS);

// These are part of the record's own form, new or existing, so either right will do. The rest are
// attached on a tab of a saved record, which needs edit.
const SAVE = Object.freeze([ACTIONS.create, ACTIONS.edit]);

/** Entity → kind + permission. Only entities with a permission are enabled. */
const ENTITY_CONFIG = Object.freeze({
  // A6.7: disabled until the tenant branding API that stores it ships (roadmap, Week 5).
  'tenant-logo': { kind: 'image', permission: null },
  'company-logo': { kind: 'image', permission: [MODULES.Masters, SAVE] },
  brand: { kind: 'image', permission: [MODULES.Masters, SAVE] },
  cinema: { kind: 'image', permission: null },
  'movie-poster': { kind: 'image', permission: [MODULES.Movies, ACTIONS.edit] },
  'movie-still': { kind: 'image', permission: [MODULES.Movies, ACTIONS.edit] },
  person: { kind: 'image', permission: [MODULES.Movies, SAVE] },
  product: { kind: 'image', permission: null },
  // Never public: served only by the authenticated, tenant-checked download endpoint.
  'company-document': { kind: 'pdf', permission: [MODULES.Masters, ACTIONS.edit] },
  // The film's censor certificate (scope v2 G9), downloaded with Movies:edit only.
  'movie-certificate': { kind: 'pdf', permission: [MODULES.Movies, ACTIONS.edit] },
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

// Image entities only as .webp variants, PDF entities only as .pdf (A25): a path can't claim
// a document folder for an image or the reverse.
const entitiesOf = (kind) =>
  Object.keys(ENTITY_CONFIG)
    .filter((e) => ENTITY_CONFIG[e].kind === kind)
    .join('|');
const STORED_PATH = new RegExp(
  `^([1-9][0-9]{0,9})/(${entitiesOf('image')})/([0-9a-f]{32})-(thumb|md|lg)\\.webp$|^([1-9][0-9]{0,9})/(${entitiesOf('pdf')})/([0-9a-f]{32})\\.pdf$`,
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

/** The two upload folders. Every function that touches the disk takes both and picks by kind. */
const uploadRoots = (env) => ({ images: env.UPLOAD_ROOT, documents: env.UPLOAD_PRIVATE_ROOT });

/**
 * Absolute path for a stored relative path: PDFs in the private folder, images in the public one,
 * never anything outside them.
 * @param {{ images: string, documents: string }} roots
 */
function resolveStoredPath(roots, rel) {
  const parsed = parseStoredPath(rel);
  if (!parsed) return null;
  const base = path.resolve(parsed.ext === 'pdf' ? roots.documents : roots.images);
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
  const single = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxMb * 1024 * 1024, files: 1, fields: 0, parts: 1, headerPairs: 50 },
  }).single('file');
  // Nothing here touches the disk or the database, so any other error is a body the parser could
  // not read (no boundary, cut off): the client's 400, not our 500.
  return (req, res, next) =>
    single(req, res, (err) => {
      if (err && !(err instanceof multer.MulterError))
        return next(new AppError(400, CODES.VALIDATION_ERROR, 'Invalid upload.'));
      return next(err);
    });
}

async function writeExclusive(abs, data) {
  await fs.mkdir(path.dirname(abs), { recursive: true, mode: 0o750 });
  await fs.writeFile(abs, data, { flag: 'wx', mode: 0o640 });
}

/** Decode once, encode every variant to WebP (nothing is written here). */
async function encodeVariants(buffer) {
  let image;
  try {
    // failOn 'warning' rejects truncated/corrupt input; the pixel limit stops decompression bombs.
    image = sharp(buffer, { failOn: 'warning', limitInputPixels: MAX_INPUT_PIXELS }).rotate();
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
  return encoded;
}

// Seat-category icons live in the database (D80), not on disk: one small WebP per category.
const ICON_SIZE = 128;
const ICON_MAX_BYTES = 64 * 1024;

/**
 * Validate and re-encode a seat icon: JPEG/PNG/WebP by magic number, decoded with the same
 * limits as other images, fitted into a transparent ICON_SIZE square, metadata stripped.
 * @returns {Promise<{ buffer: Buffer, sha256: string }>}
 */
async function encodeIcon(buffer) {
  if (!['jpeg', 'png', 'webp'].includes(detectType(buffer)))
    throw new AppError(415, CODES.UNSUPPORTED_MEDIA_TYPE, 'Upload a JPEG, PNG or WebP image.');
  let out;
  try {
    out = await encodeGate.run(() =>
      sharp(buffer, { failOn: 'warning', limitInputPixels: MAX_INPUT_PIXELS })
        .rotate()
        .resize({
          width: ICON_SIZE,
          height: ICON_SIZE,
          fit: 'contain',
          background: { r: 0, g: 0, b: 0, alpha: 0 },
        })
        .webp({ quality: 90 })
        .toBuffer(),
    );
  } catch (err) {
    if (err instanceof ServiceBusyError) throw err;
    throw new AppError(415, CODES.UNSUPPORTED_MEDIA_TYPE, 'The file is not a readable image.');
  }
  if (out.length > ICON_MAX_BYTES)
    throw new AppError(413, CODES.PAYLOAD_TOO_LARGE, 'The icon is too detailed; use a simpler image.');
  return { buffer: out, sha256: createHash('sha256').update(out).digest('hex') };
}

/**
 * Validate + re-encode + store. Returns relative paths keyed by variant.
 * @param {{ roots: { images: string, documents: string }, tenantId: number, entity: string, buffer: Buffer }} o
 */
async function storeUpload({ roots, tenantId, entity, buffer }) {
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
    await writeExclusive(resolveStoredPath(roots, rel), buffer);
    return { document: rel };
  }

  const encoded = await encodeGate.run(() => encodeVariants(buffer));
  const out = {};
  try {
    for (const [variant, data] of encoded) {
      const rel = `${dir}/${name}-${variant}.webp`;
      await writeExclusive(resolveStoredPath(roots, rel), data);
      out[variant] = rel;
    }
  } catch (err) {
    await Promise.allSettled(Object.values(out).map((rel) => fs.unlink(resolveStoredPath(roots, rel))));
    throw err;
  }
  return out;
}

/** Every file of one stored upload: the three WebP variants of an image, or the PDF. */
function filesOf(rel) {
  const p = parseStoredPath(rel);
  if (!p) return [];
  if (!p.variant) return [rel];
  return Object.keys(VARIANTS).map((v) => `${p.tenantId}/${p.entity}/${p.name}-${v}.webp`);
}

/** Delete every variant of a stored upload (A22). Missing files are fine; returns how many went. */
async function deleteStoredVariants(roots, rel) {
  let n = 0;
  for (const f of filesOf(rel)) if (await deleteStored(roots, f)) n += 1;
  return n;
}

/** Whether the stored file is on disk (a well-formed path can still name nothing; A3.6). */
async function storedExists(roots, rel) {
  const abs = resolveStoredPath(roots, rel);
  if (!abs) return false;
  try {
    await fs.access(abs);
    return true;
  } catch {
    return false;
  }
}

/**
 * A stored image as PNG, no larger than `size`; for emails, because not every mail program shows WebP.
 * @param {{ images: string }} roots
 * @param {string} rel stored path; the caller checks whose it is
 * @param {{ width: number, height: number }} size
 */
async function readImagePng(roots, rel, size) {
  if (parseStoredPath(rel)?.ext !== 'webp') throw new NotFoundError();
  const file = await fs.readFile(resolveStoredPath(roots, rel));
  return encodeGate.run(() =>
    sharp(file, { failOn: 'warning', limitInputPixels: MAX_INPUT_PIXELS })
      .resize({ ...size, fit: 'inside', withoutEnlargement: true })
      .png()
      .toBuffer(),
  );
}

async function deleteStored(roots, rel) {
  const abs = resolveStoredPath(roots, rel);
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
  ICON_SIZE,
  ICON_MAX_BYTES,
  encodeIcon,
  ENTITY_CONFIG,
  ENABLED_ENTITIES,
  VARIANTS,
  detectType,
  parseStoredPath,
  uploadRoots,
  resolveStoredPath,
  assertOwnUploadPath,
  uploadMiddleware,
  storeUpload,
  deleteStored,
  deleteStoredVariants,
  storedExists,
  readImagePng,
  filesOf,
  createGate,
  encodeGate,
  MAX_INPUT_PIXELS,
};
