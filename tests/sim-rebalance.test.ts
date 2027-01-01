/**
 * Rebalance strategy tests (lib/simulation/rebalance.ts).
 *
 * Covers each trigger type (triggered / not triggered), the derived new range
 * bounds, gas cost helper, strategy recommendation and strategy comparison.
 */

import { describe, it, expect } from 'vitest';
import {
  checkPeriodicRebalance,
  checkThresholdRebalance,
  checkVolatilityRebalance,
  checkRangeBoundRebalance,
  checkILProtectionRebalance,
  calculateRebalanceGasCost,
  recommendRebalanceStrategy,
  compareRebalanceStrategies,
} from '../lib/simulation/rebalance';

const DAY = 24 * 60 * 60;

/** Mirrors the annualized log-return volatility used by the module. */
function annualizedVol(prices: number[]): number {
  const logReturns: number[] = [];
  for (let i = 1; i < prices.length; i++) {
    logReturns.push(Math.log(prices[i] / prices[i - 1]));
  }
  const mean = logReturns.reduce((a, b) => a + b, 0) / logReturns.length;
  const variance =
    logReturns.reduce((sum, r) => sum + (r - mean) ** 2, 0) / logReturns.length;
  return Math.sqrt(variance) * Math.sqrt(365);
}

describe('checkPeriodicRebalance', () => {
  it('triggers at or beyond the period and centers the new range', () => {
    const r = checkPeriodicRebalance({
      lastRebalanceTime: 0,
      currentTime: 30 * DAY,
      periodDays: 30,
      currentPrice: 2200,
      currentRangeWidth: 0.2,
    });
    expect(r.shouldRebalance).toBe(true);
    expect(r.reason).toBe('Periodic rebalance: 30.0 days since last rebalance');
    expect(r.newLowerPrice).toBeCloseTo(2200 * 0.9, 10);
    expect(r.newUpperPrice).toBeCloseTo(2200 * 1.1, 10);
  });

  it('does not rebalance before the period elapses', () => {
    const r = checkPeriodicRebalance({
      lastRebalanceTime: 0,
      currentTime: 9 * DAY,
      periodDays: 30,
    });
    expect(r.shouldRebalance).toBe(false);
    expect(r.reason).toBe('Next rebalance in 21.0 days');
    expect(r.newLowerPrice).toBeUndefined();
    expect(r.newUpperPrice).toBeUndefined();
  });

  it('omits the new range when price or width is missing', () => {
    const noPrice = checkPeriodicRebalance({
      lastRebalanceTime: 0,
      currentTime: 31 * DAY,
      periodDays: 30,
    });
    expect(noPrice.shouldRebalance).toBe(true);
    expect(noPrice.newLowerPrice).toBeUndefined();
    expect(noPrice.newUpperPrice).toBeUndefined();

    const noWidth = checkPeriodicRebalance({
      lastRebalanceTime: 0,
      currentTime: 31 * DAY,
      periodDays: 30,
      currentPrice: 2200,
    });
    expect(noWidth.shouldRebalance).toBe(true);
    expect(noWidth.newLowerPrice).toBeUndefined();
    expect(noWidth.newUpperPrice).toBeUndefined();
  });
});

describe('checkThresholdRebalance', () => {
  it('triggers on a move beyond the threshold and preserves range width', () => {
    const r = checkThresholdRebalance({
      currentPrice: 2300,
      entryPrice: 2000,
      lowerPrice: 1800,
      upperPrice: 2400,
      threshold: 0.15,
    });
    expect(r.shouldRebalance).toBe(true);
    expect(r.reason).toContain('Price moved 15.0% from entry');
    expect(r.reason).toContain('threshold: 15.0%');

    const width = (2400 - 1800) / 1800;
    expect(r.newLowerPrice).toBeCloseTo(2300 * (1 - width / 2), 10);
    expect(r.newUpperPrice).toBeCloseTo(2300 * (1 + width / 2), 10);
  });

  it('triggers near a range boundary and honors maintainWidth=false', () => {
    const r = checkThresholdRebalance({
      currentPrice: 2000,
      entryPrice: 2000,
      lowerPrice: 1980,
      upperPrice: 2500,
      threshold: 0.1,
      maintainWidth: false,
    });
    expect(r.shouldRebalance).toBe(true);
    expect(r.reason).toBe('Price near range boundary');
    // newWidth = threshold * 2 = 0.2 -> halfWidth 0.1
    expect(r.newLowerPrice).toBeCloseTo(2000 * 0.9, 10);
    expect(r.newUpperPrice).toBeCloseTo(2000 * 1.1, 10);
  });

  it('uses absolute price change for downward moves', () => {
    const r = checkThresholdRebalance({
      currentPrice: 1700,
      entryPrice: 2000,
      lowerPrice: 1500,
      upperPrice: 2500,
      threshold: 0.15,
    });
    expect(r.shouldRebalance).toBe(true);
    expect(r.reason).toContain('Price moved 15.0% from entry');
  });

  it('does not rebalance when price is well inside the band', () => {
    const r = checkThresholdRebalance({
      currentPrice: 2000,
      entryPrice: 2000,
      lowerPrice: 1500,
      upperPrice: 3000,
      threshold: 0.1,
    });
    expect(r.shouldRebalance).toBe(false);
    expect(r.reason).toBe('Price change 0.0% below threshold 10.0%');
    expect(r.newLowerPrice).toBeUndefined();
    expect(r.newUpperPrice).toBeUndefined();
  });
});

describe('checkVolatilityRebalance', () => {
  const highVolHistory = [100, 110, 100, 110, 100, 110, 100];

  it('enforces the minimum time between rebalances', () => {
    const t = 1_700_000_000;
    const r = checkVolatilityRebalance({
      priceHistory: highVolHistory,
      volatilityThreshold: 0.8,
      currentPrice: 2150,
      lowerPrice: 1800,
      upperPrice: 2400,
      lastRebalanceTime: t,
      currentTime: t + 3600,
    });
    expect(r.shouldRebalance).toBe(false);
    expect(r.reason).toBe('Minimum 1 days between rebalances');

    const longer = checkVolatilityRebalance({
      priceHistory: highVolHistory,
      volatilityThreshold: 0.8,
      currentPrice: 2150,
      lowerPrice: 1800,
      upperPrice: 2400,
      minDaysBetweenRebalances: 2,
      lastRebalanceTime: t,
      currentTime: t + DAY,
    });
    expect(longer.shouldRebalance).toBe(false);
    expect(longer.reason).toBe('Minimum 2 days between rebalances');
  });

  it('proceeds once the time guard has elapsed', () => {
    const t = 1_700_000_000;
    const r = checkVolatilityRebalance({
      priceHistory: highVolHistory,
      volatilityThreshold: 0.8,
      currentPrice: 2150,
      lowerPrice: 1800,
      upperPrice: 2400,
      lastRebalanceTime: t,
      currentTime: t + DAY,
    });
    expect(r.shouldRebalance).toBe(true);
    expect(r.reason).toContain('exceeded threshold');
  });

  it('rejects histories shorter than 7 prices', () => {
    const r = checkVolatilityRebalance({
      priceHistory: [100, 101, 102, 103, 104, 105],
      volatilityThreshold: 0.8,
      currentPrice: 2150,
      lowerPrice: 1800,
      upperPrice: 2400,
    });
    expect(r.shouldRebalance).toBe(false);
    expect(r.reason).toBe('Insufficient price history for volatility calculation');
  });

  it('widens the range by the volatility multiplier and clamps at 3x', () => {
    const r = checkVolatilityRebalance({
      priceHistory: highVolHistory,
      volatilityThreshold: 0.8,
      currentPrice: 2150,
      lowerPrice: 1800,
      upperPrice: 2400,
    });
    expect(r.shouldRebalance).toBe(true);
    expect(r.reason).toContain('exceeded threshold');

    const vol = annualizedVol(highVolHistory);
    expect(vol).toBeGreaterThan(1.6); // 1 + vol/0.8 > 3, so multiplier clamps
    const rangeWidth = (2400 - 1800) / 1800;
    const newWidth = rangeWidth * 3;
    expect(r.newLowerPrice).toBeCloseTo(2150 * (1 - newWidth / 2), 8);
    expect(r.newUpperPrice).toBeCloseTo(2150 * (1 + newWidth / 2), 8);
  });

  it('uses an unclamped multiplier for moderate volatility', () => {
    const prices = [100, 101, 100, 101, 100, 101, 100];
    const r = checkVolatilityRebalance({
      priceHistory: prices,
      volatilityThreshold: 0.15,
      currentPrice: 2100,
      lowerPrice: 1800,
      upperPrice: 2400,
    });
    const vol = annualizedVol(prices);
    const multiplier = 1 + vol / 0.15;
    expect(multiplier).toBeGreaterThan(1);
    expect(multiplier).toBeLessThan(3);
    expect(r.shouldRebalance).toBe(true);

    const rangeWidth = (2400 - 1800) / 1800;
    const newWidth = rangeWidth * multiplier;
    expect(r.newLowerPrice).toBeCloseTo(2100 * (1 - newWidth / 2), 8);
    expect(r.newUpperPrice).toBeCloseTo(2100 * (1 + newWidth / 2), 8);
  });

  it('stays put when volatility is below the threshold', () => {
    const r = checkVolatilityRebalance({
      priceHistory: [100, 100, 100, 100, 100, 100, 100],
      volatilityThreshold: 0.5,
      currentPrice: 2100,
      lowerPrice: 1800,
      upperPrice: 2400,
    });
    expect(r.shouldRebalance).toBe(false);
    expect(r.reason).toBe('Volatility 0.0% below threshold 50.0%');
    expect(r.newLowerPrice).toBeUndefined();
  });
});

describe('checkRangeBoundRebalance', () => {
  const range = { lowerPrice: 1800, upperPrice: 2400 };
  const rangeWidth = (2400 - 1800) / 1800;

  it('centers on price near the lower boundary when centerOnPrice=true', () => {
    const r = checkRangeBoundRebalance({
      currentPrice: 1820,
      ...range,
      boundaryThreshold: 0.05,
      centerOnPrice: true,
    });
    expect(r.shouldRebalance).toBe(true);
    expect(r.reason).toBe('Price near lower boundary');
    expect(r.newLowerPrice).toBeCloseTo(1820 * (1 - rangeWidth / 2), 10);
    expect(r.newUpperPrice).toBeCloseTo(1820 * (1 + rangeWidth / 2), 10);
  });

  it('shifts the range upward near the lower boundary when centerOnPrice=false', () => {
    const r = checkRangeBoundRebalance({
      currentPrice: 1820,
      ...range,
      boundaryThreshold: 0.05,
      centerOnPrice: false,
    });
    expect(r.shouldRebalance).toBe(true);
    expect(r.reason).toBe('Price near lower boundary');
    const expectedLower = 1820 * (1 - 0.05);
    const expectedUpper = expectedLower * (1 + rangeWidth);
    expect(r.newLowerPrice).toBeCloseTo(expectedLower, 10);
    expect(r.newUpperPrice).toBeCloseTo(expectedUpper, 10);
  });

  it('shifts the range downward near the upper boundary when centerOnPrice=false', () => {
    const r = checkRangeBoundRebalance({
      currentPrice: 2380,
      ...range,
      boundaryThreshold: 0.05,
      centerOnPrice: false,
    });
    expect(r.shouldRebalance).toBe(true);
    expect(r.reason).toBe('Price near upper boundary');
    const expectedUpper = 2380 * (1 + 0.05);
    const expectedLower = expectedUpper / (1 + rangeWidth);
    expect(r.newLowerPrice).toBeCloseTo(expectedLower, 10);
    expect(r.newUpperPrice).toBeCloseTo(expectedUpper, 10);
  });

  it('centers on price near the upper boundary when centerOnPrice=true', () => {
    const r = checkRangeBoundRebalance({
      currentPrice: 2380,
      ...range,
      boundaryThreshold: 0.05,
      centerOnPrice: true,
    });
    expect(r.shouldRebalance).toBe(true);
    expect(r.reason).toBe('Price near upper boundary');
    expect(r.newLowerPrice).toBeCloseTo(2380 * (1 - rangeWidth / 2), 10);
    expect(r.newUpperPrice).toBeCloseTo(2380 * (1 + rangeWidth / 2), 10);
  });

  it('does not rebalance when price is comfortably inside the range', () => {
    const r = checkRangeBoundRebalance({
      currentPrice: 2100,
      ...range,
      boundaryThreshold: 0.05,
      centerOnPrice: true,
    });
    expect(r.shouldRebalance).toBe(false);
    expect(r.reason).toBe('Price comfortably within range');
    expect(r.newLowerPrice).toBeUndefined();
  });
});

describe('checkILProtectionRebalance', () => {
  it('narrows the range by 30% when IL breaches the threshold', () => {
    const r = checkILProtectionRebalance({
      entryPrice: 2000,
      currentPrice: 2100,
      currentIL: -0.03,
      ilThreshold: -0.02,
      lowerPrice: 1800,
      upperPrice: 2400,
    });
    expect(r.shouldRebalance).toBe(true);
    expect(r.reason).toBe('IL -3.00% exceeded threshold -2.00%');

    const rangeWidth = (2400 - 1800) / 1800;
    const newWidth = rangeWidth * 0.7;
    expect(r.newLowerPrice).toBeCloseTo(2100 * (1 - newWidth / 2), 10);
    expect(r.newUpperPrice).toBeCloseTo(2100 * (1 + newWidth / 2), 10);
  });

  it('triggers when IL equals the threshold', () => {
    const r = checkILProtectionRebalance({
      entryPrice: 2000,
      currentPrice: 2100,
      currentIL: -0.02,
      ilThreshold: -0.02,
      lowerPrice: 1800,
      upperPrice: 2400,
    });
    expect(r.shouldRebalance).toBe(true);
  });

  it('does not rebalance while IL stays inside the threshold', () => {
    const r = checkILProtectionRebalance({
      entryPrice: 2000,
      currentPrice: 2100,
      currentIL: -0.01,
      ilThreshold: -0.02,
      lowerPrice: 1800,
      upperPrice: 2400,
    });
    expect(r.shouldRebalance).toBe(false);
    expect(r.reason).toBe('IL -1.00% within threshold -2.00%');
    expect(r.newLowerPrice).toBeUndefined();
  });
});

describe('calculateRebalanceGasCost', () => {
  it('uses 250k gas and $3000 ETH defaults', () => {
    expect(calculateRebalanceGasCost(20)).toBeCloseTo((20 * 250000 / 1e9) * 3000, 10);
  });

  it('respects custom gas units and ETH price', () => {
    expect(calculateRebalanceGasCost(10, 100000, 2000)).toBeCloseTo(
      (10 * 100000 / 1e9) * 2000,
      10
    );
  });

  it('returns zero at zero gas price', () => {
    expect(calculateRebalanceGasCost(0)).toBe(0);
  });
});

describe('recommendRebalanceStrategy', () => {
  it('recommends volatility strategy for high volatility', () => {
    const r = recommendRebalanceStrategy({
      volatility30d: 1.2,
      trendDirection: 'sideways',
      volumeTrend: 'stable',
      expectedHoldingPeriod: 30,
    });
    expect(r.strategy).toBe('volatility');
    expect(r.params).toEqual({ volatilityThreshold: 1.2 * 0.8 });
    expect(r.rationale).toMatch(/High volatility/);
  });

  it('recommends threshold strategy for trending, increasing-volume markets', () => {
    const r = recommendRebalanceStrategy({
      volatility30d: 1.0, // not > 1, so volatility branch is skipped
      trendDirection: 'up',
      volumeTrend: 'increasing',
      expectedHoldingPeriod: 30,
    });
    expect(r.strategy).toBe('threshold');
    expect(r.params).toEqual({ threshold: 0.15 });
    expect(r.rationale).toMatch(/trending/);
  });

  it('recommends range-bound strategy for short holding periods', () => {
    const r = recommendRebalanceStrategy({
      volatility30d: 0.5,
      trendDirection: 'sideways',
      volumeTrend: 'increasing', // sideways must not take the threshold branch
      expectedHoldingPeriod: 5,
    });
    expect(r.strategy).toBe('range-bound');
    expect(r.params).toEqual({ boundaryThreshold: 0.1 });
    expect(r.rationale).toMatch(/Short-term/);
  });

  it('defaults to periodic, clamping periodDays at 30', () => {
    const long = recommendRebalanceStrategy({
      volatility30d: 0.5,
      trendDirection: 'sideways',
      volumeTrend: 'stable',
      expectedHoldingPeriod: 90,
    });
    expect(long.strategy).toBe('periodic');
    expect(long.params).toEqual({ periodDays: 30 });

    const medium = recommendRebalanceStrategy({
      volatility30d: 0.5,
      trendDirection: 'sideways',
      volumeTrend: 'stable',
      expectedHoldingPeriod: 30,
    });
    expect(medium.strategy).toBe('periodic');
    expect(medium.params).toEqual({ periodDays: 10 });
  });
});

describe('compareRebalanceStrategies', () => {
  it('compares None, Threshold and Range-Bound along a price path', () => {
    const results = compareRebalanceStrategies(
      [2000, 2050, 1900, 2500, 2000],
      { lower: 1950, upper: 2100 }
    );

    expect(results.map((r) => r.strategy)).toEqual([
      'None',
      'Threshold (10%)',
      'Range-Bound (5%)',
    ]);

    const none = results[0];
    expect(none.rebalances).toBe(0);
    expect(none.timeInRange).toBeCloseTo(3 / 5, 12);
    expect(none.finalRange).toEqual({ lower: 1950, upper: 2100 });

    for (const r of results) {
      expect(r.rebalances).toBeGreaterThanOrEqual(0);
      expect(r.timeInRange).toBeGreaterThanOrEqual(0);
      expect(r.timeInRange).toBeLessThanOrEqual(1);
      expect(r.finalRange.lower).toBeLessThan(r.finalRange.upper);
    }
    expect(results[1].rebalances).toBeGreaterThan(0);
    expect(results[2].rebalances).toBeGreaterThan(0);
  });

  it('leaves every strategy untouched on a calm path inside a wide range', () => {
    const results = compareRebalanceStrategies(
      [2000, 2000, 2000],
      { lower: 1500, upper: 3000 }
    );
    for (const r of results) {
      expect(r.rebalances).toBe(0);
      expect(r.timeInRange).toBe(1);
      expect(r.finalRange).toEqual({ lower: 1500, upper: 3000 });
    }
  });
});
