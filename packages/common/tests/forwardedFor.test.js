'use strict';
// D87: a proxy that writes "ip:port" must not make every connection look like another client.
const { withoutPort, forwardedForWithoutPorts } = require('../src/http/forwardedFor');

test.each([
  ['1.2.3.4:5678', '1.2.3.4'],
  [' 1.2.3.4 ', '1.2.3.4'],
  ['[2001:db8::1]:443', '2001:db8::1'],
  ['[2001:db8::1]', '2001:db8::1'],
  ['2001:db8::1', '2001:db8::1'],
  ['unknown', 'unknown'],
])('%s → %s', (raw, clean) => expect(withoutPort(raw)).toBe(clean));

test('every address of the header is cleaned; no header is left alone', () => {
  const run = (headers) => {
    const next = jest.fn();
    forwardedForWithoutPorts()({ headers }, {}, next);
    expect(next).toHaveBeenCalledWith();
    return headers;
  };
  expect(run({ 'x-forwarded-for': '9.9.9.9:1,1.2.3.4:5678' })).toEqual({
    'x-forwarded-for': '9.9.9.9, 1.2.3.4',
  });
  expect(run({})).toEqual({});
});
