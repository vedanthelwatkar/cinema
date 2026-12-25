'use strict';
// Every documented admin route, new ones included, refuses a caller who isn't signed in and one whose
// token is false. A route that forgets `authenticate` fails here, not in production.
const { generateKeyPairSync } = require('node:crypto');
const request = require('supertest');
const spec = require('../../../openapi/backoffice.json');
const { createTokenService } = require('@cbp/common/auth/tokens');
const { makeApp } = require('./helpers');

const PUBLIC = [
  'GET /health',
  'GET /health/ready',
  'POST /api/admin/auth/login',
  'POST /api/admin/auth/logout',
  'POST /api/admin/auth/refresh',
];
const METHODS = ['get', 'post', 'put', 'patch', 'delete'];
const routes = Object.entries(spec.paths).flatMap(([path, ops]) =>
  METHODS.filter((m) => ops[m]).map((m) => ({
    name: `${m.toUpperCase()} ${path}`,
    method: m,
    path,
    op: ops[m],
  })),
);

test('only the sign-in routes and the liveness probe are public', () => {
  expect(routes.length).toBeGreaterThan(300);
  const open = routes.filter((r) => r.op.security && r.op.security.length === 0).map((r) => r.name);
  expect(open.sort()).toEqual(PUBLIC);
});

test('every other route answers 401 without a token and with a forged one', async () => {
  const app = makeApp();
  // Right shape, claims and audience, signed with somebody else's key.
  const pair = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const forger = createTokenService({ audiences: { staff: pair }, issuer: 'cbp', accessTtlSeconds: 900 });
  const claims = { userId: 1, tenantId: 10, typ: 'staff', aud: 'staff', tokenVersion: 0 };
  const forged = forger.signAccess(claims).token;
  const wrong = [];
  for (const r of routes.filter((x) => !PUBLIC.includes(x.name))) {
    const url = r.path.replace(/\{[^}]+\}/g, '1');
    for (const token of [null, forged]) {
      const req = request(app)[r.method](url);
      const res = await (token ? req.set('Authorization', `Bearer ${token}`) : req);
      if (res.status !== 401) wrong.push(`${r.name} ${token ? 'forged' : 'no token'} → ${res.status}`);
    }
  }
  expect(wrong).toEqual([]);
}, 60_000);
