import { describe, expect, it } from 'vitest';
import { periodBefore, spread } from './profit.ts';

describe('spread', () => {
  it('spreads evenly, paise left over to the first months, nothing before or after', () => {
    for (const month of ['2026-12', '2027-05', '2027-11']) expect(spread(6_000_000n, 12, '2026-12', month)).toBe(500_000n);
    expect(['2026-12', '2027-01', '2027-02'].map((m) => spread(10_000n, 3, '2026-12', m))).toEqual([3334n, 3333n, 3333n]);
    expect(spread(10_000n, 3, '2026-12', '2026-11')).toBe(0n);
    expect(spread(10_000n, 3, '2026-12', '2027-03')).toBe(0n);
  });
});

describe('periodBefore', () => {
  it('is the month with the same days of the month before', () => {
    expect(periodBefore({ from: '2026-03-01', to: '2026-03-31' }, 'month')).toEqual({ from: '2026-02-01', to: '2026-02-28' });
    expect(periodBefore({ from: '2028-03-01', to: '2028-03-31' }, 'month')).toEqual({ from: '2028-02-01', to: '2028-02-29' });
    expect(periodBefore({ from: '2027-01-01', to: '2027-01-12' }, 'month')).toEqual({ from: '2026-12-01', to: '2026-12-12' });
  });
  it('is otherwise as many days just before', () => {
    expect(periodBefore({ from: '2026-12-28', to: '2026-12-28' }, 'days')).toEqual({ from: '2026-12-27', to: '2026-12-27' });
    expect(periodBefore({ from: '2027-01-01', to: '2027-01-07' }, 'days')).toEqual({ from: '2026-12-25', to: '2026-12-31' });
  });
});
