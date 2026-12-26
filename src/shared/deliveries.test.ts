import { describe, expect, it } from 'vitest';
import { costOf, type Part } from './deliveries.ts';

// Base quantities in thousandths, money in paise.
const part = (qty: number, size: number, value: bigint | null, final = value !== null): Part & { final: boolean } => ({
  qty: BigInt(qty) * 1000n,
  size: BigInt(size) * 1000n,
  value,
  final,
});
const at100 = { figure: 10_000n, per: 1000n }; // ₹100 a bag, saved on the line

describe('costOf', () => {
  it('follows the table of the spec', () => {
    // 10 at ₹100 and 10 unknown on hand, 12 sold.
    expect(costOf([part(10, 10, 100_000n), part(2, 10, null)], at100)).toEqual({ cost: 120_000n, final: false });
    expect(costOf([part(10, 10, 100_000n), part(2, 10, 120_000n)], at100)).toEqual({ cost: 124_000n, final: true });
    expect(costOf([part(9, 10, 100_000n), part(2, 10, 120_000n)], at100)).toEqual({ cost: 114_000n, final: true });
    // Sold without stock: nothing but the line's figure.
    expect(costOf([part(4, 0, null)], at100)).toEqual({ cost: 40_000n, final: false });
    expect(costOf([part(4, 10, 120_000n)], at100)).toEqual({ cost: 48_000n, final: true });
  });

  it('rounds once, in pieces of a pack and with decimals', () => {
    // 10 packs of 12 at ₹100 a pack, 5 pieces.
    expect(costOf([part(5, 120, 100_000n)], { figure: null, per: 1000n })).toEqual({ cost: 4167n, final: true });
    // 0.333 kg of 1 kg at ₹100.
    expect(costOf([{ qty: 333n, size: 1000n, value: 10_000n, final: true }], { figure: null, per: 1000n })).toEqual({ cost: 3330n, final: true });
    // Three thirds of a paisa make one paisa, not three times nothing.
    const third = { qty: 1000n, size: 3000n, value: 1n, final: true };
    expect(costOf([third, third, third], { figure: null, per: 1000n }).cost).toBe(1n);
  });

  it('is unknown where a price is unknown and the line saved none', () => {
    expect(costOf([part(1, 1, 500n), part(1, 1, null)], { figure: null, per: 1000n })).toEqual({ cost: null, final: false });
  });

  it('counts a closed part at the figure and calls it final', () => {
    expect(costOf([part(2, 0, null, true)], at100)).toEqual({ cost: 20_000n, final: true });
  });
});
