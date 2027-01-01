/**
 * Unit tests for lib/lp-math.ts — Uniswap V3 style tick/price conversion,
 * bigint token-amount <-> liquidity math, range classification, token
 * composition and position valuation.
 *
 * Simple integer sqrt-price fixtures (e.g. 2n/3n/4n) are used where the
 * formula is scale-free so the expected values can be verified by hand.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  TICK_SPACING,
  sqrtPriceToTick,
  tickToSqrtPrice,
  tickToPrice,
  priceToTick,
  roundTickToFeeTier,
  getTokenAmountsFromLiquidity,
  getLiquidityFromTokenAmounts,
  getRangeState,
  getTokenCompositionAtPrice,
  getPositionValueAtPrice,
  getPositionValueFromLiquidity,
} from '../lib/lp-math';

const Q96 = 1n << 96n;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('TICK_SPACING', () => {
  it('maps each fee tier to the canonical Uniswap spacing', () => {
    expect(TICK_SPACING).toEqual({ 100: 1, 500: 10, 3000: 60, 10000: 200 });
  });
});

describe('sqrtPriceToTick', () => {
  it('throws for zero and negative sqrt prices', () => {
    expect(() => sqrtPriceToTick(0n)).toThrow('sqrtPrice must be positive');
    expect(() => sqrtPriceToTick(-1n)).toThrow('sqrtPrice must be positive');
  });

  it('returns tick 0 when sqrtPriceX96 equals 2^96 (price 1)', () => {
    expect(sqrtPriceToTick(Q96)).toBe(0);
  });

  it('returns a large negative tick for a sub-1 sqrt price', () => {
    const t = sqrtPriceToTick(1n);
    expect(Number.isFinite(t)).toBe(true);
    expect(t).toBeLessThan(0);
  });

  it('inverts tickToSqrtPrice within one tick (floating-point log error)', () => {
    for (const tick of [-1000, -100, 0, 100, 1000, 60_000]) {
      const roundTrip = sqrtPriceToTick(tickToSqrtPrice(tick));
      expect(Math.abs(roundTrip - tick)).toBeLessThanOrEqual(1);
    }
  });
});

describe('tickToSqrtPrice / tickToPrice / priceToTick', () => {
  it('tickToSqrtPrice(0) is exactly 2^96', () => {
    expect(tickToSqrtPrice(0)).toBe(Q96);
  });

  it('tickToSqrtPrice is strictly increasing in tick', () => {
    const ticks = [-10_000, -1000, 0, 1000, 10_000];
    for (let i = 1; i < ticks.length; i++) {
      expect(tickToSqrtPrice(ticks[i])).toBeGreaterThan(tickToSqrtPrice(ticks[i - 1]));
    }
  });

  it('tickToPrice follows 1.0001^tick and is reciprocal for negated ticks', () => {
    expect(tickToPrice(0)).toBe(1);
    expect(tickToPrice(1)).toBeCloseTo(1.0001, 12);
    expect(tickToPrice(100)).toBeCloseTo(Math.pow(1.0001, 100), 12);
    expect(tickToPrice(-100)).toBeCloseTo(1 / tickToPrice(100), 12);
  });

  it('priceToTick inverts tickToPrice within one tick and is monotonic', () => {
    expect(priceToTick(1)).toBe(0);
    expect(priceToTick(1.0001)).toBe(1);
    for (const tick of [-1000, -100, 100, 1000, 60_000]) {
      expect(Math.abs(priceToTick(tickToPrice(tick)) - tick)).toBeLessThanOrEqual(1);
    }
    expect(priceToTick(0.5)).toBeLessThan(priceToTick(1));
    expect(priceToTick(1)).toBeLessThan(priceToTick(2));
  });
});

describe('roundTickToFeeTier', () => {
  it('rounds to the nearest multiple of the fee tier spacing', () => {
    expect(roundTickToFeeTier(123, 3000)).toBe(120);
    expect(roundTickToFeeTier(150, 500)).toBe(150);
    expect(roundTickToFeeTier(30, 3000)).toBe(60); // Math.round(0.5)
    expect(roundTickToFeeTier(-130, 3000)).toBe(-120);
    expect(roundTickToFeeTier(0, 10000)).toBe(0);
  });

  it('falls back to spacing 60 for unknown fee tiers', () => {
    expect(roundTickToFeeTier(130, 9999)).toBe(120);
    expect(roundTickToFeeTier(130, 9999)).toBe(roundTickToFeeTier(130, 3000));
  });
});

describe('getTokenAmountsFromLiquidity', () => {
  it('throws when the lower bound is above the upper bound', () => {
    expect(() => getTokenAmountsFromLiquidity(3n, 4n, 2n, 12_000n, false)).toThrow(
      'sqrtPriceLower must be <= sqrtPriceUpper'
    );
  });

  it('returns both token amounts in range per the documented formulas', () => {
    // price=3 in [2,4], L=12000:
    // amount0 = L*(4-3)/(3*4) = 1000; amount1 = L*(3-2) = 12000
    expect(getTokenAmountsFromLiquidity(3n, 2n, 4n, 12_000n, false)).toEqual({
      amount0: 1000n,
      amount1: 12_000n,
    });
  });

  it('rounds only the fractional token0 leg up when roundUp is true', () => {
    // L=12001 → amount0 = 12001/12 = 1000.083.., amount1 = 12001 exact
    expect(getTokenAmountsFromLiquidity(3n, 2n, 4n, 12_001n, false)).toEqual({
      amount0: 1000n,
      amount1: 12_001n,
    });
    expect(getTokenAmountsFromLiquidity(3n, 2n, 4n, 12_001n, true)).toEqual({
      amount0: 1001n,
      amount1: 12_001n,
    });
  });

  it('returns zero amounts in range when liquidity is zero', () => {
    expect(getTokenAmountsFromLiquidity(3n, 2n, 4n, 0n, false)).toEqual({
      amount0: 0n,
      amount1: 0n,
    });
  });

  it('holds only token0 when price is strictly below the range', () => {
    const { amount0, amount1 } = getTokenAmountsFromLiquidity(1n, 2n, 4n, 12_000n, false);
    expect(amount1).toBe(0n);
    expect(amount0).toBeGreaterThan(0n);
  });

  it('holds only token1 when price is strictly above the range', () => {
    const { amount0, amount1 } = getTokenAmountsFromLiquidity(5n, 2n, 4n, 12_000n, false);
    expect(amount0).toBe(0n);
    expect(amount1).toBeGreaterThan(0n);
  });

  it('rejects a zero sqrt price in the below-range branch (mulDiv denominator guard)', () => {
    // denom = sqrtPrice * sqrtPriceLower = 0 → guarded division by zero
    expect(() => getTokenAmountsFromLiquidity(0n, 2n, 4n, 100n, false)).toThrow(
      'Division by zero'
    );
  });
});

describe('getLiquidityFromTokenAmounts', () => {
  it('throws when the lower bound is above the upper bound', () => {
    expect(() => getLiquidityFromTokenAmounts(3n, 4n, 2n, 10n, 10n)).toThrow(
      'sqrtPriceLower must be <= sqrtPriceUpper'
    );
  });

  it('takes the min of the token0- and token1-derived liquidity in range', () => {
    // price=3 in [2,4]: liq0 = 12 * amount0; liq1 = amount1
    expect(getLiquidityFromTokenAmounts(3n, 2n, 4n, 10n, 100n)).toBe(100n); // token1 limits
    expect(getLiquidityFromTokenAmounts(3n, 2n, 4n, 10n, 200n)).toBe(120n); // token0 limits
    expect(getLiquidityFromTokenAmounts(3n, 2n, 4n, 10n, 120n)).toBe(120n); // equal inputs
  });

  it('inverts the in-range amounts produced by getTokenAmountsFromLiquidity', () => {
    const { amount0, amount1 } = getTokenAmountsFromLiquidity(3n, 2n, 4n, 12_000n, false);
    expect(getLiquidityFromTokenAmounts(3n, 2n, 4n, amount0, amount1)).toBe(12_000n);
  });

  it('depends only on amount0 below the range', () => {
    const a = getLiquidityFromTokenAmounts(1n, 2n, 4n, 50n, 0n);
    const b = getLiquidityFromTokenAmounts(1n, 2n, 4n, 50n, 999_999n);
    expect(a).toBeGreaterThan(0n);
    expect(a).toBe(b);
  });

  it('depends only on amount1 above the range', () => {
    const a = getLiquidityFromTokenAmounts(5n, 2n, 4n, 0n, 100n);
    const b = getLiquidityFromTokenAmounts(5n, 2n, 4n, 999_999n, 100n);
    expect(a).toBeGreaterThan(0n);
    expect(a).toBe(b);
  });
});

describe('getRangeState', () => {
  it('classifies ticks below, inside (inclusive bounds) and above the range', () => {
    expect(getRangeState(99, 100, 200)).toBe('below-range');
    expect(getRangeState(100, 100, 200)).toBe('in-range');
    expect(getRangeState(150, 100, 200)).toBe('in-range');
    expect(getRangeState(200, 100, 200)).toBe('in-range');
    expect(getRangeState(201, 100, 200)).toBe('above-range');
  });
});

describe('getTokenCompositionAtPrice', () => {
  it('returns zeros when the position has no liquidity', () => {
    expect(getTokenCompositionAtPrice(3n, 2n, 4n, 0n, 12, 0, 0)).toEqual({
      percentToken0: 0,
      percentToken1: 0,
    });
  });

  it('splits value 50/50 when token0 is priced so both legs are equal', () => {
    // in range at 3: amount0 = 1000 (0 dec), amount1 = 12000 (0 dec); price0 = 12
    // → value0 = 12000 = value1 → 50% each
    const c = getTokenCompositionAtPrice(3n, 2n, 4n, 12_000n, 12, 0, 0);
    expect(c.percentToken0).toBeCloseTo(50, 10);
    expect(c.percentToken1).toBeCloseTo(50, 10);
  });

  it('is 100% token1 above the range and 100% token0 below it', () => {
    const above = getTokenCompositionAtPrice(5n, 2n, 4n, 12_000n, 12, 0, 0);
    expect(above.percentToken0).toBe(0);
    expect(above.percentToken1).toBe(100);

    const below = getTokenCompositionAtPrice(1n, 2n, 4n, 12_000n, 12, 0, 0);
    expect(below.percentToken0).toBe(100);
    expect(below.percentToken1).toBe(0);
  });

  it('weights token0 by price0 and decimal scaling', () => {
    // amount0 = 1000 raw (0 dec) valued at 1 → 1000
    // amount1 = 12000 raw (6 dec) → 0.012
    const c = getTokenCompositionAtPrice(3n, 2n, 4n, 12_000n, 1, 0, 6);
    const value0 = 1000;
    const value1 = 12_000 / 10 ** 6;
    const total = value0 + value1;
    expect(c.percentToken0).toBeCloseTo((value0 / total) * 100, 10);
    expect(c.percentToken1).toBeCloseTo((value1 / total) * 100, 10);
    expect(c.percentToken0 + c.percentToken1).toBeCloseTo(100, 10);
  });
});

describe('getPositionValueAtPrice', () => {
  it('values token0 at price0 and token1 one-for-one after decimal scaling', () => {
    // 1 token0 (18 dec) at 2000 + 2000 token1 (6 dec) = 4000 token1
    expect(getPositionValueAtPrice(0n, 10n ** 18n, 2000n * 10n ** 6n, 2000, 18, 6)).toBe(4000);
  });

  it('ignores the sqrt price argument (value depends only on amounts)', () => {
    expect(getPositionValueAtPrice(123n, 10n ** 18n, 0n, 2000, 18, 6)).toBe(
      getPositionValueAtPrice(0n, 10n ** 18n, 0n, 2000, 18, 6)
    );
  });

  it('is zero for empty amounts', () => {
    expect(getPositionValueAtPrice(0n, 0n, 0n, 2000, 18, 6)).toBe(0);
  });
});

describe('getPositionValueFromLiquidity', () => {
  it('matches the value of the amounts sourced from the same liquidity', () => {
    const { amount0, amount1 } = getTokenAmountsFromLiquidity(3n, 2n, 4n, 12_000n, false);
    const expected = getPositionValueAtPrice(3n, amount0, amount1, 12, 0, 0);
    const actual = getPositionValueFromLiquidity(3n, 2n, 4n, 12_000n, 12, 0, 0);
    expect(actual).toBe(expected);
    // 1000 token0 * 12 + 12000 token1
    expect(actual).toBe(24_000);
  });

  it('is worth only token1 above the range', () => {
    // amount0 = 0; amount1 = L*(price - upper) = 12000*(5-4) = 12000
    expect(getPositionValueFromLiquidity(5n, 2n, 4n, 12_000n, 12, 0, 0)).toBe(12_000);
  });

  it('is zero without liquidity', () => {
    expect(getPositionValueFromLiquidity(3n, 2n, 4n, 0n, 12, 0, 0)).toBe(0);
  });
});
