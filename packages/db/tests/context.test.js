'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { withTransaction, withSystemContext } = require('../src/context');
const { namespace } = require('../src/cls');

describe('context guards (no database)', () => {
  test('withTransaction requires a positive integer tenant id', async () => {
    await expect(withTransaction({}, async () => 1)).rejects.toThrow(/ctx.tenantId/);
    await expect(withTransaction({ tenantId: '1' }, async () => 1)).rejects.toThrow(/ctx.tenantId/);
    await expect(withTransaction({ tenantId: 0 }, async () => 1)).rejects.toThrow(/ctx.tenantId/);
  });

  test('withSystemContext requires a reason', async () => {
    await expect(withSystemContext('', async () => 1)).rejects.toThrow(/reason/);
  });

  test('CLS adapter isolates concurrent async contexts', async () => {
    const seen = await Promise.all(
      [1, 2, 3].map((n) =>
        namespace.run(async () => {
          namespace.set('v', n);
          await new Promise((r) => setTimeout(r, 5 * (4 - n)));
          return namespace.get('v');
        }),
      ),
    );
    expect(seen).toEqual([1, 2, 3]);
    expect(namespace.get('v')).toBeUndefined();
  });
});

describe('D16: session context is set in exactly one file', () => {
  const NEEDLE = ['sp_set', 'session_context'].join('_');
  const packagesDir = path.resolve(__dirname, '..', '..');

  function walk(dir, out = []) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === 'tests') continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, out);
      else if (/\.(js|sql)$/.test(e.name)) out.push(p);
    }
    return out;
  }

  test('only packages/db/src/context.js calls it', () => {
    const hits = walk(packagesDir).filter((f) => fs.readFileSync(f, 'utf8').toLowerCase().includes(NEEDLE));
    expect(hits.map((f) => path.relative(packagesDir, f))).toEqual([path.join('db', 'src', 'context.js')]);
  });

  test('no service calls it either', () => {
    const services = path.resolve(packagesDir, '..', 'services');
    const hits = walk(services).filter((f) => fs.readFileSync(f, 'utf8').toLowerCase().includes(NEEDLE));
    expect(hits).toEqual([]);
  });
});
