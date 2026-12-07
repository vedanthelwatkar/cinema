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

test('every documented operation is mounted and answers 401 without a token', async () => {
  const app = makeApp();
  const wrong = [];
  for (const [m, p] of operations) {
    const url = p.replace(/\{[^}]+\}/g, '1');
    const res = await request(app)[m.toLowerCase()](url).set('Idempotency-Key', randomUUID());
    if (res.status !== 401) wrong.push(`${m} ${p} → ${res.status}`);
  }
  expect(wrong).toEqual([]);
});
