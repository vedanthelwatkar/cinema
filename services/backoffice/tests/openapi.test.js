'use strict';
// The config-generated OpenAPI (src/openapi.js, merged by scripts/gen-spec.js) must describe
// routes that really exist: every documented operation is mounted and requires authentication,
// operationIds are unique (the Orval client names come from them) and every $ref resolves.
const { randomUUID } = require('node:crypto');
const request = require('supertest');
const common = require('@cbp/common/http/openapi');
const buildSpec = require('../src/openapi');
const { makeApp } = require('./helpers');
// Schemas defined in route annotations live only in the merged spec (CI's api-drift job keeps it current).
const merged = require('../../../openapi/backoffice.json');

const spec = buildSpec();
const METHODS = ['get', 'post', 'put', 'patch', 'delete'];
const operations = Object.entries(spec.paths).flatMap(([p, ops]) =>
  METHODS.filter((m) => ops[m]).map((m) => [m.toUpperCase(), p, ops[m]]),
);

test('covers the generated resources', () => {
  expect(operations.length).toBeGreaterThan(40);
  for (const p of Object.keys(spec.paths)) expect(p).toMatch(/^\/api\/admin\//);
});

test('operationIds are unique and every operation documents 401 and 403', () => {
  const ids = operations.map(([, , op]) => op.operationId);
  expect(ids.every(Boolean)).toBe(true);
  expect(new Set(ids).size).toBe(ids.length);
  for (const [m, p, op] of operations) {
    expect({
      op: `${m} ${p}`,
      has401: Boolean(op.responses[401]),
      has403: Boolean(op.responses[403]),
    }).toEqual({ op: `${m} ${p}`, has401: true, has403: true });
  }
});

test('a read that other modules may use names them all', () => {
  const summary = (id) => operations.find(([, , op]) => op.operationId === id)[2].summary;
  expect(summary('listCinemas')).toMatch('Cinemas:read or Screens:read or Schedules:read');
  expect(summary('getScreenFormats')).toMatch('(Screens:read or Schedules:read)');
  for (const id of ['getMovieClassification', 'getMovieSalesChannels'])
    expect(summary(id)).toMatch('(Movies:read or Schedules:read)');
  expect(summary('getMovieDistributors')).toMatch('(Movies:edit)');
});

test('D99: every POST that makes a record needs create, and no other change does', () => {
  const staff = operations.filter(([, p]) => !p.startsWith('/api/admin/platform/'));
  const wrong = staff
    .filter(([m]) => m !== 'GET')
    .filter(([m, , op]) => /:create\b/.test(op.summary) !== (m === 'POST' && Boolean(op.responses[201])))
    .map(([m, p]) => `${m} ${p}`);
  expect(wrong).toEqual([]);
});

test('every $ref points to a defined schema or shared response (generated, annotated or common)', () => {
  const refs = new Set();
  (function walk(v) {
    if (Array.isArray(v)) return v.forEach(walk);
    if (v && typeof v === 'object')
      for (const [k, x] of Object.entries(v)) k === '$ref' ? refs.add(x) : walk(x);
  })(spec);
  const known = new Set([
    ...Object.keys(spec.schemas).map((n) => `#/components/schemas/${n}`),
    ...Object.keys(common.schemas).map((n) => `#/components/schemas/${n}`),
    ...Object.keys(merged.components.schemas).map((n) => `#/components/schemas/${n}`),
    ...Object.keys(common.responses).map((n) => `#/components/responses/${n}`),
  ]);
  expect([...refs].filter((r) => !known.has(r))).toEqual([]);
});

// ---- the merged spec (openapi/backoffice.json) is what the generated clients are built from:
// route-table, master configs AND the jsdoc-annotated routes (auth, platform, uploads) (A6.10).
const fs = require('node:fs');
const path = require('node:path');

const mergedOps = Object.entries(merged.paths).flatMap(([p, ops]) =>
  METHODS.filter((m) => ops[m]).map((m) => [m.toUpperCase(), p, ops[m]]),
);
const isPublic = (op) => Array.isArray(op.security) && op.security.length === 0;

test('A6.10: every protected operation in the merged spec documents 401/403 and answers 401', async () => {
  const protectedOps = mergedOps.filter(([, p, op]) => !isPublic(op) && p.startsWith('/api/admin/'));
  // The generated routes are part of the merged spec, so this covers them too.
  const inMerged = new Set(protectedOps.map(([m, p]) => `${m} ${p}`));
  expect(operations.map(([m, p]) => `${m} ${p}`).filter((o) => !inMerged.has(o))).toEqual([]);

  const wrong = [];
  // One server for all requests, 20 at a time: supertest would otherwise open and close one each.
  const server = makeApp().listen(0);
  try {
    for (let i = 0; i < protectedOps.length; i += 20)
      await Promise.all(
        protectedOps.slice(i, i + 20).map(async ([m, p, op]) => {
          if (!op.responses[401] || !op.responses[403]) wrong.push(`${m} ${p} lacks 401/403`);
          const url = p.replace(/\{[^}]+\}/g, '1');
          const res = await request(server)[m.toLowerCase()](url).set('Idempotency-Key', randomUUID());
          if (res.status !== 401) wrong.push(`${m} ${p} → ${res.status}`);
        }),
      );
  } finally {
    await new Promise((r) => server.close(r));
  }
  expect(wrong).toEqual([]);
}, 30000);

test('A6.1: a value the server checks against a master table is not an enum in the contract', () => {
  const zone = merged.components.schemas.CreateTenantRequest.properties.defaultTimeZone;
  expect(zone.enum).toBeUndefined();
  expect(zone).toMatchObject({ type: 'string', maxLength: 64 });
  expect(new RegExp(zone.pattern).test('Asia/Kathmandu')).toBe(true);
  expect(new RegExp(zone.pattern).test('asia/kolkata')).toBe(false);
  // generally: a property described as a master value carries no fixed list
  const enums = [];
  (function walk(v, at) {
    if (Array.isArray(v)) return v.forEach((x, i) => walk(x, `${at}.${i}`));
    if (!v || typeof v !== 'object') return;
    if (v.enum && /master/i.test(v.description || '')) enums.push(at);
    for (const [k, x] of Object.entries(v)) walk(x, `${at}.${k}`);
  })(merged, '$');
  expect(enums).toEqual([]);
});

/** Every literal `reason` a ConflictError/UnprocessableError in src carries. */
function thrownReasons() {
  const out = new Set();
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) walk(f);
      else if (f.endsWith('.js')) {
        const src = fs.readFileSync(f, 'utf8');
        for (const m of src.matchAll(/new (?:Conflict|Unprocessable)Error\(/g)) {
          const r = /reason: '([A-Z_]+)'/.exec(src.slice(m.index, m.index + 400));
          if (r) out.add(r[1]);
        }
      }
    }
  };
  walk(path.join(__dirname, '../src'));
  return [...out].sort();
}

const described = (p, m, status) => {
  const r = merged.paths[p]?.[m]?.responses?.[status];
  return r ? r.description || '' : null;
};

test('A66: every 409 reason the service throws is documented on some operation', () => {
  const docs = mergedOps
    .flatMap(([, , op]) => ['409', '422'].map((s) => (op.responses[s] ? op.responses[s].description : '')))
    .join(' ');
  const reasons = thrownReasons();
  expect(reasons.length).toBeGreaterThan(10);
  expect(reasons.filter((r) => !docs.includes(r))).toEqual([]);
});

test('A66: publish conflicts, the simulator 422 and a nullable read-only field are in the contract', () => {
  const taxPublish = described('/api/admin/tax/policies/{id}/publish', 'post', 409);
  for (const r of ['PUBLISH_BLOCKED', 'REF_INACTIVE', 'BASIS_CHANGE', 'OVERLAP', 'BACKDATED'])
    expect(taxPublish).toContain(r);
  expect(described('/api/admin/screens/{id}/layouts/draft/publish', 'post', 409)).toContain('ACTIVE_BLOCKS');
  expect(described('/api/admin/tax/simulate', 'post', 422)).toEqual(expect.any(String));
  expect(merged.paths['/api/admin/tax/simulate'].post.responses[422].content).toBeDefined();
  expect(merged.components.schemas.Movie.properties.trailerUrl.nullable).toBe(true);
  expect(described('/api/admin/masters/sales-channels/{id}/deactivate', 'post', 409)).toContain('SYSTEM_ROW');
  expect(described('/api/admin/masters/brands/{id}/activate', 'post', 409)).toContain('REF_INACTIVE');
});
