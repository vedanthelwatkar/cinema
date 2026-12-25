'use strict';
const fs = require('node:fs');
const path = require('node:path');
const request = require('supertest');
const sharp = require('sharp');
const { makeApp, makeEnv, withPrincipal, bearer, ADMIN_A, BOX_A, ADMIN_B, PLATFORM } = require('./helpers');
const {
  assertOwnUploadPath,
  uploadRoots,
  resolveStoredPath,
  parseStoredPath,
  detectType,
} = require('@cbp/common/upload');

// company-logo: an enabled image entity (Masters:edit); tenant-logo is disabled (A6.7).
const URL = '/api/admin/uploads/company-logo';
let png;
let env;
let app;
beforeAll(async () => {
  png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#336699' } })
    .png()
    .toBuffer();
});
beforeEach(() => {
  env = makeEnv();
  app = makeApp(env);
});

test('201: PNG is re-encoded to three WebP variants under the caller tenant folder', async () => {
  const res = await request(app)
    .post(URL)
    .set('Authorization', bearer(ADMIN_A))
    .attach('file', png, 'logo.png');
  expect(res.status).toBe(201);
  expect(Object.keys(res.body.paths).sort()).toEqual(['lg', 'md', 'thumb']);
  for (const rel of Object.values(res.body.paths)) {
    expect(rel).toMatch(/^10\/company-logo\/[0-9a-f]{32}-(thumb|md|lg)\.webp$/);
    const abs = resolveStoredPath(uploadRoots(env), rel);
    expect(detectType(fs.readFileSync(abs))).toBe('webp');
  }
});

test('415: SVG is rejected even when named .png', async () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  const res = await request(app)
    .post(URL)
    .set('Authorization', bearer(ADMIN_A))
    .attach('file', svg, { filename: 'logo.png', contentType: 'image/png' });
  expect(res.status).toBe(415);
});

test('415: renamed non-image (text with .jpg + image/jpeg)', async () => {
  const res = await request(app)
    .post(URL)
    .set('Authorization', bearer(ADMIN_A))
    .attach('file', Buffer.from('hello world, definitely not a jpeg'), {
      filename: 'x.jpg',
      contentType: 'image/jpeg',
    });
  expect(res.status).toBe(415);
});

test('polyglot: valid PNG header + trailing HTML is accepted only as a re-encoded WebP (payload dropped)', async () => {
  const poly = Buffer.concat([png, Buffer.from('<html><script>alert(1)</script></html>')]);
  const res = await request(app)
    .post(URL)
    .set('Authorization', bearer(ADMIN_A))
    .attach('file', poly, 'logo.png');
  // A6.14: no conditional assertions. sharp decodes the PNG and ignores the trailer.
  expect(res.status).toBe(201);
  for (const rel of Object.values(res.body.paths)) {
    const bytes = fs.readFileSync(resolveStoredPath(uploadRoots(env), rel));
    expect(bytes.includes(Buffer.from('<script>'))).toBe(false);
  }
});

test('415: PNG magic number with a corrupt body', async () => {
  const broken = Buffer.concat([png.subarray(0, 16), Buffer.alloc(64, 0)]);
  const res = await request(app)
    .post(URL)
    .set('Authorization', bearer(ADMIN_A))
    .attach('file', broken, 'logo.png');
  expect(res.status).toBe(415);
  expect(res.body.error.code).toBe('UNSUPPORTED_MEDIA_TYPE');
});

test('413: larger than MAX_UPLOAD_MB', async () => {
  const big = Buffer.concat([png, Buffer.alloc(1024 * 1024 + 10, 0)]);
  const res = await request(app)
    .post(URL)
    .set('Authorization', bearer(ADMIN_A))
    .attach('file', big, 'logo.png');
  expect(res.status).toBe(413);
});

test('400: missing file; 400: unknown or disabled entity', async () => {
  expect((await request(app).post(URL).set('Authorization', bearer(ADMIN_A))).status).toBe(400);
  expect(
    (
      await request(app)
        .post('/api/admin/uploads/..%2f..%2fetc')
        .set('Authorization', bearer(ADMIN_A))
        .attach('file', png, 'a.png')
    ).status,
  ).toBe(400);
  expect(
    (
      await request(app)
        .post('/api/admin/uploads/product')
        .set('Authorization', bearer(ADMIN_A))
        .attach('file', png, 'a.png')
    ).status,
  ).toBe(400);
  // A6.7: tenant-logo stays disabled until the branding API that stores it ships.
  const logo = await request(app)
    .post('/api/admin/uploads/tenant-logo')
    .set('Authorization', bearer(ADMIN_A))
    .attach('file', png, 'a.png');
  expect(logo.status).toBe(400);
  expect(logo.body.error.details[0]).toMatchObject({ path: 'params.entity', type: 'any.only' });
  for (const entity of ['constructor', '__proto__', 'toString', 'hasOwnProperty'])
    expect(
      (
        await request(app)
          .post(`/api/admin/uploads/${entity}`)
          .set('Authorization', bearer(ADMIN_A))
          .attach('file', png, 'a.png')
      ).status,
    ).toBe(400);
});

test('staff limited to some cinemas may not upload for a record they may not save; films stay open to them', async () => {
  const limited = makeApp(env, { upload: { limit: 2 } });
  const send = (entity) =>
    request(limited)
      .post(`/api/admin/uploads/${entity}`)
      .set('Authorization', bearer(ADMIN_A))
      .attach('file', png, 'a.png');
  await withPrincipal(ADMIN_A, { cinemaIds: [100] }, async () => {
    // Refused before the upload is counted or read.
    for (const entity of ['company-logo', 'brand', 'company-document'])
      expect((await send(entity)).status).toBe(403);
    for (const entity of ['movie-poster', 'person']) expect((await send(entity)).status).toBe(201);
  });
});

test('A76: the entity is validated before the per-entity permission (400, not 403, for a bad entity)', async () => {
  const res = await request(app)
    .post('/api/admin/uploads/product')
    .set('Authorization', bearer(BOX_A))
    .attach('file', png, 'a.png');
  expect(res.status).toBe(400);
  expect(res.body.error.details[0]).toMatchObject({ path: 'params.entity' });
});

test('401 without a token; 403 without Masters:edit; 403 for a platform admin (no tenant)', async () => {
  expect((await request(app).post(URL).attach('file', png, 'a.png')).status).toBe(401);
  expect(
    (await request(app).post(URL).set('Authorization', bearer(BOX_A)).attach('file', png, 'a.png')).status,
  ).toBe(403);
  expect(
    (await request(app).post(URL).set('Authorization', bearer(PLATFORM)).attach('file', png, 'a.png')).status,
  ).toBe(403);
});

test('assertOwnUploadPath: tenant B naming tenant A’s stored path → 404; wrong entity, traversal and malformed paths → 404 / null', async () => {
  const res = await request(app)
    .post(URL)
    .set('Authorization', bearer(ADMIN_A))
    .attach('file', png, 'logo.png');
  const rel = res.body.paths.md;
  expect(assertOwnUploadPath({ tenantId: 10 }, rel, 'company-logo')).toMatchObject({ tenantId: 10 });
  expect(() => assertOwnUploadPath({ tenantId: ADMIN_B.tenantId }, rel, 'company-logo')).toThrow(
    expect.objectContaining({ status: 404 }),
  );
  expect(() => assertOwnUploadPath({ tenantId: 10 }, rel, 'cinema')).toThrow(
    expect.objectContaining({ status: 404 }),
  );
  for (const bad of [
    '../10/tenant-logo/x.webp',
    '/etc/passwd',
    `10/tenant-logo/../../${'a'.repeat(32)}-md.webp`,
    `10\\tenant-logo\\${'a'.repeat(32)}-md.webp`,
    `010/tenant-logo/${'a'.repeat(32)}-md.webp`,
  ]) {
    expect(parseStoredPath(bad)).toBeNull();
    expect(resolveStoredPath(uploadRoots(env), bad)).toBeNull();
    expect(() => assertOwnUploadPath({ tenantId: 10 }, bad)).toThrow(
      expect.objectContaining({ status: 404 }),
    );
  }
  expect(path.isAbsolute(resolveStoredPath(uploadRoots(env), rel))).toBe(true);
});

describe('company and brand uploads (Masters:edit)', () => {
  const pdf = Buffer.from('%PDF-1.4\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n');

  test('company-document: PDF stored as-is under the tenant folder, no public URL', async () => {
    const res = await request(app)
      .post('/api/admin/uploads/company-document')
      .set('Authorization', bearer(ADMIN_A))
      .attach('file', pdf, 'cin.pdf');
    expect(res.status).toBe(201);
    expect(res.body.paths.document).toMatch(/^10\/company-document\/[0-9a-f]{32}\.pdf$/);
    expect(res.body.urls).toEqual({});
    // N8: in the private folder, and nowhere under the one the web server serves
    const parts = res.body.paths.document.split('/');
    const at = (root) => require('fs').existsSync(require('path').join(root, ...parts));
    expect(at(env.UPLOAD_PRIVATE_ROOT)).toBe(true);
    expect(at(env.UPLOAD_ROOT)).toBe(false);
  });

  test('company-document refuses images; brand and company-logo refuse PDFs', async () => {
    const asImage = await request(app)
      .post('/api/admin/uploads/company-document')
      .set('Authorization', bearer(ADMIN_A))
      .attach('file', png, 'scan.png');
    expect(asImage.status).toBe(415);
    for (const entity of ['brand', 'company-logo']) {
      const res = await request(app)
        .post(`/api/admin/uploads/${entity}`)
        .set('Authorization', bearer(ADMIN_A))
        .attach('file', pdf, 'logo.png');
      expect(res.status).toBe(415);
    }
  });

  test('brand logo: WebP variants with public URLs; 403 without Masters:edit', async () => {
    const ok = await request(app)
      .post('/api/admin/uploads/brand')
      .set('Authorization', bearer(ADMIN_A))
      .attach('file', png, 'b.png');
    expect(ok.status).toBe(201);
    expect(ok.body.urls.md).toMatch(/^\/uploads\/10\/brand\/[0-9a-f]{32}-md\.webp$/);
    const denied = await request(app)
      .post('/api/admin/uploads/brand')
      .set('Authorization', bearer(BOX_A))
      .attach('file', png, 'b.png');
    expect(denied.status).toBe(403);
  });

  test('the OpenAPI entity enum lists exactly the enabled entities', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'upload.routes.js'), 'utf8');
    const m = /name: entity, required: true, schema: \{ type: string, enum: \[([^\]]*)\]/.exec(src);
    const { ENABLED_ENTITIES } = require('@cbp/common/upload');
    expect(
      m[1]
        .split(',')
        .map((s) => s.trim())
        .sort(),
    ).toEqual([...ENABLED_ENTITIES].sort());
  });
});

describe('movie uploads (Movies:edit) and the upload limiter (A71)', () => {
  test.each(['movie-poster', 'movie-still', 'person'])(
    '%s: WebP variants under the tenant folder; 403 with Movies:read only',
    async (entity) => {
      const ok = await request(app)
        .post(`/api/admin/uploads/${entity}`)
        .set('Authorization', bearer(ADMIN_A))
        .attach('file', png, 'p.png');
      expect(ok.status).toBe(201);
      expect(ok.body.paths.md).toMatch(new RegExp(`^10/${entity}/[0-9a-f]{32}-md\\.webp$`));
      const denied = await request(app)
        .post(`/api/admin/uploads/${entity}`)
        .set('Authorization', bearer(BOX_A))
        .attach('file', png, 'p.png');
      expect(denied.status).toBe(403);
      expect(denied.body.error.code).toBe('FORBIDDEN');
    },
  );

  test('429 RATE_LIMITED once the per-user upload budget is spent', async () => {
    const limited = makeApp(env, { upload: { limit: 1 } });
    const send = () =>
      request(limited).post(URL).set('Authorization', bearer(ADMIN_A)).attach('file', png, 'a.png');
    expect((await send()).status).toBe(201);
    const over = await send();
    expect(over.status).toBe(429);
    expect(over.body.error.code).toBe('RATE_LIMITED');
  });
});
