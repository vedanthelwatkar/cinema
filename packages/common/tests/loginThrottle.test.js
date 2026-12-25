'use strict';
const { createLoginThrottle, FREE_FAILURES, MAX_IN_FLIGHT } = require('../src/auth/loginThrottle');

describe('login throttle per (account, IP) (A2.2, A9)', () => {
  let t;
  let clock;
  beforeEach(() => {
    clock = 1_000_000;
    t = createLoginThrottle({ now: () => clock, maxKeys: 3 });
  });

  test('free failures, then a doubling delay; other IPs and accounts are unaffected', () => {
    const k = t.keyOf('Admin@A.test', '1.1.1.1');
    expect(k).toBe(t.keyOf('admin@a.test', '1.1.1.1'));
    for (let i = 0; i < FREE_FAILURES; i += 1) {
      expect(t.check(k).allowed).toBe(true);
      t.fail(k);
    }
    expect(t.check(k)).toEqual({ allowed: false, retryAfterMs: 1000 });
    expect(t.check(t.keyOf('admin@a.test', '2.2.2.2')).allowed).toBe(true);
    clock += 1000;
    expect(t.check(k).allowed).toBe(true);
    t.fail(k);
    expect(t.check(k).retryAfterMs).toBe(2000);
    t.succeed(k);
    expect(t.check(k).allowed).toBe(true);
  });

  test('N4: refund on a refused attempt gives nothing back; twice on a counted one gives back once', () => {
    const k = t.keyOf('x@y.z', 'a');
    for (let i = 0; i < FREE_FAILURES; i += 1) t.fail(k);
    const refused = t.begin(k);
    expect(refused.allowed).toBe(false);
    refused.refund();
    refused.release();
    expect(t.check(k)).toEqual({ allowed: false, retryAfterMs: 1000 });

    clock += 1000;
    const counted = t.begin(k);
    counted.refund();
    counted.refund();
    counted.release();
    expect(t.check(k).allowed).toBe(true); // as before this attempt: its 1 s wait is over
    t.fail(k);
    expect(t.check(k).retryAfterMs).toBe(2000); // the earlier failures are all still there
  });

  test('clearAccount ends the wait of one account from every address, not of others', () => {
    const [one, two, other] = [t.keyOf('x@y.z', 'a'), t.keyOf('x@y.z', 'b'), t.keyOf('o@y.z', 'a')];
    for (const k of [one, two, other]) for (let i = 0; i < FREE_FAILURES; i += 1) t.fail(k);
    t.clearAccount('X@Y.z');
    expect([one, two, other].map((k) => t.check(k).allowed)).toEqual([true, true, false]);
  });

  test('memory is bounded', () => {
    for (const ip of ['a', 'b', 'c', 'd', 'e']) t.fail(t.keyOf('x@y.z', ip));
    expect(t.size()).toBe(3);
  });

  test('a quiet window forgets the failures', () => {
    const k = t.keyOf('x@y.z', 'a');
    for (let i = 0; i < FREE_FAILURES + 2; i += 1) t.fail(k);
    clock += 31 * 60 * 1000;
    expect(t.check(k).allowed).toBe(true);
    t.fail(k);
    expect(t.check(k).allowed).toBe(true); // counting from 1 again
  });

  test('IPv6 addresses in one /56 share a key; another /56 and IPv4 do not (adversarial review)', () => {
    const k = (ip) => t.keyOf('x@y.z', ip);
    expect(k('2001:db8:aa:bb01::1')).toBe(k('2001:db8:aa:bbff:1234::9'));
    expect(k('2001:db8:aa:cc00::1')).not.toBe(k('2001:db8:aa:bb01::1'));
    expect(k('1.1.1.1')).not.toBe(k('1.1.1.2'));
  });

  test('F4: begin counts at once, so attempts started together see each other', () => {
    const k = t.keyOf('x@y.z', 'a');
    const started = Array.from({ length: 10 }, () => t.begin(k));
    // Synchronous: never more than the free attempts, and never more than MAX_IN_FLIGHT at once.
    expect(started.filter((g) => g.allowed)).toHaveLength(Math.min(FREE_FAILURES, MAX_IN_FLIGHT));
    expect(t.inFlight(k)).toBe(MAX_IN_FLIGHT);
    for (const g of started) g.release();
    expect(t.inFlight(k)).toBe(0);
  });

  test('F4: success clears the count; a refused begin counts nothing; release is idempotent', () => {
    const k = t.keyOf('x@y.z', 'b');
    for (let i = 0; i < FREE_FAILURES; i += 1) t.begin(k).release();
    const refused = t.begin(k);
    expect(refused).toMatchObject({ allowed: false, retryAfterMs: 1000 });
    refused.release();
    expect(t.check(k).retryAfterMs).toBe(1000); // the refused one did not lengthen the wait
    clock += 1000;
    const g = t.begin(k);
    expect(g.allowed).toBe(true);
    t.succeed(k);
    g.release();
    g.release();
    expect(t.inFlight(k)).toBe(0);
    expect(t.check(k).allowed).toBe(true);
  });

  test('N4: refund takes back exactly this attempt, once, and restores the earlier wait', () => {
    const k = t.keyOf('x@y.z', 'c');
    for (let i = 0; i < FREE_FAILURES; i += 1) t.begin(k).release();
    clock += 1000;
    const g = t.begin(k);
    clock += 1;
    g.refund();
    g.refund();
    g.release();
    expect(t.check(k).allowed).toBe(true); // as before the attempt: its own 1 s wait is over
    t.begin(k).release();
    expect(t.check(k).retryAfterMs).toBe(2000);
    const only = t.begin(t.keyOf('x@y.z', 'd'));
    only.refund();
    expect(t.check(t.keyOf('x@y.z', 'd')).allowed).toBe(true);
  });

  test('N4: a refund after a success does not touch the new count', () => {
    const k = t.keyOf('x@y.z', 'e');
    const slow = t.begin(k);
    t.succeed(k);
    for (let i = 0; i < FREE_FAILURES; i += 1) t.fail(k);
    slow.refund();
    expect(t.check(k).allowed).toBe(false);
  });
});
