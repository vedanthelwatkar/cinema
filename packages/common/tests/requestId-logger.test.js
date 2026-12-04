'use strict';
const express = require('express');
const request = require('supertest');
const { Writable } = require('node:stream');
const winston = require('winston');
const { requestId } = require('../src/requestId');
const { createLogger, redact } = require('../src/logger');

function app() {
  const a = express();
  a.use(requestId());
  a.get('/', (req, res) => res.json({ id: req.id }));
  return a;
}

describe('requestId', () => {
  test('accepts a safe inbound id', async () => {
    const res = await request(app()).get('/').set('X-Request-Id', 'abc_DEF-12345');
    expect(res.body.id).toBe('abc_DEF-12345');
    expect(res.headers['x-request-id']).toBe('abc_DEF-12345');
  });

  test.each(['short', 'has space inside', 'bad.dotted.id1', '<script>alert(1)</script>', 'x'.repeat(65)])(
    'replaces unsafe inbound id %j',
    async (bad) => {
      const res = await request(app()).get('/').set('X-Request-Id', bad);
      expect(res.body.id).toMatch(/^req_[a-f0-9]{32}$/);
    },
  );

  test('mints one when absent', async () => {
    const res = await request(app()).get('/');
    expect(res.body.id).toMatch(/^req_[a-f0-9]{32}$/);
  });
});

describe('logger redaction', () => {
  function capture() {
    const lines = [];
    const stream = new Writable({
      write(chunk, enc, cb) {
        lines.push(JSON.parse(chunk.toString()));
        cb();
      },
    });
    const log = createLogger({ level: 'debug', transports: [new winston.transports.Stream({ stream })] });
    return { log, lines };
  }

  test('redacts password, token, authorization, cookie, *secret* and *Encrypted at any depth', () => {
    const { log, lines } = capture();
    log.info('x', {
      password: 'p',
      body: { newPassword: 'n', refreshToken: 't', nested: [{ apiSecret: 's' }] },
      headers: { authorization: 'Bearer abc', cookie: 'rt=1' },
      SecretEncrypted: 'blob',
      WebhookSecretEncrypted: 'blob',
      email: 'a@b.test',
    });
    const line = lines[0];
    const text = JSON.stringify(line);
    expect(text).not.toMatch(/"p"|"n"|"t"|"s"|Bearer|rt=1|blob/);
    expect(line.email).toBe('a@b.test');
    expect(line.body.newPassword).toBe('[REDACTED]');
    expect(line.headers.authorization).toBe('[REDACTED]');
    expect(line.SecretEncrypted).toBe('[REDACTED]');
  });

  test('redact handles cycles and errors', () => {
    const o = { a: 1 };
    o.self = o;
    expect(redact(o).self).toBe('[CIRCULAR]');
    expect(redact({ e: new Error('boom') }).e.message).toBe('boom');
  });
});
