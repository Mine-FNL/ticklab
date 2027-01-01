/**
 * Unit tests for lib/univ3/math.ts — Q96/Q128/Q192 constants, sqrt-price
 * <-> price conversions, tick math, liquidity <-> token amount formulas,
 * tick helpers, range checks, USD valuation and swap price impact.
 *
 * Many fixtures use exact multiples of Q96 (e.g. Q96, 2*Q96, 3*Q96) so the
 * bigint formulas reduce to hand-checkable integers.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  Q96,
  Q128,
  Q192,
  sqrtPriceX96ToPrice,
  priceToSqrtPriceX96,
  priceToTick,
  tickToPrice,
  tickToSqrtPriceX96,
  getTickAtSqrtRatio,
  getTickSpacingForFeeTier,
  getNearestUsableTick,
  isValidTickLower,
  getLiquidityForAmount0,
  getLiquidityForAmount1,
  getLiquidityForAmounts,
  getAmount0ForLiquidity,
  getAmount1ForLiquidity,
  getAmountsForLiquidity,
  isInRange,
  getRangeStatus,
  tickToPriceAdjusted,
  priceToTickAdjusted,
  calculateLiquidityValueUSD,
  calculatePriceImpact,
} from '../lib/univ3/math';

const MIN_TICK = -887272;
const MAX_TICK = 887272;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Q constants', () => {
  it('exports the exact powers of two used by the fixed-point math', () => {
    expect(Q96).toBe(1n << 96n);
    expect(Q128).toBe(1n << 128n);
    expect(Q192).toBe(1n << 192n);
    expect(Q96 * Q96).toBe(Q192);
  });
});

describe('sqrtPriceX96ToPrice / priceToSqrtPriceX96', () => {
  it('returns 1 for Q96 when decimals match', () => {
    expect(sqrtPriceX96ToPrice(Q96, 18, 18)).toBe(1);
  });

  it('applies the 10^(token1Decimals - token0Decimals) scaling', () => {
    // (2 * Q96 / Q96)^2 * 10^(6 - 18) = 4e-12
    expect(sqrtPriceX96ToPrice(2n * Q96, 18, 6)).toBeCloseTo(4e-12, 24);
    expect(sqrtPriceX96ToPrice(2n * Q96, 6, 18)).toBeCloseTo(4e12, 6);
  });

  it('squares the sqrt ratio (monotonic in sqrtPriceX96)', () => {
    expect(sqrtPriceX96ToPrice(2n * Q96, 0, 0)).toBe(4);
    expect(sqrtPriceX96ToPrice(3n * Q96, 0, 0)).toBe(9);
    expect(sqrtPriceX96ToPrice(3n * Q96, 0, 0)).toBeGreaterThan(
      sqrtPriceX96ToPrice(2n * Q96, 0, 0)
    );
  });

  it('priceToSqrtPriceX96 is exact for perfect-square adjusted prices', () => {
    // 2500 * 10^12 = 2.5e15, sqrt = 5e7 → 50_000_000 * Q96
    expect(priceToSqrtPriceX96(2500, 18, 6)).toBe(Q96 * 50_000_000n);
    expect(priceToSqrtPriceX96(4, 0, 0)).toBe(2n * Q96);
  });

  it('round-trips price → sqrtPriceX96 → price within double precision', () => {
    expect(sqrtPriceX96ToPrice(priceToSqrtPriceX96(2500, 18, 6), 18, 6)).toBeCloseTo(2500, 8);
    expect(sqrtPriceX96ToPrice(priceToSqrtPriceX96(2, 0, 0), 0, 0)).toBeCloseTo(2, 10);
  });
});

describe('priceToTick / tickToPrice', () => {
  it('maps price 1 to tick 0 and 1.0001 to tick 1', () => {
    expect(priceToTick(1)).toBe(0);
    expect(priceToTick(1.0001)).toBe(1);
  });

  it('tickToPrice follows 1.0001^tick', () => {
    expect(tickToPrice(0)).toBe(1);
    expect(tickToPrice(1)).toBeCloseTo(1.0001, 12);
    expect(tickToPrice(100)).toBeCloseTo(Math.pow(1.0001, 100), 12);
  });

  it('priceToTick inverts tickToPrice within one tick of float error', () => {
    for (const tick of [-1000, -100, 100, 1000, 60_000]) {
      expect(Math.abs(priceToTick(tickToPrice(tick)) - tick)).toBeLessThanOrEqual(1);
    }
  });

  it('priceToTick is monotonic in price', () => {
    expect(priceToTick(0.5)).toBeLessThan(priceToTick(1));
    expect(priceToTick(1)).toBeLessThan(priceToTick(2));
  });
});

describe('tickToSqrtPriceX96', () => {
  it('throws RangeError for non-finite ticks', () => {
    expect(() => tickToSqrtPriceX96(NaN)).toThrow(RangeError);
    expect(() => tickToSqrtPriceX96(Infinity)).toThrow(RangeError);
    expect(() => tickToSqrtPriceX96(-Infinity)).toThrow(/must be finite/);
  });

  it('clamps out-of-range ticks to MIN_TICK / MAX_TICK', () => {
    expect(tickToSqrtPriceX96(MAX_TICK + 1000)).toBe(tickToSqrtPriceX96(MAX_TICK));
    expect(tickToSqrtPriceX96(MIN_TICK - 1000)).toBe(tickToSqrtPriceX96(MIN_TICK));
  });

  it('maps tick 0 to exactly Q96', () => {
    expect(tickToSqrtPriceX96(0)).toBe(Q96);
  });

  it('matches Q96 * 1.0001^(tick/2) within relative error 1e-12', () => {
    for (const tick of [-1000, 0, 500, 50_000]) {
      const actual = Number(tickToSqrtPriceX96(tick)) / Number(Q96);
      const expected = Math.pow(1.0001, tick / 2);
      expect(Math.abs(actual - expected) / expected).toBeLessThan(1e-12);
    }
  });

  it('is strictly increasing across the tick range', () => {
    const ticks = [MIN_TICK, -1000, 0, 1000, MAX_TICK];
    for (let i = 1; i < ticks.length; i++) {
      expect(tickToSqrtPriceX96(ticks[i])).toBeGreaterThan(tickToSqrtPriceX96(ticks[i - 1]));
    }
  });
});

describe('getTickAtSqrtRatio', () => {
  it('inverts tickToSqrtPriceX96 at practical and boundary ticks', () => {
    for (const tick of [MIN_TICK, -1000, -100, 0, 100, 1000, 60_000, 887_000, MAX_TICK - 10]) {
      expect(getTickAtSqrtRatio(tickToSqrtPriceX96(tick))).toBe(tick);
    }
  });

  it('is monotonic in the sqrt ratio', () => {
    const ticks = [-1000, 0, 100, 1000].map((t) =>
      getTickAtSqrtRatio(tickToSqrtPriceX96(t))
    );
    for (let i = 1; i < ticks.length; i++) {
      expect(ticks[i]).toBeGreaterThan(ticks[i - 1]);
    }
  });
});

describe('tick helpers', () => {
  it('getTickSpacingForFeeTier returns the canonical spacing with a 60 fallback', () => {
    expect(getTickSpacingForFeeTier(100)).toBe(1);
    expect(getTickSpacingForFeeTier(500)).toBe(10);
    expect(getTickSpacingForFeeTier(3000)).toBe(60);
    expect(getTickSpacingForFeeTier(10000)).toBe(200);
    expect(getTickSpacingForFeeTier(12345)).toBe(60);
  });

  it('getNearestUsableTick rounds to the spacing and stays aligned in bounds', () => {
    expect(getNearestUsableTick(123, 60)).toBe(120);
    expect(getNearestUsableTick(150, 60)).toBe(180);
    expect(getNearestUsableTick(-123, 60)).toBe(-120);
    expect(getNearestUsableTick(0, 1)).toBe(0);
    expect(getNearestUsableTick(123, 60) % 60).toBe(0);
    expect(Math.abs(getNearestUsableTick(-123, 60) % 60)).toBe(0);
  });

  it('getNearestUsableTick clamps to [MIN_TICK, MAX_TICK]', () => {
    expect(getNearestUsableTick(900_000, 200)).toBe(MAX_TICK);
    expect(getNearestUsableTick(-900_000, 200)).toBe(MIN_TICK);
  });

  it('isValidTickLower requires alignment and range bounds', () => {
    expect(isValidTickLower(0, 1)).toBe(true);
    expect(isValidTickLower(120, 60)).toBe(true);
    expect(isValidTickLower(-120, 60)).toBe(true);
    expect(isValidTickLower(MIN_TICK, 1)).toBe(true);
    expect(isValidTickLower(MAX_TICK, 1)).toBe(true);

    expect(isValidTickLower(121, 60)).toBe(false);
    expect(isValidTickLower(-121, 60)).toBe(false);
    expect(isValidTickLower(150, 100)).toBe(false);
    expect(isValidTickLower(MIN_TICK - 1, 1)).toBe(false);
    expect(isValidTickLower(MAX_TICK + 1, 1)).toBe(false);
  });
});

describe('getLiquidityForAmount0 / getLiquidityForAmount1', () => {
  it('returns 0n for a zero amount', () => {
    expect(getLiquidityForAmount0(Q96, 2n * Q96, 0n)).toBe(0n);
    expect(getLiquidityForAmount1(Q96, 2n * Q96, 0n)).toBe(0n);
  });

  it('returns 0n when either bound is zero', () => {
    expect(getLiquidityForAmount0(0n, 2n * Q96, 1000n)).toBe(0n);
    expect(getLiquidityForAmount1(0n, 2n * Q96, 1000n)).toBe(0n);
  });

  it('computes getLiquidityForAmount0 per formula (order agnostic)', () => {
    // a=Q96, b=2Q96 → intermediate = 2Q96, b-a = Q96 → L = amount0 * 2
    expect(getLiquidityForAmount0(Q96, 2n * Q96, 1_000_000n)).toBe(2_000_000n);
    expect(getLiquidityForAmount0(2n * Q96, Q96, 1_000_000n)).toBe(2_000_000n);
  });

  it('computes getLiquidityForAmount1 per formula (order agnostic)', () => {
    // L = amount1 * Q96 / (b - a) = amount1 * Q96 / Q96 = amount1
    expect(getLiquidityForAmount1(Q96, 2n * Q96, 5n)).toBe(5n);
    expect(getLiquidityForAmount1(2n * Q96, Q96, 5n)).toBe(5n);
  });

  it('is linear in the supplied amount', () => {
    expect(getLiquidityForAmount0(Q96, 2n * Q96, 2_000_000n)).toBe(
      2n * getLiquidityForAmount0(Q96, 2n * Q96, 1_000_000n)
    );
    expect(getLiquidityForAmount1(Q96, 2n * Q96, 10n)).toBe(
      2n * getLiquidityForAmount1(Q96, 2n * Q96, 5n)
    );
  });
});

describe('getLiquidityForAmounts', () => {
  it('returns 0n when both amounts are zero', () => {
    expect(getLiquidityForAmounts(3n * Q96, 2n * Q96, 4n * Q96, 0n, 0n)).toBe(0n);
  });

  it('uses amount0 only when price is at/below the lower bound', () => {
    // price == lower == Q96, band [2Q96, 4Q96], amount0=10 → L = 10 * 8Q96 / 2Q96 = 40
    expect(getLiquidityForAmounts(Q96, 2n * Q96, 4n * Q96, 10n, 999_999n)).toBe(40n);
    expect(getLiquidityForAmounts(Q96, 2n * Q96, 4n * Q96, 10n, 999_999n)).toBe(
      getLiquidityForAmount0(2n * Q96, 4n * Q96, 10n)
    );
  });

  it('uses amount1 only when price is at/above the upper bound', () => {
    // price == upper == 4Q96, band [2Q96, 4Q96], amount1=100 → L = 100 * Q96 / 2Q96 = 50
    expect(getLiquidityForAmounts(5n * Q96, 2n * Q96, 4n * Q96, 999_999n, 100n)).toBe(50n);
    expect(getLiquidityForAmounts(5n * Q96, 2n * Q96, 4n * Q96, 999_999n, 100n)).toBe(
      getLiquidityForAmount1(2n * Q96, 4n * Q96, 100n)
    );
  });

  it('takes the minimum of both legs in range', () => {
    // price=3Q96 in [2Q96,4Q96]: liq0 = 12 * amount0, liq1 = amount1
    expect(getLiquidityForAmounts(3n * Q96, 2n * Q96, 4n * Q96, 10n, 100n)).toBe(100n);
    expect(getLiquidityForAmounts(3n * Q96, 2n * Q96, 4n * Q96, 10n, 200n)).toBe(120n);
    expect(getLiquidityForAmounts(3n * Q96, 2n * Q96, 4n * Q96, 10n, 120n)).toBe(120n);
  });

  it('sorts reversed bounds', () => {
    expect(getLiquidityForAmounts(3n * Q96, 4n * Q96, 2n * Q96, 10n, 100n)).toBe(100n);
    expect(getLiquidityForAmounts(3n * Q96, 4n * Q96, 2n * Q96, 10n, 200n)).toBe(120n);
  });

  it('round-trips with getAmountsForLiquidity in range', () => {
    const amounts = getAmountsForLiquidity(3n * Q96, 2n * Q96, 4n * Q96, 12_000n);
    expect(amounts).toEqual({ amount0: 1000n, amount1: 12_000n });
    expect(
      getLiquidityForAmounts(3n * Q96, 2n * Q96, 4n * Q96, amounts.amount0, amounts.amount1)
    ).toBe(12_000n);
  });
});

describe('getAmount0ForLiquidity / getAmount1ForLiquidity', () => {
  it('returns 0n for zero liquidity', () => {
    expect(getAmount0ForLiquidity(Q96, 2n * Q96, 0n)).toBe(0n);
    expect(getAmount1ForLiquidity(Q96, 2n * Q96, 0n)).toBe(0n);
  });

  it('computes amount0 per formula and sorts reversed bounds', () => {
    // L*(b - a)/(b*a) * Q96 with a=Q96, b=2Q96 → L/2
    expect(getAmount0ForLiquidity(Q96, 2n * Q96, 1000n)).toBe(500n);
    expect(getAmount0ForLiquidity(2n * Q96, Q96, 1000n)).toBe(500n);
    expect(getAmount0ForLiquidity(Q96, 2n * Q96, 2000n)).toBe(
      2n * getAmount0ForLiquidity(Q96, 2n * Q96, 1000n)
    );
  });

  it('computes amount1 per formula and sorts reversed bounds', () => {
    // L*(b - a)/Q96 with a=Q96, b=2Q96 → L
    expect(getAmount1ForLiquidity(Q96, 2n * Q96, 1000n)).toBe(1000n);
    expect(getAmount1ForLiquidity(2n * Q96, Q96, 1000n)).toBe(1000n);
    expect(getAmount1ForLiquidity(Q96, 2n * Q96, 2000n)).toBe(
      2n * getAmount1ForLiquidity(Q96, 2n * Q96, 1000n)
    );
  });
});

describe('getAmountsForLiquidity', () => {
  it('returns zeros for zero liquidity', () => {
    expect(getAmountsForLiquidity(3n * Q96, 2n * Q96, 4n * Q96, 0n)).toEqual({
      amount0: 0n,
      amount1: 0n,
    });
  });

  it('is all token0 when price is at/below the lower bound', () => {
    // L=4000 in [2Q96,4Q96] → amount0 = 4000 * Q96 * 2Q96 / (4Q96*2Q96) = 1000
    expect(getAmountsForLiquidity(Q96, 2n * Q96, 4n * Q96, 4000n)).toEqual({
      amount0: 1000n,
      amount1: 0n,
    });
  });

  it('is all token1 when price is at/above the upper bound', () => {
    // L=4000 in [2Q96,4Q96] → amount1 = 4000 * 2Q96 / Q96 = 8000
    expect(getAmountsForLiquidity(5n * Q96, 2n * Q96, 4n * Q96, 4000n)).toEqual({
      amount0: 0n,
      amount1: 8000n,
    });
  });

  it('splits liquidity across both tokens in range', () => {
    // price=3Q96, band [2Q96,4Q96], L=12000 → amount0=1000, amount1=12000
    expect(getAmountsForLiquidity(3n * Q96, 2n * Q96, 4n * Q96, 12_000n)).toEqual({
      amount0: 1000n,
      amount1: 12_000n,
    });
  });

  it('handles reversed bounds identically', () => {
    expect(getAmountsForLiquidity(3n * Q96, 4n * Q96, 2n * Q96, 12_000n)).toEqual({
      amount0: 1000n,
      amount1: 12_000n,
    });
  });

  it('places the whole position in one token exactly at each bound', () => {
    // at lower bound: amount0 = L * Q96 * 2Q96 / (4Q96*2Q96) = 12000/4 = 3000
    expect(getAmountsForLiquidity(2n * Q96, 2n * Q96, 4n * Q96, 12_000n)).toEqual({
      amount0: 3000n,
      amount1: 0n,
    });
    // at upper bound: amount1 = L * 2Q96 / Q96 = 24000
    expect(getAmountsForLiquidity(4n * Q96, 2n * Q96, 4n * Q96, 12_000n)).toEqual({
      amount0: 0n,
      amount1: 24_000n,
    });
  });
});

describe('isInRange / getRangeStatus', () => {
  it('isInRange includes the lower bound and excludes the upper bound', () => {
    expect(isInRange(100, 100, 200)).toBe(true);
    expect(isInRange(199, 100, 200)).toBe(true);
    expect(isInRange(99, 100, 200)).toBe(false);
    expect(isInRange(200, 100, 200)).toBe(false);
  });

  it('getRangeStatus classifies below / in-range / above', () => {
    expect(getRangeStatus(99, 100, 200)).toBe('below-range');
    expect(getRangeStatus(100, 100, 200)).toBe('in-range');
    expect(getRangeStatus(199, 100, 200)).toBe('in-range');
    expect(getRangeStatus(200, 100, 200)).toBe('above-range');
    expect(getRangeStatus(201, 100, 200)).toBe('above-range');
  });

  it('agrees with isInRange across all boundary ticks', () => {
    for (const tick of [98, 99, 100, 101, 150, 198, 199, 200, 201]) {
      expect(getRangeStatus(tick, 100, 200) === 'in-range').toBe(isInRange(tick, 100, 200));
    }
  });
});

describe('tickToPriceAdjusted / priceToTickAdjusted', () => {
  it('tickToPriceAdjusted applies 10^(token1Decimals - token0Decimals)', () => {
    expect(tickToPriceAdjusted(0, 18, 6)).toBeCloseTo(1e-12, 24);
    expect(tickToPriceAdjusted(0, 6, 18)).toBeCloseTo(1e12, 6);
    expect(tickToPriceAdjusted(500, 18, 18)).toBe(tickToPrice(500));
  });

  it('priceToTickAdjusted undoes decimal scaling', () => {
    // 1e-12 * 10^(18-6) = 1 → tick 0
    expect(priceToTickAdjusted(1e-12, 18, 6)).toBe(0);
    expect(priceToTickAdjusted(1, 18, 18)).toBe(0);
  });

  it('mirrors the tick offset when the decimal direction is flipped', () => {
    const up = priceToTickAdjusted(1, 18, 6);
    const down = priceToTickAdjusted(1, 6, 18);
    expect(up).toBeGreaterThan(0);
    expect(down).toBeLessThan(0);
    // floor(-x) = -floor(x) - 1 for the non-integer log ratio
    expect(up + down).toBe(-1);
  });

  it('round-trips tick → price → tick within one tick (0.01%)', () => {
    for (const [price, d0, d1] of [
      [2500, 18, 6],
      [0.5, 6, 18],
      [1, 18, 18],
    ] as const) {
      const tick = priceToTickAdjusted(price, d0, d1);
      const back = tickToPriceAdjusted(tick, d0, d1);
      expect(Math.abs(back - price) / price).toBeLessThan(1e-4);
    }
  });
});

describe('calculateLiquidityValueUSD', () => {
  it('values a 1e18 full-range liquidity position at ~1 token0 + ~1 token1', () => {
    // At sqrtPrice = Q96 (price 1), full-range amounts are just under L raw units each.
    expect(calculateLiquidityValueUSD(10n ** 18n, Q96, 1, 1, 18, 18)).toBeCloseTo(2, 8);
  });

  it('is zero for zero liquidity', () => {
    expect(calculateLiquidityValueUSD(0n, Q96, 1, 1, 18, 18)).toBe(0);
  });

  it('is linear in liquidity', () => {
    const v1 = calculateLiquidityValueUSD(10n ** 18n, Q96, 1, 1, 18, 18);
    const v2 = calculateLiquidityValueUSD(2n * 10n ** 18n, Q96, 1, 1, 18, 18);
    expect(v2).toBeCloseTo(2 * v1, 10);
  });

  it('weights each leg by its USD price', () => {
    // token0 leg ≈ 1 token, token1 leg ≈ 1 token
    expect(calculateLiquidityValueUSD(10n ** 18n, Q96, 4, 1, 18, 18)).toBeCloseTo(5, 6);
    expect(calculateLiquidityValueUSD(10n ** 18n, Q96, 1, 4, 18, 18)).toBeCloseTo(5, 6);
  });

  it('scales the token1 leg by 10^(18 - 6) when token1 has 6 decimals', () => {
    const base = calculateLiquidityValueUSD(10n ** 18n, Q96, 0, 1, 18, 18);
    const usdcLike = calculateLiquidityValueUSD(10n ** 18n, Q96, 0, 1, 18, 6);
    expect(Math.abs(usdcLike / base / 1e12 - 1)).toBeLessThan(1e-9);
  });
});

describe('calculatePriceImpact', () => {
  it('returns 0 for zero liquidity or zero amount in either direction', () => {
    expect(calculatePriceImpact(0n, Q96, Q96, true)).toBe(0);
    expect(calculatePriceImpact(Q96, 0n, Q96, true)).toBe(0);
    expect(calculatePriceImpact(0n, Q96, Q96, false)).toBe(0);
    expect(calculatePriceImpact(Q96, 0n, Q96, false)).toBe(0);
  });

  it('computes the zeroForOne impact from the inverted sqrt price', () => {
    // L = sqrtPrice = amountIn = Q96 → sqrtPriceAfter = Q96/2 → price 0.25
    // impact = |0.25 - 1| / 1 * 100 = 75%
    expect(calculatePriceImpact(Q96, Q96, Q96, true)).toBeCloseTo(75, 10);
    // amountIn = 2Q96 → sqrtPriceAfter = Q96/3 → price 1/9 → 800/9 %
    expect(calculatePriceImpact(Q96, 2n * Q96, Q96, true)).toBeCloseTo(800 / 9, 6);
  });

  it('computes the oneForZero impact from the offset sqrt price', () => {
    // sqrtPriceAfter = Q96 + Q96 = 2Q96 → price 4 → impact 300%
    expect(calculatePriceImpact(Q96, Q96, Q96, false)).toBeCloseTo(300, 10);
    // sqrtPriceAfter = Q96 + 2Q96 = 3Q96 → price 9 → impact 800%
    expect(calculatePriceImpact(Q96, 2n * Q96, Q96, false)).toBeCloseTo(800, 10);
  });

  it('grows monotonically with amountIn in both directions', () => {
    const smallIn = calculatePriceImpact(Q96, Q96, Q96, true);
    const largeIn = calculatePriceImpact(Q96, 2n * Q96, Q96, true);
    expect(largeIn).toBeGreaterThan(smallIn);

    const smallOut = calculatePriceImpact(Q96, Q96, Q96, false);
    const largeOut = calculatePriceImpact(Q96, 2n * Q96, Q96, false);
    expect(largeOut).toBeGreaterThan(smallOut);
  });

  it('bounds token0-in impact below 100% while token1-in can exceed it', () => {
    expect(calculatePriceImpact(Q96, Q96, Q96, true)).toBeLessThan(100);
    expect(calculatePriceImpact(Q96, Q96, Q96, false)).toBeGreaterThan(100);
  });
});
