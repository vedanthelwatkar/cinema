'use strict';
const { createGatewaySecrets } = require('../src/gatewaySecrets');

const secrets = createGatewaySecrets({ CREDENTIALS_ENCRYPTION_KEY: 'ab'.repeat(32) });
const account = { TenantId: 1, PublicId: 'c0a8012e-0000-4000-8000-0000000000aa', MerchantId: 'APP' };

test('what the back office seals opens again, whatever the case of the id, and only for its own row', () => {
  const stored = { ...account, ...secrets.first(account, 'first') };
  expect(JSON.stringify(stored)).not.toContain('first');
  expect(secrets.credentials({ ...stored, PublicId: account.PublicId.toUpperCase() })).toEqual({
    appId: 'APP',
    secretKey: 'first',
  });
  for (const other of [{ TenantId: 2 }, { PublicId: 'c0a8012e-0000-4000-8000-0000000000ab' }])
    expect(() => secrets.credentials({ ...stored, ...other })).toThrow();
});

test('after a change both keys open, each only in its own column; after a second change the first is gone', () => {
  const one = { ...account, ...secrets.first(account, 'first') };
  const two = { ...one, ...secrets.changed(one, 'second') };
  expect(secrets.credentials(two)).toEqual({ appId: 'APP', secretKey: 'second', previousSecretKey: 'first' });
  expect(() =>
    secrets.credentials({ ...two, SecretEncrypted: two.SecretOldEncrypted, SecretOldEncrypted: null }),
  ).toThrow();
  const three = { ...two, ...secrets.changed(two, 'third') };
  expect(secrets.credentials(three)).toMatchObject({ secretKey: 'third', previousSecretKey: 'second' });
});
