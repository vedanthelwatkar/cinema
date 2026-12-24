'use strict';
const { randomUUID } = require('node:crypto');
// Unit tests against an in-memory IdempotencyKey table with the same unique key as the DB.
// The DB-backed version (real locks, real constraint) is tests/idempotency.int.test.js.
jest.mock('@cbp/db', () => {
  const { UniqueConstraintError, QueryTypes } = require('sequelize');
  const { AsyncLocalStorage } = require('node:async_hooks');
  const tx = new AsyncLocalStorage(); // like CLS: a nested withTransaction joins the open one
  let nextTx = 1;
  const rows = new Map();
  const state = { failNextCommit: false, deletes: [], beforeReclaim: null, releaseDelayMs: 0, doneTx: [] };
  let nextId = 1;
  const k = (r) => `${r.tenantId}|${r.principalKey}|${r.scope}|${r.key}`;
  const query = async (sql, { replacements: r }) => {
    await new Promise((res) => setImmediate(res)); // force interleaving
    if (sql.includes('INSERT INTO dbo.IdempotencyKey')) {
      if (rows.has(k(r))) throw new UniqueConstraintError({ message: 'dup' });
      const row = {
        Id: nextId++,
        TenantId: r.tenantId,
        key: k(r),
        RequestHash: r.hash,
        Status: 'IN_PROGRESS',
        ResponseCode: null,
        ResponseBody: null,
        Expired: 0,
        Stale: 0,
      };
      rows.set(k(r), row);
      if (state.failCommitAfterClaim) {
        state.failCommitAfterClaim = false;
        state.failNextCommit = true; // the claim's own transaction is already running
      }
      return [{ id: row.Id }];
    }
    if (sql.includes('UPDLOCK')) {
      const held = [...rows.values()].find((x) => x.Id === r.id && x.TenantId === r.tenantId);
      return held && held.Status === 'IN_PROGRESS' ? [{ Id: held.Id }] : [];
    }
    if (sql.trim().startsWith('SELECT')) {
      const row = rows.get(k(r));
      return row ? [{ ...row }] : [];
    }
    const byId = [...rows.values()].find((x) => x.Id === r.id && x.TenantId === r.tenantId);
    if (sql.trim().startsWith('DELETE')) {
      state.deletes.push(sql.includes('ExpiresAtUtc') ? 'reclaim' : 'release');
      if (!sql.includes('ExpiresAtUtc') && state.releaseDelayMs)
        await new Promise((res) => setTimeout(res, state.releaseDelayMs));
      if (sql.includes('ExpiresAtUtc') && state.reclaimDeadlock) {
        state.reclaimDeadlock = false;
        if (byId) rows.delete(byId.key); // the other side (the purge job) deleted it
        throw Object.assign(new Error('deadlock victim'), { parent: { number: 1205 } });
      }
      if (sql.includes('ExpiresAtUtc')) {
        // Compare-and-set reclaim: the row may have moved on since the claim read it.
        if (state.beforeReclaim) state.beforeReclaim(byId);
        const cur = [...rows.values()].find((x) => x.Id === r.id && x.TenantId === r.tenantId);
        if (cur && (cur.Expired || (cur.Status === 'IN_PROGRESS' && cur.Stale))) rows.delete(cur.key);
        return undefined;
      }
      if (byId && byId.Status === 'IN_PROGRESS') rows.delete(byId.key);
      return undefined;
    }
    if (sql.includes("SET Status = 'DONE'")) {
      state.doneTx.push(tx.getStore());
      if (!byId || byId.Status !== 'IN_PROGRESS') return [undefined, 0];
      Object.assign(byId, { Status: 'DONE', ResponseCode: r.code, ResponseBody: r.body });
      return [undefined, 1];
    }
    throw new Error(`unexpected SQL ${sql}`);
  };
  const module = { exports: null };
  module.exports = {
    __tx: tx,
    isDbUnavailable: () => false,
    isDeadlock: (err) => Boolean(err && err.parent && err.parent.number === 1205),
    // A4.20: a fresh transaction, never the one open around the caller.
    withDetachedTransaction: (ctx, fn) => tx.exit(() => module.exports.withTransaction(ctx, fn)),
    __rows: rows,
    QueryTypes,
    UniqueConstraintError,
    getSequelize: () => ({ query }),
    __state: state,
    // Optional failing COMMIT: run fn, then roll the fake table back to its snapshot and throw.
    withTransaction: async (_ctx, fn) => {
      if (!tx.getStore()) return tx.run(nextTx++, () => module.exports.withTransaction(_ctx, fn));
      if (!state.failNextCommit) return fn();
      state.failNextCommit = false;
      const snapshot = new Map([...rows].map(([k, v]) => [k, { ...v }]));
      await fn();
      rows.clear();
      for (const [k, v] of snapshot) rows.set(k, v);
      throw new Error('commit failed');
    },
  };
  return module.exports;
});

const express = require('express');
const request = require('supertest');
const db = require('@cbp/db');
const {
  idempotency,
  respondIdempotent,
  requestHash,
  canonicalJson,
  configureIdempotency: configure,
} = require('../src/idempotency');

configure({ nodeEnv: 'test' });
const { errorHandler } = require('../src/errorHandler');

const KEY = randomUUID(); // any valid key; fresh per run
const flush = () => new Promise((r) => setTimeout(r, 20));

function makeApp({ principal = { userId: 1 }, handler } = {}) {
  const app = express();
  app.use(express.json());
  const calls = { n: 0 };
  app.use((req, res, next) => {
    req.ctx = { tenantId: Number(req.get('x-test-tenant') || 10), principalType: 'staff', ...principal };
    next();
  });
  app.post(
    '/things',
    idempotency(),
    handler ||
      (async (req, res) => {
        calls.n += 1;
        await new Promise((r) => setTimeout(r, 30));
        await respondIdempotent(req, res, 201, async () => ({ id: calls.n, name: req.body.name }));
      }),
  );
  app.use(errorHandler());
  return { app, calls };
}

beforeEach(() => {
  db.__rows.clear();
  db.__state.deletes = [];
  db.__state.beforeReclaim = null;
  db.__state.releaseDelayMs = 0;
  db.__state.doneTx = [];
});

test('canonical hash ignores key order but not values', () => {
  expect(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe('{"a":[2,{"c":2,"d":1}],"b":1}');
  expect(requestHash('post', '/x', { a: 1, b: 2 })).toBe(requestHash('POST', '/x', { b: 2, a: 1 }));
  expect(requestHash('POST', '/x', { a: 1 })).not.toBe(requestHash('POST', '/x', { a: 2 }));
  expect(requestHash('POST', '/x', { a: 1 })).not.toBe(requestHash('POST', '/y', { a: 1 }));
});

test('400 without the header, 400 for a non-UUID key', async () => {
  const { app } = makeApp();
  expect((await request(app).post('/things').send({})).status).toBe(400);
  const res = await request(app).post('/things').set('Idempotency-Key', 'abc').send({});
  expect(res.status).toBe(400);
  expect(res.body.error.code).toBe('VALIDATION_ERROR');
});

test('same key + same body replays the stored response; the handler runs once', async () => {
  const { app, calls } = makeApp();
  const first = await request(app).post('/things').set('Idempotency-Key', KEY).send({ name: 'a' });
  const second = await request(app)
    .post('/things')
    .set('Idempotency-Key', KEY.toUpperCase())
    .send({ name: 'a' });
  expect(first.status).toBe(201);
  expect(second.status).toBe(201);
  expect(second.body).toEqual(first.body);
  expect(second.headers['idempotent-replayed']).toBe('true');
  expect(calls.n).toBe(1);
});

test('same key + different body → 409 IDEMPOTENCY_KEY_REUSED', async () => {
  const { app } = makeApp();
  await request(app).post('/things').set('Idempotency-Key', KEY).send({ name: 'a' });
  const res = await request(app).post('/things').set('Idempotency-Key', KEY).send({ name: 'b' });
  expect(res.status).toBe(409);
  expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
});

test('two concurrent requests with one key → exactly one handler run; the other gets 409 IN_PROGRESS', async () => {
  const { app, calls } = makeApp();
  const [a, b] = await Promise.all([
    request(app).post('/things').set('Idempotency-Key', KEY).send({ name: 'a' }),
    request(app).post('/things').set('Idempotency-Key', KEY).send({ name: 'a' }),
  ]);
  expect(calls.n).toBe(1);
  expect([a.status, b.status].sort()).toEqual([201, 409]);
  expect([a, b].find((r) => r.status === 409).body.error.code).toBe('IDEMPOTENCY_IN_PROGRESS');
});

test('a 5xx deletes the key so the client can retry; a 4xx is stored and replayed', async () => {
  let fail = true;
  const { app } = makeApp({
    handler: (req, res) =>
      fail
        ? res.status(503).json({ error: { code: 'X' } })
        : res.status(422).json({ error: { code: 'NOPE' } }),
  });
  expect((await request(app).post('/things').set('Idempotency-Key', KEY).send({})).status).toBe(503);
  await flush();
  expect(db.__rows.size).toBe(0);
  fail = false;
  expect((await request(app).post('/things').set('Idempotency-Key', KEY).send({})).status).toBe(422);
  await flush();
  const replay = await request(app).post('/things').set('Idempotency-Key', KEY).send({});
  expect(replay.status).toBe(422);
  expect(replay.headers['idempotent-replayed']).toBe('true');
});

test('expired or stale IN_PROGRESS rows are reclaimed', async () => {
  const { app, calls } = makeApp();
  await request(app).post('/things').set('Idempotency-Key', KEY).send({ name: 'a' });
  [...db.__rows.values()][0].Expired = 1;
  const res = await request(app)
    .post('/things')
    .set('Idempotency-Key', KEY)
    .send({ name: 'other body is fine after expiry' });
  expect(res.status).toBe(201);
  expect(calls.n).toBe(2);
  const row = [...db.__rows.values()][0];
  Object.assign(row, { Status: 'IN_PROGRESS', Stale: 1 });
  expect((await request(app).post('/things').set('Idempotency-Key', KEY).send({ name: 'x' })).status).toBe(
    201,
  );
});

test('keys are scoped per tenant and per principal', async () => {
  const { app, calls } = makeApp();
  await request(app).post('/things').set('Idempotency-Key', KEY).send({ name: 'a' });
  const otherTenant = await request(app)
    .post('/things')
    .set('Idempotency-Key', KEY)
    .set('x-test-tenant', '20')
    .send({ name: 'b' });
  expect(otherTenant.status).toBe(201);
  expect(otherTenant.headers['idempotent-replayed']).toBeUndefined();
  const { app: app2 } = makeApp({ principal: { userId: 2 } });
  const otherUser = await request(app2).post('/things').set('Idempotency-Key', KEY).send({ name: 'c' });
  expect(otherUser.status).toBe(201);
  expect(calls.n).toBe(2);
});

test('a failed business commit (after DONE was written in it) leaves the key cleanable, not stuck', async () => {
  const { app, calls } = makeApp();
  db.__state.failCommitAfterClaim = true;
  expect((await request(app).post('/things').set('Idempotency-Key', KEY).send({ name: 'a' })).status).toBe(
    500,
  );
  await flush();
  expect(calls.n).toBe(1);
  expect(db.__rows.size).toBe(0); // 5xx → deleted, so a retry runs again
  expect((await request(app).post('/things').set('Idempotency-Key', KEY).send({ name: 'a' })).status).toBe(
    201,
  );
});

test('reclaim is compare-and-set: a stale row finalised meanwhile is replayed, not re-run', async () => {
  const { app, calls } = makeApp();
  await request(app).post('/things').set('Idempotency-Key', KEY).send({ name: 'a' });
  const row = [...db.__rows.values()][0];
  const done = { Status: row.Status, ResponseCode: row.ResponseCode, ResponseBody: row.ResponseBody };
  // The retry reads the row as stale IN_PROGRESS; by the time its DELETE runs, the original
  // request has committed DONE (it held the row lock until then).
  Object.assign(row, { Status: 'IN_PROGRESS', Stale: 1 });
  db.__state.beforeReclaim = (r) => Object.assign(r, done, { Stale: 0 });
  const res = await request(app).post('/things').set('Idempotency-Key', KEY).send({ name: 'a' });
  expect(res.status).toBe(201);
  expect(res.headers['idempotent-replayed']).toBe('true');
  expect(calls.n).toBe(1);
  expect(db.__state.deletes).toEqual(['reclaim']);
});

test('reclaim attempts are bounded: a row that never becomes reclaimable → 409 IN_PROGRESS', async () => {
  const { app, calls } = makeApp();
  await request(app).post('/things').set('Idempotency-Key', KEY).send({ name: 'a' });
  const row = [...db.__rows.values()][0];
  Object.assign(row, { Status: 'IN_PROGRESS', Stale: 1 });
  db.__state.beforeReclaim = (r) => Object.assign(r, { Status: 'DONE_ELSEWHERE' }); // never deletable
  const res = await request(app).post('/things').set('Idempotency-Key', KEY).send({ name: 'a' });
  expect(res.status).toBe(409);
  expect(res.body.error.code).toBe('IDEMPOTENCY_IN_PROGRESS');
  expect(db.__state.deletes).toEqual(['reclaim', 'reclaim', 'reclaim']);
  expect(calls.n).toBe(1);
});

test('a handler whose claim was reclaimed as abandoned does not run its business work', async () => {
  let ran = false;
  const { app } = makeApp({
    handler: async (req, res, next) => {
      // A retry reclaimed this request's row and claimed the key for itself meanwhile.
      const mine = [...db.__rows.values()][0];
      db.__rows.set(mine.key, { ...mine, Id: 999 });
      try {
        await respondIdempotent(req, res, 201, async () => {
          ran = true;
          return {};
        });
      } catch (err) {
        next(err);
      }
    },
  });
  const res = await request(app).post('/things').set('Idempotency-Key', KEY).send({});
  expect(res.status).toBe(409);
  expect(res.body.error.code).toBe('IDEMPOTENCY_IN_PROGRESS');
  expect(ran).toBe(false);
  await flush();
  expect([...db.__rows.values()][0].Id).toBe(999); // the new owner's row is untouched
});

test('5xx cleanup only deletes a row that is still IN_PROGRESS', async () => {
  const { app } = makeApp({
    handler: (req, res) => {
      const mine = [...db.__rows.values()][0];
      mine.Status = 'DONE'; // finalised by another path before the 5xx was sent
      res.status(503).json({ error: { code: 'X' } });
    },
  });
  expect((await request(app).post('/things').set('Idempotency-Key', KEY).send({})).status).toBe(503);
  await flush();
  expect(db.__state.deletes).toEqual(['release']);
  expect(db.__rows.size).toBe(1);
});

describe('required-key routes must finalise through respondIdempotent', () => {
  const { configureIdempotency } = require('../src/idempotency');
  const { logger } = require('../src/logger');
  let errorLog;

  function bareApp(required) {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.ctx = { tenantId: 10, principalType: 'staff', userId: 1 };
      next();
    });
    app.post('/plain', idempotency({ required }), (req, res) => res.status(201).json({ ok: true }));
    app.use(errorHandler());
    return app;
  }

  beforeEach(() => {
    errorLog = jest.spyOn(logger, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    errorLog.mockRestore();
    configureIdempotency({ nodeEnv: 'test' });
  });

  test('NODE_ENV=test: a 2xx that bypassed it fails the request and logs the route', async () => {
    configureIdempotency({ nodeEnv: 'test' });
    const res = await request(bareApp(true)).post('/plain').set('Idempotency-Key', KEY).send({});
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('IDEMPOTENCY_NOT_FINALISED');
    expect(errorLog).toHaveBeenCalledWith(
      'idempotent write answered without respondIdempotent',
      expect.objectContaining({ route: 'POST /plain' }),
    );
    await flush();
    expect(db.__rows.size).toBe(0); // the 500 released the key
  });

  test('other environments: the response goes out, is stored by the fallback, and is logged at error level', async () => {
    configureIdempotency({ nodeEnv: 'production' });
    const res = await request(bareApp(true)).post('/plain').set('Idempotency-Key', KEY).send({});
    expect(res.status).toBe(201);
    expect(errorLog).toHaveBeenCalledWith(
      'idempotent write answered without respondIdempotent',
      expect.objectContaining({ route: 'POST /plain' }),
    );
    await flush();
    expect([...db.__rows.values()][0].Status).toBe('DONE');
  });

  test('optional-key routes may use the finish-handler fallback without an error', async () => {
    configureIdempotency({ nodeEnv: 'test' });
    const res = await request(bareApp(false)).post('/plain').set('Idempotency-Key', KEY).send({});
    expect(res.status).toBe(201);
    await flush();
    expect(errorLog).not.toHaveBeenCalled();
    expect([...db.__rows.values()][0].Status).toBe('DONE');
  });
});

describe('review R2/R3', () => {
  test('R2: dates hash by value (Joi has already turned them into Date objects); undefined keys are omitted', () => {
    const a = { at: new Date('2027-01-01T10:00:00Z') };
    const b = { at: new Date('2027-01-02T10:00:00Z') };
    expect(canonicalJson(a)).toBe('{"at":"2027-01-01T10:00:00.000Z"}');
    expect(requestHash('POST', '/x', a)).not.toBe(requestHash('POST', '/x', b));
    expect(canonicalJson({ a: 1, b: undefined })).toBe(canonicalJson({ a: 1 }));
    expect(canonicalJson(Buffer.from('ab'))).not.toBe(canonicalJson(Buffer.from('cd')));
  });

  function optionalApp(handler) {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.ctx = { tenantId: 10, principalType: 'staff', userId: 1 };
      next();
    });
    app.post('/opt', idempotency({ required: false }), handler);
    app.use(errorHandler());
    return app;
  }

  test('R3: an optional-key response is finalised before it is sent, so an immediate retry replays (no 409)', async () => {
    const app = optionalApp((req, res) => res.status(422).json({ error: { code: 'NOPE' } }));
    expect((await request(app).post('/opt').set('Idempotency-Key', KEY).send({})).status).toBe(422);
    const retry = await request(app).post('/opt').set('Idempotency-Key', KEY).send({});
    expect(retry.status).toBe(422);
    expect(retry.headers['idempotent-replayed']).toBe('true');
  });

  test('R3: a 5xx ended with res.end() is released before it is sent', async () => {
    const app = optionalApp((req, res) => res.status(503).end());
    expect((await request(app).post('/opt').set('Idempotency-Key', KEY).send({})).status).toBe(503);
    expect(db.__rows.size).toBe(0);
  });

  test('a handler that throws after answering does not send a second (500) response; the answer is what is stored', async () => {
    const app = optionalApp(async (req, res) => {
      res.status(201).json({ ok: true });
      throw new Error('late failure');
    });
    const first = await request(app).post('/opt').set('Idempotency-Key', KEY).send({});
    expect(first.status).toBe(201);
    expect(first.body).toEqual({ ok: true });
    const retry = await request(app).post('/opt').set('Idempotency-Key', KEY).send({});
    expect(retry.status).toBe(201);
    expect(retry.body).toEqual({ ok: true });
  });

  test('a second answer from the same handler is dropped: client and replay both see the first', async () => {
    const app = optionalApp((req, res) => {
      res.status(201).json({ ok: true });
      res.status(500).json({ error: { code: 'LATE' } });
    });
    const first = await request(app).post('/opt').set('Idempotency-Key', KEY).send({});
    expect(first.status).toBe(201);
    expect(first.body).toEqual({ ok: true });
    const retry = await request(app).post('/opt').set('Idempotency-Key', KEY).send({});
    expect([retry.status, retry.body]).toEqual([201, { ok: true }]);
  });

  test('R3: a 204 is replayed as an empty 204', async () => {
    const app = optionalApp((req, res) => res.status(204).end());
    expect((await request(app).post('/opt').set('Idempotency-Key', KEY).send({})).status).toBe(204);
    const retry = await request(app).post('/opt').set('Idempotency-Key', KEY).send({});
    expect(retry.status).toBe(204);
    expect(retry.text).toBe('');
    expect(retry.headers['idempotent-replayed']).toBe('true');
  });

  test('R3: a response too large to store is not replayed as a 2xx with an error body', async () => {
    const big = 'x'.repeat(70 * 1024);
    const { app } = makeApp({
      handler: (req, res) => respondIdempotent(req, res, 201, async () => ({ big })),
    });
    expect((await request(app).post('/things').set('Idempotency-Key', KEY).send({})).status).toBe(201);
    const retry = await request(app).post('/things').set('Idempotency-Key', KEY).send({});
    expect(retry.status).toBe(409);
    expect(retry.body.error.code).toBe('IDEMPOTENCY_RESPONSE_UNAVAILABLE');
  });
});

describe('F7: a streamed response (headers already sent when it ends)', () => {
  const { configureIdempotency } = require('../src/idempotency');
  const { logger } = require('../src/logger');
  let unhandled;
  const onUnhandled = (err) => unhandled.push(err);
  beforeEach(() => {
    unhandled = [];
    process.on('unhandledRejection', onUnhandled);
    jest.spyOn(logger, 'error').mockImplementation(() => {});
    jest.spyOn(logger, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    process.off('unhandledRejection', onUnhandled);
    jest.restoreAllMocks();
    configureIdempotency({ nodeEnv: 'test' });
  });

  function streamApp(required) {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.ctx = { tenantId: 10, principalType: 'staff', userId: 1 };
      next();
    });
    app.post('/stream', idempotency({ required }), (req, res) => {
      res.status(200).setHeader('Content-Type', 'text/plain');
      res.write('a,');
      res.write('b,');
      if (req.query.bare) res.end();
      else res.end('c');
    });
    app.use(errorHandler());
    return app;
  }

  test.each([
    ['optional key', false, 'test'],
    ['required key, production', true, 'production'],
    ['required key, test', true, 'test'],
  ])(
    '%s: the stream completes, nothing is left unhandled, the key is finalised',
    async (_n, required, nodeEnv) => {
      configureIdempotency({ nodeEnv });
      // Before F7 the restored headers threw after the stream had started: the end never came.
      const res = await request(streamApp(required))
        .post('/stream')
        .set('Idempotency-Key', KEY)
        .timeout(2000)
        .send({});
      expect([res.status, res.text]).toEqual([200, 'a,b,c']);
      await flush();
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
      // Stored as a non-JSON answer (DONE), never left IN_PROGRESS.
      expect([...db.__rows.values()].map((r) => r.Status)).toEqual(['DONE']);
    },
  );

  test('ended with a bare res.end() after the chunks: a retry is not replayed as an empty 200', async () => {
    const app = streamApp(false);
    const first = await request(app)
      .post('/stream?bare=1')
      .set('Idempotency-Key', KEY)
      .timeout(2000)
      .send({});
    expect([first.status, first.text]).toEqual([200, 'a,b,']);
    await flush();
    const retry = await request(app)
      .post('/stream?bare=1')
      .set('Idempotency-Key', KEY)
      .timeout(2000)
      .send({});
    expect(retry.status).toBe(409);
    expect(retry.body.error.code).toBe('IDEMPOTENCY_RESPONSE_UNAVAILABLE');
    expect(unhandled).toEqual([]);
  });
});

describe('A33/A52/A4.20: fallback gaps', () => {
  const { configureIdempotency } = require('../src/idempotency');
  const { logger } = require('../src/logger');
  let errorLog;
  beforeEach(() => {
    errorLog = jest.spyOn(logger, 'error').mockImplementation(() => {});
    jest.spyOn(logger, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    jest.restoreAllMocks();
    configureIdempotency({ nodeEnv: 'test' });
  });

  function appWith(mount, { required = false, opts = {} } = {}) {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.id = 'req_test1';
      req.ctx = { tenantId: 10, principalType: 'staff', userId: 1 };
      next();
    });
    mount(app, idempotency({ required, ...opts }));
    app.use(errorHandler());
    return app;
  }

  test('A33: a required route ending 204 without respondIdempotent fails under test, with code and requestId', async () => {
    const app = appWith((a, mw) => a.post('/x', mw, (req, res) => res.status(204).end()), { required: true });
    const res = await request(app).post('/x').set('Idempotency-Key', KEY).send({});
    expect(res.status).toBe(500);
    expect(res.body.error).toEqual({
      code: 'IDEMPOTENCY_NOT_FINALISED',
      message: 'POST /x must use respondIdempotent()',
      requestId: 'req_test1',
    });
    expect(errorLog).toHaveBeenCalledWith(
      'idempotent write answered without respondIdempotent',
      expect.objectContaining({ route: 'POST /x', requestId: 'req_test1' }),
    );
  });

  test('A33: the scope uses baseUrl on a plain express.Router, so two mounts of one path are independent', async () => {
    const app = appWith((a, mw) => {
      for (const base of ['/one', '/two']) {
        const r = express.Router();
        r.post('/x', mw, (req, res) => res.status(201).json({ base }));
        a.use(base, r);
      }
    });
    expect((await request(app).post('/one/x').set('Idempotency-Key', KEY).send({})).status).toBe(201);
    const two = await request(app).post('/two/x').set('Idempotency-Key', KEY).send({});
    expect([two.status, two.body]).toEqual([201, { base: '/two' }]);
    expect([...db.__rows.values()].map((r) => r.key.split('|')[2]).sort()).toEqual([
      'POST /one/x',
      'POST /two/x',
    ]);
  });

  test('A33: a non-JSON answer is not replayed as null; the retry learns it cannot be replayed', async () => {
    const app = appWith((a, mw) =>
      a.post('/x', mw, (req, res) => res.status(200).type('text/csv').send('a,b')),
    );
    expect((await request(app).post('/x').set('Idempotency-Key', KEY).send({})).text).toBe('a,b');
    const retry = await request(app).post('/x').set('Idempotency-Key', KEY).send({});
    expect(retry.status).toBe(409);
    expect(retry.body.error.code).toBe('IDEMPOTENCY_RESPONSE_UNAVAILABLE');
  });

  test('A33: a required-key client that disconnects before any answer releases the key; the late handler is refused', async () => {
    let late;
    const lateDone = new Promise((r) => (late = r));
    const app = appWith(
      (a, mw) =>
        a.post('/x', mw, async (req, res) => {
          await new Promise((r) => setTimeout(r, 150));
          try {
            await respondIdempotent(req, res, 201, async () => ({ ran: true }));
            late('ran');
          } catch (err) {
            late(err.code);
          }
        }),
      { required: true },
    );
    const server = app.listen(0);
    try {
      await request(server)
        .post('/x')
        .set('Idempotency-Key', KEY)
        .send({})
        .timeout(30)
        .catch(() => {});
      await flush();
      expect(db.__state.deletes).toContain('release');
      expect(db.__rows.size).toBe(0);
      expect(await lateDone).toBe('IDEMPOTENCY_IN_PROGRESS');
    } finally {
      server.close();
    }
  });

  test('A52: a 5xx is sent within the release bound even when the release is slow', async () => {
    db.__state.releaseDelayMs = 1000;
    const app = appWith((a, mw) => a.post('/x', mw, (req, res) => res.status(503).end()), {
      opts: { releaseWaitMs: 50 },
    });
    const t0 = Date.now();
    expect((await request(app).post('/x').set('Idempotency-Key', KEY).send({})).status).toBe(503);
    expect(Date.now() - t0).toBeLessThan(800);
  });

  test('A52: a replay sends the stored text as is (no parse and re-stringify)', async () => {
    const app = appWith((a, mw) => a.post('/x', mw, (req, res) => res.status(201).json({ a: 1 })));
    await request(app).post('/x').set('Idempotency-Key', KEY).send({});
    [...db.__rows.values()][0].ResponseBody = '{"a": 1,   "b": 2}';
    const retry = await request(app).post('/x').set('Idempotency-Key', KEY).send({});
    expect(retry.status).toBe(201);
    expect(retry.text).toBe('{"a": 1,   "b": 2}');
    expect(retry.headers['content-type']).toMatch(/^application\/json/);
  });

  test('A52: the stored-size limit counts UTF-8 bytes, not UTF-16 units', async () => {
    const wide = 'é'.repeat(40 * 1024); // 40 K characters, 80 KB of UTF-8
    const app = appWith((a, mw) => a.post('/x', mw, (req, res) => res.status(201).json({ wide })));
    expect((await request(app).post('/x').set('Idempotency-Key', KEY).send({})).status).toBe(201);
    const retry = await request(app).post('/x').set('Idempotency-Key', KEY).send({});
    expect(retry.body.error.code).toBe('IDEMPOTENCY_RESPONSE_UNAVAILABLE');
  });

  test('A4.20: the fallback stores DONE in its own transaction, never the one open around the answer', async () => {
    let handlerTx;
    const app = appWith((a, mw) =>
      a.post('/x', mw, (req, res) =>
        db.withTransaction(req.ctx, async () => {
          handlerTx = db.__tx.getStore();
          res.status(201).json({ ok: true });
        }),
      ),
    );
    expect((await request(app).post('/x').set('Idempotency-Key', KEY).send({})).status).toBe(201);
    expect(handlerTx).toBeDefined();
    expect(db.__state.doneTx).toHaveLength(1);
    expect(db.__state.doneTx[0]).not.toBe(handlerTx);
  });
});

describe('review: a 499 is never stored', () => {
  test('a request refused because its client left (499 CLIENT_CLOSED) releases the key like a 5xx', async () => {
    const { AppError } = require('../src/errors');
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.ctx = { tenantId: 10, principalType: 'staff', userId: 1 };
      next();
    });
    app.post('/opt', idempotency({ required: false }), (req, res, next) =>
      next(new AppError(499, 'CLIENT_CLOSED', 'The client closed the request.')),
    );
    app.use(errorHandler());
    expect((await request(app).post('/opt').set('Idempotency-Key', KEY).send({})).status).toBe(499);
    await flush();
    expect(db.__rows.size).toBe(0);
    expect(db.__state.deletes).toEqual(['release']);
  });
});

test('review: a reclaim that deadlocks with the purge job retries the claim instead of failing', async () => {
  const { app, calls } = makeApp();
  expect((await request(app).post('/things').set('Idempotency-Key', KEY).send({ name: 'a' })).status).toBe(
    201,
  );
  const row = [...db.__rows.values()][0];
  row.Expired = 1;
  db.__state.reclaimDeadlock = true;
  const again = await request(app).post('/things').set('Idempotency-Key', KEY).send({ name: 'a' });
  expect(again.status).toBe(201);
  expect(calls.n).toBe(2); // expired key: a fresh run
  expect(db.__state.reclaimDeadlock).toBe(false);
});
