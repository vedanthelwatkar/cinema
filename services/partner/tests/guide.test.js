'use strict';
// The published signing guide: the example file, the shell example and the test vector agree.
const { signRequest } = require('../examples/signRequest');
const { partnerGuide, TEST_VECTOR, CURL } = require('../src/docs/guide');

test('the Node example produces the published signature (value computed independently)', () => {
  const { signature, ...request } = TEST_VECTOR;
  expect(signRequest(request)).toEqual({
    'X-Api-Key': TEST_VECTOR.keyId,
    'X-Timestamp': TEST_VECTOR.timestamp,
    'X-Signature': signature,
  });
  expect(signRequest({ ...request, body: `${request.body} ` })['X-Signature']).not.toBe(signature);
});

test('without a timestamp it uses the current time in whole seconds, UTC', () => {
  const headers = signRequest({ keyId: 'k', secret: 's', method: 'get', path: '/x' });
  expect(headers['X-Timestamp']).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
});

test('the guide shows the real example file, escaped, and says the endpoints are not live', () => {
  const html = partnerGuide();
  expect(html).toContain('function signRequest(');
  expect(html).toContain(TEST_VECTOR.signature);
  expect(html).toContain('not live yet');
  expect(html).not.toContain('<uuid>');
  for (const part of [TEST_VECTOR.keyId, TEST_VECTOR.secret, TEST_VECTOR.path, TEST_VECTOR.body])
    expect(CURL).toContain(part);
});
