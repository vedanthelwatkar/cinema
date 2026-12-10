'use strict';
const { namespace } = require('../src/cls');
const { withDeadlockRetry, isDeadlock } = require('../src/retry');

const deadlock = () => Object.assign(new Error('Transaction was deadlocked'), { parent: { number: 1205 } });
const noWait = { wait: async () => {}, random: () => 0.5 };

describe('A34: withDeadlockRetry', () => {
  test('recognises 1205 however it is wrapped', () => {
    expect(isDeadlock(deadlock())).toBe(true);
    expect(isDeadlock({ original: { number: 1205 } })).toBe(true);
    expect(isDeadlock({ number: 2627 })).toBe(false);
    expect(isDeadlock(new Error('x'))).toBe(false);
  });

  test('re-runs the whole unit after a deadlock and returns its result', async () => {
    let n = 0;
    const fn = jest.fn(async () => {
      n += 1;
      if (n < 3) throw deadlock();
      return 'ok';
    });
    await expect(withDeadlockRetry(fn, noWait)).resolves.toBe('ok');
    expect(fn).toHaveBeenCalledTimes(3);
  });

  test('gives up after maxAttempts and rethrows the deadlock', async () => {
    const fn = jest.fn(async () => {
      throw deadlock();
    });
    await expect(withDeadlockRetry(fn, { ...noWait, maxAttempts: 3 })).rejects.toThrow(/deadlocked/);
    expect(fn).toHaveBeenCalledTimes(3);
  });

  test('never retries other errors', async () => {
    const fn = jest.fn(async () => {
      throw Object.assign(new Error('dup'), { parent: { number: 2627 } });
    });
    await expect(withDeadlockRetry(fn, noWait)).rejects.toThrow('dup');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  test('waits with growing, jittered delays between attempts', async () => {
    const waits = [];
    const fn = jest.fn(async () => {
      throw deadlock();
    });
    await expect(
      withDeadlockRetry(fn, {
        maxAttempts: 4,
        baseDelayMs: 100,
        random: () => 0.5,
        wait: async (ms) => waits.push(ms),
      }),
    ).rejects.toThrow();
    expect(waits).toEqual([50, 100, 200]);
  });

  test('refuses to run inside a transaction', async () => {
    await namespace.run(async () => {
      const t = { finished: undefined };
      namespace.set('transaction', t);
      namespace.set('dbScope', { tenantId: 1, system: false, transaction: t });
      await expect(withDeadlockRetry(async () => 'x')).rejects.toThrow(/outermost transaction/);
    });
  });
});
