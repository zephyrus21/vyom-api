import { AppError } from '../shared/errors.ts';

export type ShopLimit = (<T>(shopId: string, fn: () => Promise<T>) => Promise<T>) & { shops(): number };

type Gate = { running: number; queue: Array<() => void> };

// Caps the calls running for one shop at max. The next call waits in line, first in first out. A call that waits
// longer than waitMs leaves the line and rejects with BUSY, so the shop answers busy instead of waiting for ever.
// ponytail: counts per process, not per database. Several API processes each allow max, so the total is their sum.
export function createShopLimit(max: number, waitMs: number): ShopLimit {
  const gates = new Map<string, Gate>();

  // Resolves once the call holds a slot. A slot passed on by release keeps the running count as it was.
  const acquire = (shopId: string): Promise<void> => {
    let gate = gates.get(shopId);
    if (!gate) {
      gate = { running: 0, queue: [] };
      gates.set(shopId, gate);
    }
    const current = gate;
    if (current.running < max) {
      current.running += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const grant = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        current.queue.splice(current.queue.indexOf(grant), 1);
        reject(new AppError('BUSY'));
      }, waitMs);
      current.queue.push(grant);
    });
  };

  const release = (shopId: string): void => {
    const gate = gates.get(shopId);
    if (!gate) return;
    const next = gate.queue.shift();
    if (next) return next();
    gate.running -= 1;
    if (gate.running === 0) gates.delete(shopId);
  };

  const limit = (<T>(shopId: string, fn: () => Promise<T>): Promise<T> =>
    acquire(shopId).then(async () => {
      try {
        return await fn();
      } finally {
        release(shopId);
      }
    })) as ShopLimit;
  limit.shops = () => gates.size;
  return limit;
}
