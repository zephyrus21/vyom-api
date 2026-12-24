import { describe, expect, it } from 'vitest';
import { AppError } from '../shared/errors.ts';
import { createShopLimit } from './shop-limit.ts';

const deferred = <T = void>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
};

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('createShopLimit', () => {
  it('runs at most max calls for one shop and starts the next when one ends', async () => {
    const limit = createShopLimit(2, 1000);
    const first = deferred();
    const second = deferred();
    const third = deferred();
    let started = 0;
    const run = (gate: { promise: Promise<void> }) =>
      limit('A', async () => {
        started += 1;
        await gate.promise;
      });
    const a = run(first);
    const b = run(second);
    const c = run(third);
    await tick();
    expect(started).toBe(2);
    first.resolve();
    await a;
    await tick();
    expect(started).toBe(3);
    second.resolve();
    third.resolve();
    await Promise.all([b, c]);
  });

  it('starts two waiters in the order they arrived', async () => {
    const limit = createShopLimit(1, 1000);
    const hold = deferred();
    const holding = limit('A', () => hold.promise);
    const order: string[] = [];
    const first = limit('A', async () => {
      order.push('first');
    });
    const second = limit('A', async () => {
      order.push('second');
    });
    hold.resolve();
    await Promise.all([holding, first, second]);
    expect(order).toEqual(['first', 'second']);
  });

  it('does not make another shop wait', async () => {
    const limit = createShopLimit(1, 1000);
    const hold = deferred();
    const holding = limit('A', () => hold.promise);
    let ran = false;
    const other = limit('B', async () => {
      ran = true;
    });
    await tick();
    expect(ran).toBe(true);
    hold.resolve();
    await Promise.all([holding, other]);
  });

  it('rejects with BUSY after waitMs, and the function never runs', async () => {
    const limit = createShopLimit(1, 20);
    const hold = deferred();
    const holding = limit('A', () => hold.promise);
    let ran = false;
    const error = await limit('A', async () => {
      ran = true;
    }).then(
      () => undefined,
      (e: unknown) => e,
    );
    hold.resolve();
    await holding;
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe('BUSY');
    expect(ran).toBe(false);
  });

  it('frees the slot when fn throws', async () => {
    const limit = createShopLimit(1, 1000);
    await expect(limit('A', async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    await expect(limit('A', async () => 'next')).resolves.toBe('next');
  });

  it('a call that timed out while waiting does not take a slot later', async () => {
    const limit = createShopLimit(1, 20);
    const hold = deferred();
    const holding = limit('A', () => hold.promise);
    let timedOutRan = false;
    const timedOut = limit('A', async () => {
      timedOutRan = true;
    }).catch((e: unknown) => e);
    expect(await timedOut).toBeInstanceOf(AppError);
    hold.resolve();
    await holding;
    // Had the timed-out call kept its place, it would now take the slot and this call would wait.
    const next = await limit('A', async () => 'free');
    expect(next).toBe('free');
    expect(timedOutRan).toBe(false);
  });

  it('forgets a shop with nothing running or waiting', async () => {
    const limit = createShopLimit(1, 20);
    const hold = deferred();
    const holding = limit('A', () => hold.promise);
    const waiting = limit('A', async () => undefined).catch(() => undefined);
    await waiting;
    expect(limit.shops()).toBe(1);
    hold.resolve();
    await holding;
    expect(limit.shops()).toBe(0);
  });
});
