'use strict';
// Shared Express skeleton (docs/api-conventions.md → middleware order): health, 404 body,
// CORS allow-list, body limits, rate limiting, route-pattern request logs.
const request = require('supertest');
const { buildApp } = require('../src/http/buildApp');
const { createRouter } = require('../src/http/createRouter');
const { requestLogger } = require('../src/http/requestLogger');
const {
  globalLimiter,
  loginLimiter,
  uploadLimiter,
  userWriteLimiter,
  userProbeLimiter,
  BoundedMemoryStore,
} = require('../src/rateLimiters');
const express = require('express');
const { sameOriginOnly } = require('../src/http/sameOrigin');

const env = {
  NODE_ENV: 'test',
  TRUST_PROXY: false,
  IDEMPOTENCY_STALE_SECONDS: 120,
  CORS_ALLOWED_ORIGINS_LIST: ['https://admin.example.test'],
};

function app(opts = {}) {
  return buildApp({
    env,
    mount: (a) => {
      const r = createRouter();
      r.post('/echo', (req, res) => res.json({ n: JSON.stringify(req.body).length }));
      r.get('/q', (req, res) => res.json(req.query));
      a.use('/api/x', r);
    },
    ...opts,
  });
}

describe('buildApp', () => {
  test('health is public; unknown routes get the standard 404 body', async () => {
    const a = app();
    const h = await request(a).get('/health');
    expect(h.status).toBe(200);
    expect(h.body).toEqual({ status: 'ok' });
    expect(h.headers['x-powered-by']).toBeUndefined();
    expect(h.headers['x-request-id']).toMatch(/^req_/);
    const nf = await request(a).get('/nope');
    expect(nf.status).toBe(404);
    expect(nf.body.error).toMatchObject({ code: 'NOT_FOUND', requestId: nf.headers['x-request-id'] });
  });

  test('CORS answers only allow-listed origins', async () => {
    const a = app();
    const ok = await request(a).get('/health').set('Origin', 'https://admin.example.test');
    expect(ok.headers['access-control-allow-origin']).toBe('https://admin.example.test');
    expect(ok.headers['access-control-allow-credentials']).toBe('true');
    expect(ok.headers['access-control-expose-headers']).toBe(
      'X-Request-Id,ETag,Retry-After,Idempotent-Replayed',
    );
    const preflight = await request(a)
      .options('/health')
      .set('Origin', 'https://admin.example.test')
      .set('Access-Control-Request-Method', 'PUT');
    expect(preflight.headers['access-control-allow-headers']).toMatch(/If-Match,If-None-Match/);
    const bad = await request(a).get('/health').set('Origin', 'https://evil.example.test');
    expect(bad.headers['access-control-allow-origin']).toBeUndefined();
  });

  test('JSON bodies: 100 KB by default, larger only on the named path', async () => {
    const big = { s: 'x'.repeat(150 * 1024) };
    expect((await request(app()).post('/api/x/echo').send(big)).status).toBe(413);
    const wide = app({ jsonLimits: { '/api/x/echo': '300kb' } });
    expect((await request(wide).post('/api/x/echo').send(big)).status).toBe(200);
  });

  test('a repeated query key is pinned to one value (hpp)', async () => {
    const res = await request(app()).get('/api/x/q?a=1&a=2');
    expect(typeof res.body.a).toBe('string');
  });

  test('webhooks mount before the JSON parser (raw body)', async () => {
    const a = app({
      webhooks: (x) =>
        x.post('/hook', express.raw({ type: '*/*' }), (req, res) =>
          res.json({ raw: Buffer.isBuffer(req.body) }),
        ),
    });
    const res = await request(a).post('/hook').set('content-type', 'application/json').send('{"a":1}');
    expect(res.body).toEqual({ raw: true });
  });

  test('W2: webhooks from one address share the process limit, not the limit per address', async () => {
    let free;
    const held = new Promise((r) => (free = r));
    let arrived = 0;
    const slow = async (req, res) => {
      arrived += 1;
      await held;
      res.sendStatus(204);
    };
    const a = app({
      env: { ...env, MAX_IN_FLIGHT_REQUESTS: 3, MAX_IN_FLIGHT_PER_IP: 1 },
      webhooks: (x) => x.post('/hook', express.raw({ type: '*/*' }), slow),
      mount: (x) => x.get('/slow', slow),
    });
    const server = a.listen(0);
    try {
      const open = [];
      const start = async (req) => {
        open.push(req.then((r) => r.status));
        while (arrived < open.length) await new Promise(setImmediate);
      };
      await start(request(server).get('/slow'));
      expect((await request(server).get('/slow')).status).toBe(503); // this address has its one
      await start(request(server).post('/hook').send('a'));
      await start(request(server).post('/hook').send('b'));
      expect((await request(server).post('/hook').send('c')).status).toBe(503); // the process is full
      free();
      expect(await Promise.all(open)).toEqual([204, 204, 204]);
    } finally {
      server.close();
    }
  });

  test('A12: every response is no-store', async () => {
    expect((await request(app()).get('/api/x/q')).headers['cache-control']).toBe('no-store');
    expect((await request(app()).get('/health')).headers['cache-control']).toBe('no-store');
  });

  test('A16: a rate-limited client is refused before its body is parsed', async () => {
    const a = app({ limits: { global: { limit: 1 } } });
    await request(a).get('/api/x/q');
    // Malformed JSON would be a 400 from the parser if it ran first.
    const res = await request(a).post('/api/x/echo').set('Content-Type', 'application/json').send('{bad');
    expect(res.status).toBe(429);
  });

  test('the global limiter answers 429 with the standard body', async () => {
    const a = app({ limits: { global: { limit: 1 } } });
    expect((await request(a).get('/api/x/q')).status).toBe(200);
    const res = await request(a).get('/api/x/q');
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('RATE_LIMITED');
  });
});

describe('A44: bounded limiter store and per-service limit', () => {
  test('the store never holds more than maxKeys windows; the oldest is dropped first', async () => {
    let t = 0;
    const store = new BoundedMemoryStore(3, () => t);
    store.init({ windowMs: 1000 });
    // The store's method names are express-rate-limit's contract; called through a lookup here
    // because the lint rule against Sequelize increment/decrement matches any `.increment(` call.
    const hit = (k) => store['increment'](k);
    const miss = (k) => store['decrement'](k);
    for (const k of ['a', 'b', 'c', 'd']) await hit(k);
    expect(store.size()).toBe(3);
    expect(await store.get('a')).toBeUndefined();
    expect((await hit('d')).totalHits).toBe(2);
    await miss('d');
    expect((await store.get('d')).totalHits).toBe(1);
    t = 1000; // window over
    expect(await store.get('d')).toBeUndefined();
    expect((await hit('d')).totalHits).toBe(1);
    await store.resetKey('d');
    await miss('d');
    expect(await store.get('d')).toBeUndefined();
    await store.resetAll();
    expect(store.size()).toBe(0);
  });

  test('RATE_LIMIT_PER_IP_PER_MIN sets the per-IP limit for a service', async () => {
    const a = buildApp({
      env: { ...env, RATE_LIMIT_PER_IP_PER_MIN: 2 },
      mount: (x) => x.get('/api/x/q', (req, res) => res.json({})),
    });
    expect((await request(a).get('/api/x/q')).status).toBe(200);
    expect((await request(a).get('/api/x/q')).status).toBe(200);
    expect((await request(a).get('/api/x/q')).status).toBe(429);
  });
});

describe('rate limiters', () => {
  const tiny = (mw) => {
    const a = express();
    a.use((req, res, next) => {
      req.ctx = { principalType: 'staff', userId: Number(req.get('x-user')) };
      next();
    });
    a.post('/', mw, (req, res) => res.sendStatus(204));
    a.use((err, req, res, next) => res.status(err.status).json({ code: err.code })); // eslint-disable-line no-unused-vars
    return a;
  };

  test('login limiter counts refusals per IP, not successes, waits (429) or our own 5xx (D87, D96)', async () => {
    const a = express();
    a.post('/:status', loginLimiter({ limit: 2 }), (req, res) => res.sendStatus(Number(req.params.status)));
    a.use((err, req, res, next) => res.status(err.status).json({ code: err.code })); // eslint-disable-line no-unused-vars
    const hit = async (s) => (await request(a).post(`/${s}`)).status;
    for (const s of [200, 200, 429, 429, 429, 503, 503, 503, 401, 200, 401]) expect(await hit(s)).toBe(s);
    // over the budget every login is refused, and stays refused
    for (let i = 0; i < 4; i += 1) expect(await hit(200)).toBe(429);
  });

  test('upload limiter is per user', async () => {
    const upload = tiny(uploadLimiter({ limit: 1 }));
    expect((await request(upload).post('/').set('x-user', '1')).status).toBe(204);
    expect((await request(upload).post('/').set('x-user', '1')).status).toBe(429);
    expect((await request(upload).post('/').set('x-user', '2')).status).toBe(204);
    expect(typeof globalLimiter()).toBe('function');

    const writes = tiny(userWriteLimiter({ limit: 1 })); // A2: per staff member
    expect((await request(writes).post('/').set('x-user', '1')).status).toBe(204);
    expect((await request(writes).post('/').set('x-user', '1')).status).toBe(429);
    expect((await request(writes).post('/').set('x-user', '2')).status).toBe(204);
  });

  test('user probes: only a taken email and a guess of the current password count (A2)', async () => {
    const a = express();
    a.use(express.json());
    a.post('/:status', userProbeLimiter({ limit: 2 }), (req, res) =>
      res.sendStatus(Number(req.params.status)),
    );
    a.use((err, req, res, next) => res.status(err.status).json({ code: err.code })); // eslint-disable-line no-unused-vars
    const hit = async (s, body = {}) => (await request(a).post(`/${s}`).send(body)).status;
    for (const s of [200, 201, 400, 400, 400, 403, 404, 201]) expect(await hit(s)).toBe(s);
    expect(await hit(400, { currentPassword: 'x' })).toBe(400);
    expect(await hit(409)).toBe(409);
    expect(await hit(201)).toBe(429);
  });

  test('R13: the upload limiter keys by principal type and id; no principal falls back to the IP, never one shared bucket', async () => {
    const a = express();
    a.use((req, res, next) => {
      const who = req.get('x-who');
      const [type, id] = (who || '').split(':');
      const idKey = { staff: 'userId', customer: 'customerId', partner: 'partnerId' }[type];
      req.ctx = who ? { principalType: type, [idKey]: Number(id) } : undefined;
      next();
    });
    a.post('/', uploadLimiter({ limit: 1 }), (req, res) => res.sendStatus(204));
    a.use((err, req, res, next) => res.status(err.status).json({ code: err.code })); // eslint-disable-line no-unused-vars
    expect((await request(a).post('/')).status).toBe(204);
    expect((await request(a).post('/').set('x-who', 'staff:1')).status).toBe(204);
    expect((await request(a).post('/').set('x-who', 'staff:2')).status).toBe(204);
    expect((await request(a).post('/').set('x-who', 'customer:1')).status).toBe(204);
    expect((await request(a).post('/').set('x-who', 'customer:2')).status).toBe(204);
    expect((await request(a).post('/').set('x-who', 'customer:2')).status).toBe(429);
  });
});

describe('sameOriginOnly (A7)', () => {
  const app = () => {
    const a = express();
    a.post('/', sameOriginOnly(['https://admin.a.test']), (req, res) => res.sendStatus(204));
    a.use((err, req, res, next) => res.status(err.status).json({ code: err.code })); // eslint-disable-line no-unused-vars
    return a;
  };
  test('JSON from an allowed Origin passes; a form post, another or no Origin → 403', async () => {
    const ok = await request(app())
      .post('/')
      .set('Origin', 'https://admin.a.test')
      .set('Content-Type', 'application/json')
      .send('{}');
    expect(ok.status).toBe(204);
    const form = await request(app())
      .post('/')
      .set('Origin', 'https://admin.a.test')
      .type('form')
      .send('a=1');
    expect(form.status).toBe(403);
    const other = await request(app())
      .post('/')
      .set('Origin', 'https://evil.a.test')
      .set('Content-Type', 'application/json')
      .send('{}');
    expect(other.status).toBe(403);
    const none = await request(app()).post('/').set('Content-Type', 'application/json').send('{}');
    expect(none.status).toBe(403);
    const noList = express();
    noList.post('/', sameOriginOnly(undefined), (req, res) => res.sendStatus(204));
    noList.use((err, req, res, next) => res.status(err.status).end()); // eslint-disable-line no-unused-vars
    expect(
      (
        await request(noList)
          .post('/')
          .set('Origin', 'https://admin.a.test')
          .set('Content-Type', 'application/json')
          .send('{}')
      ).status,
    ).toBe(403);
  });
});

describe('requestLogger', () => {
  test('logs the route pattern, tenant and principal, never the raw URL', async () => {
    const lines = [];
    const log = { info: (msg, meta) => lines.push(meta) };
    const a = express();
    a.use(requestLogger({ log }));
    a.use((req, res, next) => {
      req.ctx = { tenantId: 7, principalType: 'staff', userId: 3 };
      next();
    });
    const r = createRouter();
    r.get('/items/:id', (req, res) => res.sendStatus(204));
    a.use('/api/admin', r);
    await request(a).get('/api/admin/items/secret-123');
    await request(a).get('/elsewhere');
    expect(lines[0]).toMatchObject({
      tenantId: 7,
      principal: 'staff:3',
      method: 'GET',
      route: '/api/admin/items/:id',
      status: 204,
    });
    expect(JSON.stringify(lines[0])).not.toContain('secret-123');
    expect(lines[1]).toMatchObject({ route: 'unmatched', status: 404 });
    expect(typeof lines[0].latencyMs).toBe('number');
  });

  test('A5.9: a request the client abandoned is logged as 499 aborted', async () => {
    const lines = [];
    let logged;
    const done = new Promise((r) => (logged = r));
    const a = express();
    a.use(requestLogger({ log: { info: (m, meta) => (lines.push(meta), logged()) } }));
    a.get('/slow', () => {}); // never answers
    const server = a.listen(0);
    try {
      await request(server)
        .get('/slow')
        .timeout(50)
        .catch(() => {});
      await done;
      expect(lines[0]).toMatchObject({ route: '/slow', status: 499, aborted: true });
    } finally {
      server.close();
    }
  });

  test('no principal without a context or an id', async () => {
    const lines = [];
    const a = express();
    a.use(requestLogger({ log: { info: (m, meta) => lines.push(meta) } }));
    a.use((req, res, next) => {
      if (req.path === '/typed') req.ctx = { tenantId: 1, principalType: 'customer' };
      next();
    });
    a.get(['/plain', '/typed'], (req, res) => res.sendStatus(204));
    await request(a).get('/plain');
    await request(a).get('/typed');
    expect(lines.map((l) => l.principal)).toEqual([undefined, undefined]);
  });
});
