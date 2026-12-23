'use strict';
// Upload pipeline (docs/tenancy-and-security.md → Uploads): magic numbers, path safety,
// re-encoding with sharp, exclusive writes. Uses a temporary folder, never UPLOAD_ROOT.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const request = require('supertest');
const sharp = require('sharp');
const u = require('../src/upload');

const HEX = 'a'.repeat(32);
let root;
let roots;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cbp-upload-'));
  roots = { images: path.join(root, 'public'), documents: path.join(root, 'private') };
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const png = (w = 40, h = 30) =>
  sharp({ create: { width: w, height: h, channels: 3, background: { r: 200, g: 10, b: 10 } } })
    .png()
    .toBuffer();

describe('detectType', () => {
  test('by magic number only', async () => {
    expect(u.detectType(await png())).toBe('png');
    expect(
      u.detectType(
        await sharp(await png())
          .jpeg()
          .toBuffer(),
      ),
    ).toBe('jpeg');
    expect(
      u.detectType(
        await sharp(await png())
          .webp()
          .toBuffer(),
      ),
    ).toBe('webp');
    expect(u.detectType(Buffer.from('%PDF-1.7\n%âãÏÓ\n1 0 obj'))).toBe('pdf');
    expect(u.detectType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBeNull();
    expect(u.detectType(Buffer.from('GIF89a......'))).toBeNull();
    expect(u.detectType(Buffer.from([0xff, 0xd8]))).toBeNull(); // too short
    expect(u.detectType('not a buffer')).toBeNull();
  });
});

describe('stored paths', () => {
  test('N8: images go to the public folder, PDFs to the private one', () => {
    expect(u.uploadRoots({ UPLOAD_ROOT: '/pub', UPLOAD_PRIVATE_ROOT: '/priv' })).toEqual({
      images: '/pub',
      documents: '/priv',
    });
  });

  test.each([
    [`7/brand/${HEX}-md.webp`, { tenantId: 7, entity: 'brand', name: HEX, variant: 'md', ext: 'webp' }],
    [
      `7/company-document/${HEX}.pdf`,
      { tenantId: 7, entity: 'company-document', name: HEX, variant: null, ext: 'pdf' },
    ],
  ])('parses %s', (rel, parsed) => {
    expect(u.parseStoredPath(rel)).toEqual(parsed);
    expect(u.resolveStoredPath(roots, rel)).toBe(
      path.join(rel.endsWith('.pdf') ? roots.documents : roots.images, ...rel.split('/')),
    );
  });

  test.each([
    `../7/brand/${HEX}-md.webp`,
    `/7/brand/${HEX}-md.webp`,
    `7/brand/../${HEX}-md.webp`,
    `7\\brand\\${HEX}-md.webp`,
    `0/brand/${HEX}-md.webp`,
    `7/unknown/${HEX}-md.webp`,
    `7/brand/${HEX}-xl.webp`,
    `7/brand/${HEX}.pdf.webp`,
    `7/brand/${HEX.toUpperCase()}-md.webp`,
    `7/brand/${HEX}-md.webp/x`,
    'x'.repeat(201),
    42,
  ])('refuses %p', (rel) => {
    expect(u.parseStoredPath(rel)).toBeNull();
    expect(u.resolveStoredPath(roots, rel)).toBeNull();
  });

  test("another tenant's path, a wrong entity or a malformed path is 404", () => {
    const ctx = { tenantId: 7 };
    expect(u.assertOwnUploadPath(ctx, `7/brand/${HEX}-md.webp`, 'brand').tenantId).toBe(7);
    expect(u.assertOwnUploadPath(ctx, `7/brand/${HEX}-md.webp`).entity).toBe('brand');
    for (const [rel, entity] of [
      [`8/brand/${HEX}-md.webp`, 'brand'],
      [`7/brand/${HEX}-md.webp`, 'company-logo'],
      ['../etc/passwd', undefined],
    ])
      expect(() => u.assertOwnUploadPath(ctx, rel, entity)).toThrow(expect.objectContaining({ status: 404 }));
  });

  test('every enabled entity has a permission; disabled ones have none', () => {
    for (const e of u.ENABLED_ENTITIES) expect(u.ENTITY_CONFIG[e].permission).toHaveLength(2);
    expect(u.ENABLED_ENTITIES).not.toContain('cinema');
    for (const e of ['movie-poster', 'movie-still', 'movie-certificate'])
      expect(u.ENTITY_CONFIG[e].permission).toEqual(['Movies', 'edit']);
    // on the record's own form, so also for a new one (D99)
    expect(u.ENTITY_CONFIG.person.permission).toEqual(['Movies', ['create', 'edit']]);
    expect(u.ENTITY_CONFIG['company-document'].permission).toEqual(['Masters', 'edit']);
  });
});

describe('storeUpload', () => {
  test('an image becomes three WebP variants under tenant/entity, metadata stripped', async () => {
    const out = await u.storeUpload({ roots, tenantId: 7, entity: 'brand', buffer: await png(1600, 900) });
    expect(Object.keys(out)).toEqual(Object.keys(u.VARIANTS));
    for (const [variant, rel] of Object.entries(out)) {
      expect(u.parseStoredPath(rel)).toMatchObject({ tenantId: 7, entity: 'brand', variant });
      const meta = await sharp(path.join(roots.images, rel)).metadata();
      expect(meta.format).toBe('webp');
      expect(meta.width).toBe(u.VARIANTS[variant]);
      expect(meta.exif).toBeUndefined();
    }
  });

  test('small images are not enlarged', async () => {
    const out = await u.storeUpload({ roots, tenantId: 7, entity: 'brand', buffer: await png(50, 50) });
    expect((await sharp(path.join(roots.images, out.lg)).metadata()).width).toBe(50);
  });

  test('a PDF is stored as is, only for document entities', async () => {
    const pdf = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n');
    const out = await u.storeUpload({ roots, tenantId: 7, entity: 'company-document', buffer: pdf });
    expect(fs.readFileSync(path.join(roots.documents, out.document))).toEqual(pdf);
    await expect(u.storeUpload({ roots, tenantId: 7, entity: 'brand', buffer: pdf })).rejects.toMatchObject({
      status: 415,
      code: 'UNSUPPORTED_MEDIA_TYPE',
    });
    await expect(
      u.storeUpload({ roots, tenantId: 7, entity: 'company-document', buffer: await png() }),
    ).rejects.toMatchObject({ status: 415 });
  });

  test('refuses SVG, unknown entities, empty files, bad tenants and corrupt images', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>');
    await expect(u.storeUpload({ roots, tenantId: 7, entity: 'brand', buffer: svg })).rejects.toMatchObject({
      status: 415,
    });
    await expect(
      u.storeUpload({ roots, tenantId: 7, entity: 'nope', buffer: await png() }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      u.storeUpload({ roots, tenantId: 7, entity: 'brand', buffer: Buffer.alloc(0) }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(u.storeUpload({ roots, tenantId: 0, entity: 'brand', buffer: await png() })).rejects.toThrow(
      /tenantId/,
    );
    const truncated = (
      await sharp(await png(400, 400))
        .jpeg()
        .toBuffer()
    ).subarray(0, 200);
    await expect(
      u.storeUpload({ roots, tenantId: 7, entity: 'brand', buffer: truncated }),
    ).rejects.toMatchObject({ status: 415, message: 'The file is not a readable image.' });
    expect(fs.readdirSync(root)).toEqual([]); // nothing written for refused files
  });

  test('deleteStored removes only well-formed stored paths', async () => {
    const out = await u.storeUpload({ roots, tenantId: 7, entity: 'brand', buffer: await png() });
    expect(await u.deleteStored(roots, out.md)).toBe(true);
    expect(fs.existsSync(path.join(roots.images, out.md))).toBe(false);
    expect(await u.deleteStored(roots, '../../etc/passwd')).toBe(false);
    // R14: already gone is not an error (a retried replace may delete twice).
    expect(await u.deleteStored(roots, out.md)).toBe(false);
  });
});

describe('uploadMiddleware', () => {
  // A69: the real error handler, so the status and code are what a client gets.
  const { errorHandler } = require('../src/errorHandler');
  const quiet = { info: () => {}, error: () => {}, warn: () => {} };
  const app = (maxMb) => {
    const a = express();
    a.post('/u', u.uploadMiddleware(maxMb), (req, res) => res.json({ size: req.file ? req.file.size : 0 }));
    a.use(errorHandler({ log: quiet }));
    return a;
  };
  const refusal = (res) => ({ status: res.status, code: res.body.error && res.body.error.code });

  test('one file in memory, within the size limit', async () => {
    const res = await request(app(1)).post('/u').attach('file', Buffer.alloc(1000, 1), 'a.png');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ size: 1000 });
  });

  test('over the limit → 413 PAYLOAD_TOO_LARGE; extra files or fields → 400 VALIDATION_ERROR', async () => {
    const big = await request(app(1))
      .post('/u')
      .attach('file', Buffer.alloc(1024 * 1024 + 1, 1), 'a.png');
    expect(refusal(big)).toEqual({ status: 413, code: 'PAYLOAD_TOO_LARGE' });
    const two = await request(app(1))
      .post('/u')
      .attach('file', Buffer.alloc(10, 1), 'a.png')
      .attach('file', Buffer.alloc(10, 1), 'b.png');
    expect(refusal(two)).toEqual({ status: 400, code: 'VALIDATION_ERROR' });
    const field = await request(app(1))
      .post('/u')
      .field('x', '1')
      .attach('file', Buffer.alloc(10, 1), 'a.png');
    expect(refusal(field)).toEqual({ status: 400, code: 'VALIDATION_ERROR' });
  });

  test('D87: a multipart body that cannot be read (no boundary, cut off) is the client’s 400', async () => {
    const noBoundary = await request(app(1))
      .post('/u')
      .set('Content-Type', 'multipart/form-data')
      .send('hello');
    expect(refusal(noBoundary)).toEqual({ status: 400, code: 'VALIDATION_ERROR' });
    const cut = await request(app(1))
      .post('/u')
      .set('Content-Type', 'multipart/form-data; boundary=x')
      .send('--x\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\n\r\nabc');
    expect(refusal(cut)).toEqual({ status: 400, code: 'VALIDATION_ERROR' });
  });
});

test('A27: an entity name from Object.prototype is an unknown entity, not a crash', async () => {
  const { storeUpload } = require('../src/upload');
  for (const entity of ['constructor', 'toString'])
    await expect(
      storeUpload({
        roots: { images: '/nonexistent', documents: '/nonexistent' },
        tenantId: 1,
        entity,
        buffer: Buffer.from('x'),
      }),
    ).rejects.toMatchObject({ status: 400 });
});

describe('audit: kinds, variants, existence, encode limits (A25, A22, A3.6, A47)', () => {
  test('A25: an image entity is only a .webp variant, a document entity only a .pdf', () => {
    expect(u.parseStoredPath(`1/company-document/${HEX}-lg.webp`)).toBeNull();
    expect(u.parseStoredPath(`1/company-logo/${HEX}.pdf`)).toBeNull();
    expect(u.parseStoredPath(`1/company-document/${HEX}.pdf`)).toMatchObject({ ext: 'pdf' });
    expect(u.parseStoredPath(`1/company-logo/${HEX}-md.webp`)).toMatchObject({ variant: 'md' });
  });

  test('A22: deleting an image removes all three variants; a document removes its PDF', async () => {
    const stored = await u.storeUpload({ roots, tenantId: 3, entity: 'brand', buffer: await png() });
    expect(await u.storedExists(roots, stored.md)).toBe(true);
    expect(await u.deleteStoredVariants(roots, stored.md)).toBe(3);
    for (const rel of Object.values(stored)) expect(await u.storedExists(roots, rel)).toBe(false);
    expect(await u.deleteStoredVariants(roots, stored.md)).toBe(0); // already gone: fine
    expect(u.filesOf('../x')).toEqual([]);
  });

  test('A47: the encode gate runs at most N at once and refuses a waiter past its deadline', async () => {
    const gate = u.createGate(1, 30);
    let release;
    const first = gate.run(() => new Promise((r) => (release = r)));
    await new Promise((r) => setImmediate(r));
    expect(gate.active).toBe(1);
    await expect(gate.run(async () => 'late')).rejects.toMatchObject({ status: 503, code: 'SERVICE_BUSY' });
    const queued = gate.run(async () => 'next');
    release('first');
    await expect(first).resolves.toBe('first');
    await expect(queued).resolves.toBe('next');
    expect([gate.active, gate.waiting]).toEqual([0, 0]);
  });

  test('A47: images over 16 megapixels are refused', async () => {
    expect(u.MAX_INPUT_PIXELS).toBe(16_000_000);
    const big = await sharp({ create: { width: 5000, height: 4000, channels: 3, background: '#000' } })
      .png()
      .toBuffer();
    await expect(u.storeUpload({ roots, tenantId: 3, entity: 'brand', buffer: big })).rejects.toMatchObject({
      status: 415,
    });
  });
});

describe('encodeIcon (seat-category icons, D80)', () => {
  test('a PNG becomes a 128×128 WebP with its SHA-256', async () => {
    const icon = await u.encodeIcon(await png(300, 100));
    const meta = await sharp(icon.buffer).metadata();
    expect(meta).toMatchObject({ format: 'webp', width: u.ICON_SIZE, height: u.ICON_SIZE });
    expect(icon.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(icon.buffer.length).toBeLessThanOrEqual(u.ICON_MAX_BYTES);
  });

  test('not an image (SVG, PDF, text) → 415 before decoding', async () => {
    for (const buf of [
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
      Buffer.from('%PDF-1.7 not an image at all'),
    ])
      await expect(u.encodeIcon(buf)).rejects.toMatchObject({ status: 415 });
  });

  test('a PNG signature with an unreadable body → 415', async () => {
    const broken = Buffer.concat([(await png()).subarray(0, 16), Buffer.alloc(64, 7)]);
    await expect(u.encodeIcon(broken)).rejects.toMatchObject({ status: 415 });
  });

  test('an icon still over the cap after re-encoding → 413', async () => {
    const input = await png();
    const spy = jest.spyOn(sharp.prototype, 'toBuffer').mockResolvedValue(Buffer.alloc(u.ICON_MAX_BYTES + 1));
    try {
      await expect(u.encodeIcon(input)).rejects.toMatchObject({ status: 413 });
    } finally {
      spy.mockRestore();
    }
  });
});
