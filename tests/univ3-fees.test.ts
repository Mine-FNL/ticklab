import { describe, it, expect } from 'vitest';

import {
  estimateFees,
  calculateFeeAPR,
  estimatePositionFeeShare,
  calculateBreakEvenVolume,
  analyzeFeeCompetitiveness,
  estimateFeesWithCompetition,
  calculateFeeAPY,
  projectFeesOverTime,
  calculateNetReturnAfterFees,
  estimateTimeToBreakeven,
} from '../lib/univ3/fees';
import type { FeeEstimateParams } from '../types';

const baseParams: FeeEstimateParams = {
  dailyVolumeUSD: 1_000_000,
  volumeScenario: 'base',
  feeTier: 3000,
  positionLiquidity: 1n,
  activeLiquidityInRange: 10n,
  timeInRange: 1,
  horizonDays: 30,
};

describe('estimateFees', () => {
  it('splits pool fees by liquidity share, time in range and horizon', () => {
    const out = estimateFees(baseParams);
    // 1,000,000 volume * 0.3% = 3,000 pool fees/day, 10% share, 30 days
    expect(out.base).toBeCloseTo(9000, 6);
    expect(out.min).toBeCloseTo(4500, 6);
    expect(out.max).toBeCloseTo(13500, 6);
    expect(out.confidenceInterval[0]).toBeCloseTo(4500, 6);
    expect(out.confidenceInterval[1]).toBeCloseTo(13500, 6);
  });

  it('applies the volume multiplier per scenario', () => {
    expect(estimateFees({ ...baseParams, volumeScenario: 'low' }).base).toBeCloseTo(4500, 6);
    expect(estimateFees({ ...baseParams, volumeScenario: 'high' }).base).toBeCloseTo(18000, 6);
    expect(
      estimateFees({ ...baseParams, volumeScenario: 'custom', customVolumeMultiplier: 3 }).base
    ).toBeCloseTo(27000, 6);
  });

  it('widens the confidence band per scenario', () => {
    const low = estimateFees({ ...baseParams, volumeScenario: 'low' });
    expect(low.min).toBeCloseTo(low.base * 0.7, 6);
    expect(low.max).toBeCloseTo(low.base * 1.3, 6);

    const high = estimateFees({ ...baseParams, volumeScenario: 'high' });
    expect(high.min).toBeCloseTo(high.base * 0.8, 6);
    expect(high.max).toBeCloseTo(high.base * 1.2, 6);

    const custom = estimateFees({
      ...baseParams,
      volumeScenario: 'custom',
      customVolumeMultiplier: 1,
    });
    expect(custom.min).toBeCloseTo(custom.base * 0.6, 6);
    expect(custom.max).toBeCloseTo(custom.base * 1.4, 6);
  });

  it('returns zero fees when there is no active liquidity', () => {
    const out = estimateFees({ ...baseParams, activeLiquidityInRange: 0n });
    expect(out.base).toBe(0);
    expect(out.min).toBe(0);
    expect(out.max).toBe(0);
  });

  it('scales with time in range', () => {
    expect(estimateFees({ ...baseParams, timeInRange: 0.5 }).base).toBeCloseTo(4500, 6);
  });
});

describe('calculateFeeAPR', () => {
  it('returns 0 when TVL is zero', () => {
    expect(calculateFeeAPR(1_000_000, 0, 3000)).toBe(0);
  });

  it('annualises daily fees over TVL', () => {
    // 3,000 fees/day on 1,000,000 TVL = 0.3%/day
    expect(calculateFeeAPR(1_000_000, 1_000_000, 3000)).toBeCloseTo(1.095, 6);
  });
});

describe('estimatePositionFeeShare', () => {
  it('returns 0 when there is no active liquidity', () => {
    expect(estimatePositionFeeShare(1n, 0n, 500)).toBe(0);
  });

  it('takes the proportional share of pool fees', () => {
    expect(estimatePositionFeeShare(1n, 4n, 800)).toBeCloseTo(200, 6);
  });
});

describe('calculateBreakEvenVolume', () => {
  it('is infinite without a liquidity share or a fee tier', () => {
    expect(calculateBreakEvenVolume(1000, 3000, 0, 30)).toBe(Infinity);
    expect(calculateBreakEvenVolume(1000, 0, 0.1, 30)).toBe(Infinity);
  });

  it('solves for the daily volume that earns the target fees', () => {
    // 300 target over 30 days = 10/day; at a 10% share that needs 100 pool fees/day
    expect(calculateBreakEvenVolume(300, 3000, 0.1, 30)).toBeCloseTo(33333.3333, 3);
  });
});

describe('analyzeFeeCompetitiveness', () => {
  it('ranks the pool against competitors', () => {
    const out = analyzeFeeCompetitiveness(0.2, [0.3, 0.1]);
    expect(out.rank).toBe(2);
    expect(out.percentile).toBeCloseTo(50, 6);
    expect(out.isCompetitive).toBe(true);
  });

  it('treats the best pool as competitive and the worst as not', () => {
    expect(analyzeFeeCompetitiveness(0.5, [0.3, 0.1]).isCompetitive).toBe(true);
    expect(analyzeFeeCompetitiveness(0.05, [0.3, 0.1]).isCompetitive).toBe(false);
  });
});

describe('estimateFeesWithCompetition', () => {
  it('dilutes the position share by competitor liquidity', () => {
    const out = estimateFeesWithCompetition(baseParams, [10n, 30n]);
    // 10 active + 40 competitor = 50, so the position holds 1/50 of the range
    expect(out.base).toBeCloseTo(1800, 6);
    expect(out.base).toBeLessThan(estimateFees(baseParams).base);
  });
});

describe('calculateFeeAPY', () => {
  it('is zero for a zero APR', () => {
    expect(calculateFeeAPY(0)).toBe(0);
  });

  it('compounds the APR over the given periods', () => {
    expect(calculateFeeAPY(1, 1)).toBeCloseTo(1, 6);
    expect(calculateFeeAPY(0.1, 365)).toBeCloseTo(0.10516, 4);
  });
});

describe('projectFeesOverTime', () => {
  it('projects one row per day with compounding volume', () => {
    const rows = projectFeesOverTime(1_000_000, 0.1, 3000, 0.1, 3);
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => r.day)).toEqual([0, 1, 2]);
    expect(rows[0].volume).toBeCloseTo(1_000_000, 6);
    expect(rows[1].volume).toBeCloseTo(1_100_000, 6);
    expect(rows[0].fees).toBeCloseTo(300, 6);
    expect(rows[2].fees).toBeGreaterThan(rows[0].fees);
  });
});

describe('calculateNetReturnAfterFees', () => {
  it('offsets impermanent loss with the fee return', () => {
    expect(calculateNetReturnAfterFees(0.05, 0.365, 365)).toBeCloseTo(0.315, 6);
    expect(calculateNetReturnAfterFees(0.5, 0.1, 365)).toBeCloseTo(-0.4, 6);
  });
});

describe('estimateTimeToBreakeven', () => {
  it('returns null when the fee APR is zero', () => {
    expect(estimateTimeToBreakeven(100, 90, 110, 0)).toBeNull();
  });

  it('scales days with the max price move and the APR', () => {
    // max move 10% -> approx 2.5% IL; at a 50% APR that is 18.25 days, rounded up
    expect(estimateTimeToBreakeven(100, 90, 110, 0.5)).toBe(19);
  });
});
