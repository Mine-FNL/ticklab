import { describe, expect, it } from 'vitest';

import {
  calculateBalancedEntry,
  calculateCapitalEfficiency,
  calculateOptimalRange,
  calculatePositionComposition,
  calculatePositionEntry,
  calculatePositionValueAtPrice,
  calculateRangeWidth,
  calculateToken0HeavyEntry,
  calculateToken1HeavyEntry,
  estimateTimeInRange,
  suggestRangeFromHistory,
} from '../lib/univ3/position';

const DECIMALS = { token0Decimals: 18, token1Decimals: 6 };
const RANGE = { currentPrice: 100, lowerPrice: 90, upperPrice: 110 };

describe('calculatePositionEntry', () => {
  it('routes each deposit mode to its entry helper', () => {
    const usd = calculatePositionEntry({
      depositAmount: 1000,
      depositToken: 'usd',
      ...RANGE,
      ...DECIMALS,
    });
    const token0 = calculatePositionEntry({
      depositAmount: 5,
      depositToken: 'token0',
      ...RANGE,
      ...DECIMALS,
    });
    const token1 = calculatePositionEntry({
      depositAmount: 500,
      depositToken: 'token1',
      ...RANGE,
      ...DECIMALS,
    });

    expect(usd).toEqual(calculateBalancedEntry(1000, 100, 90, 110, 18, 6));
    expect(token0).toEqual(calculateToken0HeavyEntry(5, 100, 90, 110, 18, 6));
    expect(token1).toEqual(calculateToken1HeavyEntry(500, 100, 90, 110, 18, 6));
  });

  it('falls back to the balanced entry for an unknown deposit token', () => {
    const fallback = calculatePositionEntry({
      depositAmount: 1000,
      depositToken: 'eth' as never,
      ...RANGE,
      ...DECIMALS,
    });
    expect(fallback).toEqual(calculateBalancedEntry(1000, 100, 90, 110, 18, 6));
  });
});

describe('calculateBalancedEntry', () => {
  it('splits an in-range deposit so the position is worth the deposit', () => {
    const entry = calculateBalancedEntry(1000, 100, 90, 110, 18, 6);
    expect(entry.valueUSD).toBe(1000);
    expect(entry.token0Amount * 100 + entry.token1Amount).toBeCloseTo(1000, 6);
    expect(entry.token0Amount).toBeGreaterThan(0);
    expect(entry.token1Amount).toBeGreaterThan(0);
    expect(entry.liquidity).toBeGreaterThan(0n);
  });

  it('puts everything in token0 below the range', () => {
    const entry = calculateBalancedEntry(1000, 80, 90, 110, 18, 6);
    expect(entry.token1Amount).toBe(0);
    expect(entry.token0Amount).toBeCloseTo(1000 / 80, 10);
  });

  it('treats the lower bound as below the range', () => {
    const entry = calculateBalancedEntry(1000, 90, 90, 110, 18, 6);
    expect(entry.token1Amount).toBe(0);
    expect(entry.token0Amount).toBeCloseTo(1000 / 90, 10);
  });

  it('puts everything in token1 above the range', () => {
    for (const price of [110, 120]) {
      const entry = calculateBalancedEntry(1000, price, 90, 110, 18, 6);
      expect(entry.token0Amount).toBe(0);
      expect(entry.token1Amount).toBe(1000);
    }
  });

  it('scales linearly with the deposit', () => {
    const small = calculateBalancedEntry(1000, 100, 90, 110, 18, 6);
    const large = calculateBalancedEntry(2000, 100, 90, 110, 18, 6);
    expect(large.token0Amount).toBeCloseTo(small.token0Amount * 2, 10);
    expect(large.token1Amount).toBeCloseTo(small.token1Amount * 2, 10);
    expect(large.liquidity).toBeGreaterThan(small.liquidity);
  });

  it('treats a zero-width range as out of range', () => {
    // currentPrice === lowerPrice === upperPrice takes the token0-only branch.
    const entry = calculateBalancedEntry(1000, 100, 100, 100, 18, 6);
    expect(entry.token1Amount).toBe(0);
    expect(entry.token0Amount).toBeCloseTo(1000 / 100, 10);
  });

  it('rejects bounds that make the entry ratio undefined', () => {
    // A negative lower bound or a NaN price yields a NaN sqrt price, which the
    // degenerate-range guard turns into a clear error instead of a NaN position.
    expect(() => calculateBalancedEntry(1000, 100, -90, 110, 18, 6)).toThrow(/Degenerate range/);
    expect(() => calculateBalancedEntry(1000, NaN, 90, 110, 18, 6)).toThrow(/Degenerate range/);
  });

  it('rejects a non-positive current price', () => {
    expect(() => calculateBalancedEntry(1000, 0, 90, 110, 18, 6)).toThrow(/currentPrice must be > 0/);
    expect(() => calculateBalancedEntry(1000, -5, 90, 110, 18, 6)).toThrow(/currentPrice must be > 0/);
  });
});

describe('calculateToken0HeavyEntry', () => {
  it('keeps the requested token0 and adds the matching token1', () => {
    const entry = calculateToken0HeavyEntry(5, 100, 90, 110, 18, 6);
    expect(entry.token0Amount).toBe(5);
    expect(entry.token1Amount).toBeGreaterThan(0);
    expect(entry.valueUSD).toBeCloseTo(5 * 100 + entry.token1Amount, 10);
  });

  it('holds the same token ratio as a balanced entry', () => {
    const balanced = calculateBalancedEntry(1000, 100, 90, 110, 18, 6);
    const heavy = calculateToken0HeavyEntry(5, 100, 90, 110, 18, 6);
    expect(heavy.token1Amount / heavy.token0Amount).toBeCloseTo(
      balanced.token1Amount / balanced.token0Amount,
      10,
    );
  });

  it('needs no token1 below the range', () => {
    const entry = calculateToken0HeavyEntry(5, 80, 90, 110, 18, 6);
    expect(entry.token1Amount).toBe(0);
    expect(entry.valueUSD).toBeCloseTo(5 * 80, 10);
  });

  it('refuses to deposit token0 above the range', () => {
    expect(() => calculateToken0HeavyEntry(5, 120, 90, 110, 18, 6)).toThrow(
      /Cannot deposit token0 when price is above range/,
    );
  });
});

describe('calculateToken1HeavyEntry', () => {
  it('keeps the requested token1 and adds the matching token0', () => {
    const entry = calculateToken1HeavyEntry(500, 100, 90, 110, 18, 6);
    expect(entry.token1Amount).toBe(500);
    expect(entry.token0Amount).toBeGreaterThan(0);
    expect(entry.valueUSD).toBeCloseTo(entry.token0Amount * 100 + 500, 10);
  });

  it('holds the same token ratio as a balanced entry', () => {
    const balanced = calculateBalancedEntry(1000, 100, 90, 110, 18, 6);
    const heavy = calculateToken1HeavyEntry(500, 100, 90, 110, 18, 6);
    expect(heavy.token0Amount / heavy.token1Amount).toBeCloseTo(
      balanced.token0Amount / balanced.token1Amount,
      10,
    );
  });

  it('needs no token0 above the range', () => {
    const entry = calculateToken1HeavyEntry(500, 120, 90, 110, 18, 6);
    expect(entry.token0Amount).toBe(0);
    expect(entry.valueUSD).toBe(500);
  });

  it('refuses to deposit token1 below the range', () => {
    expect(() => calculateToken1HeavyEntry(500, 80, 90, 110, 18, 6)).toThrow(
      /Cannot deposit token1 when price is below range/,
    );
  });
});

// NOTE: the liquidity round-trip in this module scales amounts by token
// decimals while encoding prices with unadjusted ticks, so token0 magnitudes
// come back scaled by 10^(token0Decimals - token1Decimals). These tests pin
// the structural behaviour only.
describe('calculatePositionValueAtPrice', () => {
  const entry = calculateBalancedEntry(1000, 100, 90, 110, 18, 6);

  it('never falls as the price rises', () => {
    let previous = 0;
    for (const price of [80, 90, 95, 100, 105, 110, 120]) {
      const value = calculatePositionValueAtPrice(entry.liquidity, price, 90, 110, 18, 6);
      expect(value).toBeGreaterThanOrEqual(previous);
      previous = value;
    }
  });

  it('values a below-range position purely in token0', () => {
    const price = 80;
    const value = calculatePositionValueAtPrice(entry.liquidity, price, 90, 110, 18, 6);
    const composition = calculatePositionComposition(entry.liquidity, price, 90, 110, 18, 6);
    expect(value).toBeCloseTo(composition.token0Amount * price, 6);
  });

  it('values an above-range position purely in token1', () => {
    const price = 120;
    const value = calculatePositionValueAtPrice(entry.liquidity, price, 90, 110, 18, 6);
    const composition = calculatePositionComposition(entry.liquidity, price, 90, 110, 18, 6);
    expect(value).toBeCloseTo(composition.token1Amount, 6);
  });
});

describe('calculatePositionComposition', () => {
  const entry = calculateBalancedEntry(1000, 100, 90, 110, 18, 6);

  it('is all token0 below the range', () => {
    const composition = calculatePositionComposition(entry.liquidity, 80, 90, 110, 18, 6);
    expect(composition.token1Amount).toBe(0);
    expect(composition.token0Ratio).toBe(1);
  });

  it('is all token1 above the range', () => {
    const composition = calculatePositionComposition(entry.liquidity, 120, 90, 110, 18, 6);
    expect(composition.token0Amount).toBe(0);
    expect(composition.token0Ratio).toBe(0);
  });

  it('reports an empty position for zero liquidity', () => {
    const composition = calculatePositionComposition(0n, 100, 90, 110, 18, 6);
    expect(composition).toEqual({ token0Amount: 0, token1Amount: 0, token0Ratio: 0 });
  });

  it('keeps the token0 ratio inside [0, 1] across a price sweep', () => {
    for (const price of [50, 80, 95, 100, 105, 115, 200]) {
      const { token0Ratio } = calculatePositionComposition(entry.liquidity, price, 90, 110, 18, 6);
      expect(token0Ratio).toBeGreaterThanOrEqual(0);
      expect(token0Ratio).toBeLessThanOrEqual(1);
    }
  });
});

describe('calculateOptimalRange', () => {
  it('brackets the current price symmetrically in log space', () => {
    const { lowerPrice, upperPrice, width } = calculateOptimalRange(100, 0.5, 0.95);
    expect(lowerPrice * upperPrice).toBeCloseTo(100 * 100, 6);
    expect(width).toBeCloseTo((upperPrice - lowerPrice) / 100, 10);
  });

  it('uses the documented z-score for each confidence level', () => {
    const zScores: Array<[number, number]> = [
      [0.68, 1],
      [0.9, 1.645],
      [0.95, 1.96],
      [0.99, 2.576],
    ];
    for (const [confidence, z] of zScores) {
      const { lowerPrice, upperPrice } = calculateOptimalRange(100, 0.2, confidence);
      expect(lowerPrice).toBeCloseTo(100 * Math.exp(-z * 0.2), 6);
      expect(upperPrice).toBeCloseTo(100 * Math.exp(z * 0.2), 6);
    }
  });

  it('falls back to the 95% z-score for an unknown confidence level', () => {
    expect(calculateOptimalRange(100, 0.2, 0.5)).toEqual(calculateOptimalRange(100, 0.2, 0.95));
    expect(calculateOptimalRange(100, 0.2)).toEqual(calculateOptimalRange(100, 0.2, 0.95));
  });

  it('widens with volatility and with confidence', () => {
    const calm = calculateOptimalRange(100, 0.1, 0.95).width;
    const wild = calculateOptimalRange(100, 0.4, 0.95).width;
    const loose = calculateOptimalRange(100, 0.1, 0.99).width;
    const tight = calculateOptimalRange(100, 0.1, 0.68).width;
    expect(wild).toBeGreaterThan(calm);
    expect(loose).toBeGreaterThan(tight);
  });
});

describe('calculateRangeWidth', () => {
  it('is zero for a single tick and grows with the tick span', () => {
    expect(calculateRangeWidth(0, 0)).toBe(0);
    expect(calculateRangeWidth(0, 1000)).toBeGreaterThan(0);
    expect(calculateRangeWidth(0, 2000)).toBeGreaterThan(calculateRangeWidth(0, 1000));
  });

  it('is negative for an inverted tick range', () => {
    expect(calculateRangeWidth(1000, 0)).toBeLessThan(0);
  });

  it('matches the geometric-midpoint definition', () => {
    const lower = 1.0001 ** 100;
    const upper = 1.0001 ** 900;
    expect(calculateRangeWidth(100, 900)).toBeCloseTo(
      (upper - lower) / Math.sqrt(lower * upper),
      12,
    );
  });
});

describe('suggestRangeFromHistory', () => {
  const prices = [120, 100, 80, 110, 90, 130, 70, 140, 60, 150];

  it('sorts before picking the percentile bounds', () => {
    // sorted: 60 70 80 90 100 110 120 130 140 150 -> indices 1 and 9
    expect(suggestRangeFromHistory(prices, 0.1)).toEqual({ lowerPrice: 70, upperPrice: 150 });
  });

  it('returns a narrower range for a wider percentile', () => {
    // indices 3 and 7
    expect(suggestRangeFromHistory(prices, 0.3)).toEqual({ lowerPrice: 90, upperPrice: 130 });
  });

  it('leaves the input array untouched', () => {
    const input = [...prices];
    suggestRangeFromHistory(input, 0.1);
    expect(input).toEqual(prices);
  });
});

describe('calculateCapitalEfficiency', () => {
  it('matches 1 / (1 - sqrt(lower / upper))', () => {
    expect(calculateCapitalEfficiency(90, 110)).toBeCloseTo(1 / (1 - Math.sqrt(90 / 110)), 10);
  });

  it('rises as the range narrows', () => {
    expect(calculateCapitalEfficiency(95, 105)).toBeGreaterThan(calculateCapitalEfficiency(90, 110));
    expect(calculateCapitalEfficiency(90, 110)).toBeGreaterThan(calculateCapitalEfficiency(50, 150));
  });

  it('depends only on the price ratio', () => {
    expect(calculateCapitalEfficiency(900, 1100)).toBeCloseTo(calculateCapitalEfficiency(90, 110), 10);
  });
});

describe('estimateTimeInRange', () => {
  it('is certain without volatility', () => {
    expect(estimateTimeInRange(90, 110, 100, 0)).toBe(1);
  });

  it('falls to zero once volatility swamps the range', () => {
    expect(estimateTimeInRange(90, 110, 100, 1)).toBe(0);
  });

  it('decreases as volatility rises and stays inside [0, 1]', () => {
    let previous = 1;
    for (const volatility of [0, 0.02, 0.05, 0.1, 0.2, 0.5]) {
      const p = estimateTimeInRange(90, 110, 100, volatility);
      expect(p).toBeGreaterThanOrEqual(0);
      expect(p).toBeLessThanOrEqual(1);
      expect(p).toBeLessThanOrEqual(previous);
      previous = p;
    }
  });
});
