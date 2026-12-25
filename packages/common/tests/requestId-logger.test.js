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

  test('A56: a line below the logger level is dropped before redaction runs; primitives pass through', () => {
    const lines = [];
    const stream = new Writable({
      write(chunk, enc, cb) {
        lines.push(JSON.parse(chunk.toString()));
        cb();
      },
    });
    const log = createLogger({ level: 'info', transports: [new winston.transports.Stream({ stream })] });
    let reads = 0;
    const deep = {
      get x() {
        reads += 1;
        return 1;
      },
    };
    log.debug('hot path', { deep });
    expect(reads).toBe(0);
    expect(lines).toHaveLength(0);
    log.info('kept', { deep, n: 3, ok: true, none: null, route: '/api/v1/x/:id' });
    expect(reads).toBe(1);
    expect(lines[0]).toMatchObject({ n: 3, ok: true, none: null, route: '/api/v1/x/:id', deep: { x: 1 } });
    log.silent = true;
    log.info('muted', { deep });
    expect(reads).toBe(1);
  });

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

  test('R4: dates stay ISO strings, buffers become base64, a repeated (non-circular) object is kept', () => {
    const at = new Date('2027-01-01T10:00:00Z');
    const shared = { x: 1 };
    const out = redact({ at, rowVersion: Buffer.from([0, 1, 2]), a: shared, b: shared });
    expect(out.at).toBe('2027-01-01T10:00:00.000Z');
    expect(out.rowVersion).toBe('AAEC');
    expect(out.b).toEqual({ x: 1 });
  });

  test('R4: payment and one-time-code keys are redacted; pincode and lookalikes are not', () => {
    const out = redact({
      otp: '1',
      otpCode: '2',
      customerOtp: '3',
      cvv: '4',
      pin: '5',
      cardPin: '6',
      card_number: '7',
      cardNumber: '8',
      credential: '9',
      gatewayCredentials: '10',
      passcode: '11',
      pincode: '400001',
      PinCode: '400001',
      footprint: 'ok',
      spin: 'ok',
    });
    for (const k of [
      'otp',
      'otpCode',
      'customerOtp',
      'cvv',
      'pin',
      'cardPin',
      'card_number',
      'cardNumber',
      'credential',
      'gatewayCredentials',
      'passcode',
    ])
      expect([k, out[k]]).toEqual([k, '[REDACTED]']);
    expect(out).toMatchObject({ pincode: '400001', PinCode: '400001', footprint: 'ok', spin: 'ok' });
  });

  test('A13/A2.12: secrets inside error messages, stacks and strings are scrubbed', () => {
    const raw = 'ab'.repeat(32);
    const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl';
    const err = new Error(
      `String or binary data would be truncated in table 'dbo.EmailOutbox', column 'PayloadJson'. Truncated value: '{"resetUrl":"https://a.test/reset?token=${raw}'.`,
    );
    err.stack = `Error: Bearer ${jwt}\n    at x (y.js:1:1)`;
    const out = redact({ err, note: `link https://a.test/reset?token=${raw}&x=1`, hdr: `Bearer ${jwt}` });
    const text = JSON.stringify(out);
    expect(text).not.toContain(raw);
    expect(text).not.toContain(jwt);
    expect(out.err.message).toMatch(/Truncated value: '\[REDACTED\]'/);
    expect(out.note).toBe('link https://a.test/reset?token=[REDACTED]&x=1');
    const { log, lines } = capture();
    log.error(`failed for Bearer ${jwt}`);
    expect(lines[0].message).not.toContain(jwt);
  });

  test('W4: a customer’s contact details never reach a log line, however the key is written', () => {
    const { log, lines } = capture();
    log.info('x', {
      customerName: 'Asha',
      customer_mobile: 'Asha',
      'Customer-Email': 'Asha',
      buyerPhone: 'Asha',
      mobile: 'Asha',
      phoneNumber: 'Asha',
      vpa: 'Asha',
      upi_id: 'Asha',
      hold: { CustomerName: 'Asha', CustomerMobile: 'Asha' },
      customer_details: { customer_id: 'c1', name: 'Asha', email: 'Asha' },
      payment: { id: 'pay_1', email: 'Asha', contact: 'Asha', upi: { payer: 'Asha' }, method: 'upi' },
      list: [{ payer_vpa: 'Asha' }],
      email: 'staff@example.test',
      cinema: { name: 'Main' },
    });
    expect(JSON.stringify(lines[0])).not.toContain('Asha');
    expect(lines[0]).toMatchObject({
      customer_details: { customer_id: 'c1' },
      payment: { id: 'pay_1', method: 'upi' },
      email: 'staff@example.test',
      cinema: { name: 'Main' },
    });
  });

  test('W4: AuditLog keeps the contact details of staff and cinemas, never a customer’s', () => {
    const kept = { Email: 'a@b.test', Mobile: '1', phone: '2', inCharge: { name: 'R', email: 'c@d.test' } };
    expect(redact(kept)).toEqual(kept);
    expect(redact({ CustomerMobile: '1', customer: { name: 'Asha', phone: '2' } })).toEqual({
      CustomerMobile: '[REDACTED]',
      customer: { name: '[REDACTED]', phone: '[REDACTED]' },
    });
  });

  test('F14: an error carries SQL Server’s number, not its statement or values', () => {
    const { log, lines } = capture();
    const err = Object.assign(new Error('Validation error'), {
      sql: 'INSERT INTO [User]',
      parent: Object.assign(new Error('(7, asha)'), { number: 2627, sql: 'INSERT INTO [User]' }),
    });
    log.error('request failed', { err });
    expect(lines[0].err.sqlNumber).toBe(2627);
    expect(JSON.stringify(lines[0])).not.toMatch(/INSERT|asha/);
    log.error('request failed', { err: new Error('x') });
    expect(lines[1].err).not.toHaveProperty('sqlNumber');
  });

  test('A13: hyphenated and mid-word key variants are redacted', () => {
    const out = redact({
      'x-api-key': '1',
      'private-key': '2',
      'encryption-key': '3',
      resetUrl: '4',
      inviteLink: '5',
      link: '6',
      bearer: '7',
      staffJwt: '8',
      issuer: 'cbp',
    });
    for (const k of [
      'x-api-key',
      'private-key',
      'encryption-key',
      'resetUrl',
      'inviteLink',
      'link',
      'bearer',
      'staffJwt',
    ])
      expect([k, out[k]]).toEqual([k, '[REDACTED]']);
    expect(out.issuer).toBe('cbp');
  });
});
