'use strict';
// Shared app-shell checks for the services that are still shells (A6.14: one copy instead of four
// identical health.test.js files). Each service's health.test.js calls appShellSuite(name, createApp).
const request = require('supertest');
const { loadEnv, parts } = require('@cbp/common/env');

function appShellSuite(name, createApp, { base }) {
  const env = loadEnv([parts.base], {
    NODE_ENV: 'test',
    PORT: '1',
    CORS_ALLOWED_ORIGINS: 'http://allowed.test',
  });

  describe(`${name} app shell`, () => {
    const app = createApp(env);

    test('GET /health → 200 {"status":"ok"} with no auth, a request id and no x-powered-by', async () => {
      const res = await request(app).get('/health');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'ok' });
      expect(res.headers['x-request-id']).toMatch(/^req_/);
      expect(res.headers['x-powered-by']).toBeUndefined();
    });

    test('helmet: nosniff, frame denial and a content security policy', async () => {
      const res = await request(app).get('/health');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-frame-options']).toBe('SAMEORIGIN');
      expect(res.headers['content-security-policy']).toMatch(/default-src 'self'/);
    });

    test('CORS: allow-listed origin only', async () => {
      const ok = await request(app).get('/health').set('Origin', 'http://allowed.test');
      expect(ok.headers['access-control-allow-origin']).toBe('http://allowed.test');
      const bad = await request(app).get('/health').set('Origin', 'http://evil.test');
      expect(bad.headers['access-control-allow-origin']).toBeUndefined();
    });

    test('API docs: page and spec on, nothing when API_DOCS_ENABLED is off', async () => {
      const page = await request(app).get(`${base}/docs`);
      expect(page.status).toBe(200);
      expect(page.headers['content-type']).toMatch(/text\/html/);
      expect(page.headers['content-security-policy']).toMatch(/^default-src 'none'/);
      expect(page.text).toContain(`${name} API`);
      const spec = await request(app).get(`${base}/docs/openapi.json`);
      expect(spec.body.info.title).toBe(`${name} API`);
      const off = createApp({ ...env, API_DOCS_ENABLED: false });
      expect((await request(off).get(`${base}/docs`)).status).toBe(404);
      expect((await request(off).get(`${base}/docs/openapi.json`)).status).toBe(404);
    });

    test('unknown route → standard 404 body', async () => {
      const res = await request(app).get('/nope');
      expect(res.status).toBe(404);
      expect(res.body.error).toMatchObject({ code: 'NOT_FOUND', requestId: expect.stringMatching(/^req_/) });
    });

    test('JSON body over 100 KB → 413 PAYLOAD_TOO_LARGE', async () => {
      const res = await request(app)
        .post('/nope')
        .set('Content-Type', 'application/json')
        .send(JSON.stringify({ a: 'x'.repeat(110 * 1024) }));
      expect(res.status).toBe(413);
      expect(res.body.error.code).toBe('PAYLOAD_TOO_LARGE');
    });
  });
}

module.exports = { appShellSuite };
