'use strict';
const request = require('supertest');
const { loadEnv, parts } = require('@cbp/common/env');
const { createApp } = require('../src/app');

const env = loadEnv([parts.base], {
  NODE_ENV: 'test',
  PORT: '1',
  CORS_ALLOWED_ORIGINS: 'http://allowed.test',
});

describe('backoffice app shell', () => {
  const app = createApp(env);

  test('GET /health → 200 {"status":"ok"} with no auth and nothing else', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
    expect(res.headers['x-request-id']).toMatch(/^req_/);
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  test('security headers (helmet) are set', async () => {
    const res = await request(app).get('/health');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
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

  test('JSON body over 100kb → 413', async () => {
    const res = await request(app)
      .post('/nope')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ a: 'x'.repeat(110 * 1024) }));
    expect(res.status).toBe(413);
  });
});
