'use strict';
const request = require('supertest');
const { makeApp, makeEnv } = require('./helpers');

describe('backoffice app shell', () => {
  const app = makeApp(makeEnv({ CORS_ALLOWED_ORIGINS: 'http://allowed.test' }));

  test('GET /health → 200 {"status":"ok"} with no auth', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  test('CORS: allow-listed origin only', async () => {
    const ok = await request(app).get('/health').set('Origin', 'http://allowed.test');
    expect(ok.headers['access-control-allow-origin']).toBe('http://allowed.test');
    const bad = await request(app).get('/health').set('Origin', 'http://evil.test');
    expect(bad.headers['access-control-allow-origin']).toBeUndefined();
  });

  test('unknown route → standard 404 body', async () => {
    const res = await request(app).get('/nope');
    expect(res.status).toBe(404);
    expect(res.body.error).toMatchObject({ code: 'NOT_FOUND' });
  });
});
