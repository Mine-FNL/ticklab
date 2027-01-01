import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  FEE_TIERS,
  calculateFeeSlippageImpact,
  estimateFees,
  estimateTimeInRange,
  estimateTimeInRangeWithReversion,
  suggestFeeTier,
} from '../lib/fee-model';

const base = {
  volume24h: 1_000_000,
  feeTier: 3000,
  liquidity: 1_000_000,
  yourLiquidity: 100_000,
  timeHorizonHours: 24,
  timeInRangePercent: 1,
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('FEE_TIERS', () => {
  it('lists the four Uniswap V3 tiers in ascending order', () => {
    expect(FEE_TIERS.map((t) => t.bps)).toEqual([100, 500, 3000, 10000]);
    expect(FEE_TIERS.every((t) => t.label && t.description)).toBe(true);
  });

  it('tags each tier with the volatility profile it suits', () => {
    expect(FEE_TIERS.map((t) => t.recommendedVol)).toEqual(['low', 'low', 'medium', 'high']);
  });
});

describe('estimateFees', () => {
  it('orders the volume scenarios and their APRs', () => {
    const out = estimateFees(base);
    expect(out.lowVolume).toBeLessThan(out.baseVolume);
    expect(out.baseVolume).toBeLessThan(out.highVolume);
    expect(out.aprLow).toBeLessThan(out.aprBase);
    expect(out.aprBase).toBeLessThan(out.aprHigh);
  });

  it('records the assumptions it used', () => {
    const out = estimateFees(base);
    expect(out.volume24h).toBe(base.volume24h);
    expect(out.feeTier).toBe(base.feeTier);
    expect(out.liquidity).toBe(base.liquidity);
    expect(out.timeInRange).toBe(base.timeInRangePercent);
  });

  it('pays volume x fee rate x pool share for a fully in-range day', () => {
    // 1,000,000 * 0.30% = 3,000 pool fees; a 10% position earns 300.
    const out = estimateFees(base);
    expect(out.baseVolume).toBeCloseTo(300, 10);
    expect(out.lowVolume).toBeCloseTo(210, 10); // -30% volume
    expect(out.highVolume).toBeCloseTo(390, 10); // +30% volume
    expect(out.grossFees).toBeCloseTo(3000, 10);
  });

  it('annualises the base scenario into aprBase', () => {
    // 300 / 100,000 position * 365 days
    expect(estimateFees(base).aprBase).toBeCloseTo(1.095, 10);
  });

  it('scales your fees with the position share and the time in range', () => {
    const out = estimateFees(base);
    const halfTime = estimateFees({ ...base, timeInRangePercent: 0.5 });
    const halfSize = estimateFees({ ...base, yourLiquidity: 50_000 });
    expect(halfTime.baseVolume).toBeCloseTo(out.baseVolume / 2, 10);
    expect(halfSize.baseVolume).toBeCloseTo(out.baseVolume / 2, 10);
  });

  it('clamps time in range at 100%', () => {
    const out = estimateFees(base);
    const over = estimateFees({ ...base, timeInRangePercent: 1.5 });
    expect(over.timeInRange).toBe(1);
    expect(over.baseVolume).toBeCloseTo(out.baseVolume, 10);
  });

  it('scales fees with the horizon but leaves APR unchanged', () => {
    const day = estimateFees(base);
    const twoDays = estimateFees({ ...base, timeHorizonHours: 48 });
    expect(twoDays.baseVolume).toBeCloseTo(day.baseVolume * 2, 10);
    expect(twoDays.aprBase).toBeCloseTo(day.aprBase, 10);
  });

  it('caps the APR at 1000%', () => {
    const out = estimateFees({ ...base, volume24h: 1_000_000_000 });
    expect(out.aprBase).toBe(10);
    expect(out.aprHigh).toBe(10);
  });

  it('reports pool-level gross fees with no protocol cut', () => {
    // netFees is documented as "your share of fees" but is computed as the
    // pool's gross fees for the horizon; no caller reads it, so the tests pin
    // the current behaviour rather than the doc comment.
    const out = estimateFees(base);
    const other = estimateFees({ ...base, yourLiquidity: 50_000, timeInRangePercent: 0.5 });
    expect(out.protocolFees).toBe(0);
    expect(out.netFees).toBe(out.grossFees);
    expect(other.netFees).toBe(out.netFees);
  });

  it('returns a zeroed estimate when the pool or the position is empty', () => {
    for (const params of [
      { ...base, liquidity: 0 },
      { ...base, yourLiquidity: 0 },
      { ...base, liquidity: -1 },
    ]) {
      const out = estimateFees(params);
      expect(out.baseVolume).toBe(0);
      expect(out.lowVolume).toBe(0);
      expect(out.highVolume).toBe(0);
      expect(out.grossFees).toBe(0);
      expect(out.netFees).toBe(0);
      expect(out.aprBase).toBe(0);
      expect(out.timeInRange).toBe(0);
      expect(out.volume24h).toBe(base.volume24h);
      expect(out.feeTier).toBe(base.feeTier);
      expect(out.liquidity).toBe(params.liquidity);
    }
  });
});

describe('estimateTimeInRange', () => {
  it('returns a probability between 0 and 1', () => {
    const p = estimateTimeInRange(100, 90, 110, 0.03, 30);
    expect(p).toBeGreaterThanOrEqual(0);
    expect(p).toBeLessThanOrEqual(1);
  });

  it('falls as volatility rises', () => {
    const calm = estimateTimeInRange(100, 90, 110, 0.01, 30);
    const wild = estimateTimeInRange(100, 90, 110, 0.1, 30);
    expect(wild).toBeLessThan(calm);
  });

  it('falls as the horizon lengthens', () => {
    const short = estimateTimeInRange(100, 90, 110, 0.03, 30);
    const long = estimateTimeInRange(100, 90, 110, 0.03, 365);
    expect(long).toBeLessThanOrEqual(short);
  });

  it('rises for a wider range', () => {
    const narrow = estimateTimeInRange(100, 95, 105, 0.03, 30);
    const wide = estimateTimeInRange(100, 50, 150, 0.03, 30);
    expect(wide).toBeGreaterThan(narrow);
  });

  it('rises as a log-symmetric range widens', () => {
    const tight = estimateTimeInRange(100, 100 * Math.exp(-0.05), 100 * Math.exp(0.05), 0.03, 30);
    const loose = estimateTimeInRange(100, 100 * Math.exp(-0.2), 100 * Math.exp(0.2), 0.03, 30);
    expect(loose).toBeGreaterThan(tight);
  });

  it('returns 0 when the price starts outside the range', () => {
    expect(estimateTimeInRange(80, 90, 110, 0.03, 30)).toBe(0);
    expect(estimateTimeInRange(120, 90, 110, 0.03, 30)).toBe(0);
  });

  it('stays in range for certain when there is no volatility', () => {
    expect(estimateTimeInRange(100, 90, 110, 0, 30)).toBe(1);
    expect(estimateTimeInRange(100, 90, 110, 0, 0)).toBe(1);
  });

  it('rejects impossible inputs', () => {
    expect(() => estimateTimeInRange(0, 90, 110, 0.03, 30)).toThrow('Prices must be positive');
    expect(() => estimateTimeInRange(100, 0, 110, 0.03, 30)).toThrow('Prices must be positive');
    expect(() => estimateTimeInRange(100, 90, -110, 0.03, 30)).toThrow('Prices must be positive');
    expect(() => estimateTimeInRange(100, 110, 110, 0.03, 30)).toThrow('Lower price must be less than upper price');
    expect(() => estimateTimeInRange(100, 120, 110, 0.03, 30)).toThrow('Lower price must be less than upper price');
    expect(() => estimateTimeInRange(100, 90, 110, -0.01, 30)).toThrow('Volatility must be non-negative');
  });
});

describe('estimateTimeInRangeWithReversion', () => {
  // The walk is driven by Math.random(); stubbing it makes every path deterministic.
  const shock = (value: number) => vi.spyOn(Math, 'random').mockReturnValue(value);

  it('holds the price still when there is no volatility and no reversion', () => {
    expect(estimateTimeInRangeWithReversion(100, 90, 110, 0, 30, 0)).toBe(1);
    expect(estimateTimeInRangeWithReversion(80, 90, 110, 0, 30, 0)).toBe(0);
  });

  it('pulls an out-of-range price back into the range', () => {
    shock(0.5); // zero random shock
    // 80 -> 90 on the first step, then converges on the midpoint.
    expect(estimateTimeInRangeWithReversion(80, 90, 110, 0.03, 30, 0.5)).toBeCloseTo(30 / 31, 10);
  });

  it('walks out of the range on a one-sided shock without reversion', () => {
    shock(1); // +vol * price every day
    // In range on days 0-3 (100, 103, 106.09, 109.27), out of range afterwards.
    expect(estimateTimeInRangeWithReversion(100, 90, 110, 0.03, 30, 0)).toBeCloseTo(4 / 31, 10);
  });

  it('keeps the price in range when reversion is strong', () => {
    shock(1);
    // 0.9 reversion against a +3%/day drift settles near 103.45, inside [90, 110].
    expect(estimateTimeInRangeWithReversion(100, 90, 110, 0.03, 30, 0.9)).toBe(1);
  });

  it('reverts toward an explicit mean price, not the range midpoint', () => {
    shock(0.5);
    // meanPrice 200 drags the price out of [90, 110] after the first day.
    expect(estimateTimeInRangeWithReversion(100, 90, 110, 0, 30, 1, 200)).toBeCloseTo(1 / 31, 10);
    // The default mean is the midpoint, which keeps the price in range.
    expect(estimateTimeInRangeWithReversion(95, 90, 110, 0, 30, 1)).toBe(1);
  });

  it('always returns a whole number of days over days + 1', () => {
    for (const strength of [0, 0.3, 1]) {
      const p = estimateTimeInRangeWithReversion(100, 90, 110, 0.05, 20, strength);
      expect(p).toBeGreaterThanOrEqual(0);
      expect(p).toBeLessThanOrEqual(1);
      expect(Number.isInteger(p * 21)).toBe(true);
    }
  });

  it('checks only the current price when days is zero', () => {
    expect(estimateTimeInRangeWithReversion(100, 90, 110, 0.03, 0, 0)).toBe(1);
    expect(estimateTimeInRangeWithReversion(200, 90, 110, 0.03, 0, 0)).toBe(0);
  });
});

describe('suggestFeeTier', () => {
  it('always returns one of the supported tiers', () => {
    const tiers = FEE_TIERS.map((t) => t.bps);
    for (const vol of [0.001, 0.01, 0.05]) {
      expect(tiers).toContain(suggestFeeTier(vol));
    }
  });

  it('maps volatility to the nearest compensating tier', () => {
    expect(suggestFeeTier(0.001)).toBe(100);
    expect(suggestFeeTier(0.05)).toBe(3000);
    expect(suggestFeeTier(0.2)).toBe(10000);
  });

  it('never suggests a lower tier for a more volatile pair', () => {
    expect(suggestFeeTier(0.05)).toBeGreaterThanOrEqual(suggestFeeTier(0.005));
  });

  it('caps the tier for correlated pairs', () => {
    expect(suggestFeeTier(0.2, 0.9)).toBe(500);
    expect(suggestFeeTier(0.05, 0.6)).toBe(3000);
    expect(suggestFeeTier(0.2, 0.8)).toBe(3000); // 0.8 is not "highly" correlated
    expect(suggestFeeTier(0.2, 0.81)).toBe(500);
    expect(suggestFeeTier(0.2, 0.5)).toBe(10000); // 0.5 gets no adjustment
  });
});

describe('calculateFeeSlippageImpact', () => {
  it('leaves small positions untouched', () => {
    expect(calculateFeeSlippageImpact(50_000, 1_000_000, 1_000_000)).toBe(1);
  });

  it('reduces fees once the position is 10% of the pool', () => {
    expect(calculateFeeSlippageImpact(100_000, 1_000_000, 1_000_000)).toBeCloseTo(0.9, 10);
    expect(calculateFeeSlippageImpact(500_000, 1_000_000, 1_000_000)).toBeCloseTo(0.5, 10);
  });

  it('floors the multiplier at 0.1', () => {
    expect(calculateFeeSlippageImpact(950_000, 1_000_000, 1_000_000)).toBeCloseTo(0.1, 10);
  });

  it('never increases as the position grows', () => {
    let previous = 1;
    for (const size of [10_000, 100_000, 300_000, 600_000, 900_000]) {
      const impact = calculateFeeSlippageImpact(size, 1_000_000, 1_000_000);
      expect(impact).toBeLessThanOrEqual(previous);
      previous = impact;
    }
  });

  it('ignores 24h volume and returns 0 for an empty pool', () => {
    expect(calculateFeeSlippageImpact(500_000, 1_000_000, 0)).toBeCloseTo(0.5, 10);
    expect(calculateFeeSlippageImpact(500_000, 0, 1_000_000)).toBe(0);
  });
});
