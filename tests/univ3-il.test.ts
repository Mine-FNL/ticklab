/**
 * Unit tests for lib/univ3/il.ts — impermanent-loss calculations for
 * concentrated liquidity positions (entry sizing, range exit branches,
 * grid evaluation, V2/V3 comparison and risk analysis).
 *
 * The fixtures use equal token decimals (6/6) so the human price equals the
 * raw price; calculateIL round-trips amounts through Q96 bigint liquidity in
 * the in-range branch, which requires matching units. Prices are token1 per
 * token0.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  calculateIL,
  calculateILGrid,
  calculateHODLValue,
  compareV2V3IL,
  analyzeILRisk,
} from '../lib/univ3/il';
import type { ILCalculationParams } from '../types';

afterEach(() => {
  vi.restoreAllMocks();
});

const base = {
  entryPrice: 2,
  lowerPrice: 1,
  upperPrice: 4,
  depositAmount: 100_000,
  depositToken: 'usd',
  token0Decimals: 6,
  token1Decimals: 6,
} as const;

function params(overrides: Partial<ILCalculationParams> = {}): ILCalculationParams {
  return { ...base, exitPrice: 2, ...overrides };
}

// Balanced 100k USD entry at price 2 in the [1, 4] range splits into
// 25,000 token0 (worth 50k) and 50,000 token1 (worth 50k).
const ENTRY_AMOUNT0 = 25_000;
const ENTRY_AMOUNT1 = 50_000;

describe('calculateIL — exit below the range', () => {
  it('converts everything to token0 at the entry price and reports divergence', () => {
    const r = calculateIL(params({ exitPrice: 0.5 }));
    expect(r.belowRange).toBe(true);
    expect(r.inRange).toBe(false);
    expect(r.aboveRange).toBe(false);
    expect(r.token1Amount).toBe(0);
    // token0 amount = entryAmount0 + entryAmount1 / entryPrice = 25k + 25k
    expect(r.token0Amount).toBeCloseTo(50_000, 8);
    // lp = 50k * 0.5; hodl = 25k * 0.5 + 50k
    expect(r.lpValue).toBeCloseTo(25_000, 8);
    expect(r.hodlValue).toBeCloseTo(62_500, 8);
    expect(r.divergenceLoss).toBeCloseTo(37_500, 8);
    expect(r.divergenceLossPercent).toBeCloseTo(37_500 / 62_500, 10);
  });
});

describe('calculateIL — exit above the range', () => {
  it('converts everything to token1 at the entry price and reports divergence', () => {
    const r = calculateIL(params({ exitPrice: 5 }));
    expect(r.aboveRange).toBe(true);
    expect(r.inRange).toBe(false);
    expect(r.belowRange).toBe(false);
    expect(r.token0Amount).toBe(0);
    // token1 amount = entryAmount1 + entryAmount0 * entryPrice = 50k + 50k
    expect(r.token1Amount).toBeCloseTo(100_000, 8);
    expect(r.lpValue).toBeCloseTo(100_000, 8);
    expect(r.hodlValue).toBeCloseTo(175_000, 8);
    expect(r.divergenceLoss).toBeCloseTo(75_000, 8);
    expect(r.divergenceLossPercent).toBeCloseTo(75_000 / 175_000, 10);
  });
});

describe('calculateIL — exit inside the range', () => {
  it('is essentially IL-free when the exit price equals the entry price', () => {
    const r = calculateIL(params({ exitPrice: 2 }));
    expect(r.inRange).toBe(true);
    expect(r.belowRange).toBe(false);
    expect(r.aboveRange).toBe(false);
    expect(r.token0Amount).toBeGreaterThan(0);
    expect(r.token1Amount).toBeGreaterThan(0);
    expect(r.hodlValue).toBeCloseTo(100_000, 4);
    // residual loss comes only from bigint tick flooring: well under 0.01%
    expect(Math.abs(r.divergenceLossPercent)).toBeLessThan(0.0001);
    expect(Math.abs(r.lpValue - r.hodlValue) / r.hodlValue).toBeLessThan(0.001);
  });

  it('shifts the LP mix toward token0 when price falls and toward token1 when it rises', () => {
    const down = calculateIL(params({ exitPrice: 1.5 }));
    const up = calculateIL(params({ exitPrice: 2.5 }));
    expect(down.inRange).toBe(true);
    expect(up.inRange).toBe(true);
    expect(down.token0Amount).toBeGreaterThan(ENTRY_AMOUNT0);
    expect(down.token1Amount).toBeLessThan(ENTRY_AMOUNT1);
    expect(up.token0Amount).toBeLessThan(ENTRY_AMOUNT0);
    expect(up.token1Amount).toBeGreaterThan(ENTRY_AMOUNT1);
    expect(down.hodlValue).toBeGreaterThan(down.lpValue);
    expect(up.hodlValue).toBeGreaterThan(up.lpValue);
    expect(down.divergenceLossPercent).toBeGreaterThan(0);
    expect(up.divergenceLossPercent).toBeGreaterThan(0);
    // moving price further from entry increases the divergence percentage
    expect(up.divergenceLossPercent).toBeGreaterThan(
      calculateIL(params({ exitPrice: 2.1 })).divergenceLossPercent
    );
  });

  it('treats exits exactly at the range bounds as in-range', () => {
    const atLower = calculateIL(params({ exitPrice: 1 }));
    expect(atLower.inRange).toBe(true);
    expect(atLower.belowRange).toBe(false);
    expect(atLower.token1Amount).toBe(0);
    expect(atLower.token0Amount).toBeGreaterThan(0);
    expect(atLower.divergenceLossPercent).toBeGreaterThan(0);

    const atUpper = calculateIL(params({ exitPrice: 4 }));
    expect(atUpper.inRange).toBe(true);
    expect(atUpper.aboveRange).toBe(false);
    expect(atUpper.token0Amount).toBe(0);
    expect(atUpper.token1Amount).toBeGreaterThan(0);
    expect(atUpper.divergenceLossPercent).toBeGreaterThan(0);
  });
});

describe('calculateIL — deposit modes', () => {
  it('puts a usd deposit entirely into token0 when entry is at/below the lower bound', () => {
    const r = calculateIL(params({ entryPrice: 0.5, exitPrice: 0.4, depositAmount: 1000 }));
    expect(r.belowRange).toBe(true);
    // 1000 USD / 0.5 = 2000 token0
    expect(r.token0Amount).toBeCloseTo(2000, 8);
    expect(r.token1Amount).toBe(0);
    expect(r.lpValue).toBeCloseTo(800, 8); // 2000 * 0.4
    expect(r.hodlValue).toBeCloseTo(800, 8);
    expect(r.divergenceLoss).toBeCloseTo(0, 8);
  });

  it('puts a usd deposit entirely into token1 when entry is at/above the upper bound', () => {
    const r = calculateIL(params({ entryPrice: 6, exitPrice: 7, depositAmount: 1000 }));
    expect(r.aboveRange).toBe(true);
    expect(r.token0Amount).toBe(0);
    expect(r.token1Amount).toBeCloseTo(1000, 8);
    expect(r.lpValue).toBeCloseTo(1000, 8);
    expect(r.hodlValue).toBeCloseTo(1000, 8);
    expect(r.divergenceLoss).toBeCloseTo(0, 8);
  });

  it('keeps a token0 deposit entirely in token0 when entry is at/below the lower bound', () => {
    const r = calculateIL(
      params({ entryPrice: 0.5, exitPrice: 0.4, depositToken: 'token0', depositAmount: 1000 })
    );
    expect(r.belowRange).toBe(true);
    expect(r.token0Amount).toBeCloseTo(1000, 8);
    expect(r.token1Amount).toBe(0);
    expect(r.lpValue).toBeCloseTo(400, 8);
    expect(r.hodlValue).toBeCloseTo(400, 8);
    expect(r.divergenceLoss).toBeCloseTo(0, 8);
  });

  it('keeps a token1 deposit entirely in token1 when entry is at/above the upper bound', () => {
    const r = calculateIL(
      params({ entryPrice: 6, exitPrice: 7, depositToken: 'token1', depositAmount: 1000 })
    );
    expect(r.aboveRange).toBe(true);
    expect(r.token0Amount).toBe(0);
    expect(r.token1Amount).toBeCloseTo(1000, 8);
    expect(r.lpValue).toBeCloseTo(1000, 8);
    expect(r.hodlValue).toBeCloseTo(1000, 8);
    expect(r.divergenceLoss).toBeCloseTo(0, 8);
  });

  it('pairs an in-range token0 deposit with the token1 the range requires', () => {
    const r = calculateIL(
      params({ depositToken: 'token0', depositAmount: 100_000, exitPrice: 2 })
    );
    expect(r.inRange).toBe(true);
    // 100k token0 at price 2 requires 200k token1 → hodl value at entry = 400k
    expect(r.hodlValue).toBeCloseTo(400_000, 2);
    // tolerance vs 100k/200k absorbs tick flooring (< 0.1%)
    expect(Math.abs(r.token0Amount - 100_000) / 100_000).toBeLessThan(0.001);
    expect(Math.abs(r.token1Amount - 200_000) / 200_000).toBeLessThan(0.001);
    expect(Math.abs(r.lpValue - r.hodlValue) / r.hodlValue).toBeLessThan(0.001);
  });

  it('pairs an in-range token1 deposit with the token0 the range requires', () => {
    const r = calculateIL(
      params({ depositToken: 'token1', depositAmount: 100_000, exitPrice: 2 })
    );
    expect(r.inRange).toBe(true);
    // 100k token1 at price 2 requires 50k token0 → hodl value at entry = 200k
    expect(r.hodlValue).toBeCloseTo(200_000, 2);
    expect(Math.abs(r.token0Amount - 50_000) / 50_000).toBeLessThan(0.001);
    expect(Math.abs(r.token1Amount - 100_000) / 100_000).toBeLessThan(0.001);
    expect(Math.abs(r.lpValue - r.hodlValue) / r.hodlValue).toBeLessThan(0.001);
  });

  it('treats entry exactly at the range bounds as a one-sided deposit', () => {
    // entryPrice == lowerPrice → <= branch: all token0 (1000 USD / 1 = 1000)
    const atLower = calculateIL(
      params({ entryPrice: 1, exitPrice: 0.5, depositAmount: 1000 })
    );
    expect(atLower.belowRange).toBe(true);
    expect(atLower.token0Amount).toBeCloseTo(1000, 8);
    expect(atLower.token1Amount).toBe(0);
    expect(atLower.lpValue).toBeCloseTo(500, 8);
    expect(atLower.hodlValue).toBeCloseTo(500, 8);

    // entryPrice == upperPrice → >= branch: all token1 (1000 USD = 1000)
    const atUpper = calculateIL(
      params({ entryPrice: 4, exitPrice: 5, depositAmount: 1000 })
    );
    expect(atUpper.aboveRange).toBe(true);
    expect(atUpper.token0Amount).toBe(0);
    expect(atUpper.token1Amount).toBeCloseTo(1000, 8);
    expect(atUpper.lpValue).toBeCloseTo(1000, 8);
    expect(atUpper.hodlValue).toBeCloseTo(1000, 8);
  });

  it('returns all zeros and zero percent loss for a zero deposit', () => {
    const r = calculateIL(params({ depositAmount: 0, exitPrice: 2 }));
    expect(r.inRange).toBe(true);
    expect(r.token0Amount).toBe(0);
    expect(r.token1Amount).toBe(0);
    expect(r.lpValue).toBe(0);
    expect(r.hodlValue).toBe(0);
    expect(r.divergenceLoss).toBe(0);
    expect(r.divergenceLossPercent).toBe(0);
  });
});

describe('calculateILGrid', () => {
  it('evaluates steps + 1 evenly spaced prices including both endpoints', () => {
    const grid = calculateILGrid(params(), { min: 0.5, max: 4.5, steps: 4 });
    expect(grid).toHaveLength(5);
    expect(grid.map((g) => g.price)).toEqual([0.5, 1.5, 2.5, 3.5, 4.5]);
    expect(grid[0].il.belowRange).toBe(true);
    expect(grid.slice(1, 4).every((g) => g.il.inRange)).toBe(true);
    expect(grid[4].il.aboveRange).toBe(true);
  });

  it('matches a direct calculateIL call at each grid price', () => {
    const p = params();
    const grid = calculateILGrid(p, { min: 1, max: 4, steps: 3 });
    expect(grid.map((g) => g.price)).toEqual([1, 2, 3, 4]);
    for (const { price, il } of grid) {
      expect(il).toEqual(calculateIL({ ...p, exitPrice: price }));
    }
  });
});

describe('calculateHODLValue', () => {
  it('values a hodl portfolio in token0, token1 and usd terms', () => {
    // 2 token0 + 300 token1 at exitPrice 150
    expect(calculateHODLValue(2, 300, 100, 150, 'token0')).toBeCloseTo(4, 12); // 2 + 300/150
    expect(calculateHODLValue(2, 300, 100, 150, 'token1')).toBeCloseTo(600, 12); // 300 + 2*150
    expect(calculateHODLValue(2, 300, 100, 150, 'usd')).toBeCloseTo(600, 12); // 2*150 + 300
  });

  it('does not depend on the entry price (only the exit price matters)', () => {
    expect(calculateHODLValue(2, 300, 100, 150, 'usd')).toBe(
      calculateHODLValue(2, 300, 1000, 150, 'usd')
    );
    expect(calculateHODLValue(2, 300, 1, 150, 'token0')).toBe(
      calculateHODLValue(2, 300, 999, 150, 'token0')
    );
  });

  it('reduces to the single deposited amount when one leg is empty', () => {
    expect(calculateHODLValue(5, 0, 10, 7, 'token0')).toBeCloseTo(5, 12);
    expect(calculateHODLValue(0, 5, 10, 7, 'token1')).toBeCloseTo(5, 12);
    expect(calculateHODLValue(0, 5, 10, 7, 'usd')).toBeCloseTo(5, 12);
  });
});

describe('compareV2V3IL', () => {
  it('uses the V2 divergence formula 2*sqrt(r)/(1+r) - 1', () => {
    expect(compareV2V3IL(1, 0.5, 2).v2IL).toBeCloseTo(0, 12);
    expect(compareV2V3IL(4, 0.5, 2).v2IL).toBeCloseTo((2 * Math.sqrt(4)) / 5 - 1, 12);
    expect(compareV2V3IL(4, 0.5, 2).v2IL).toBeCloseTo(-0.2, 12);
    expect(compareV2V3IL(0.25, 0.5, 2).v2IL).toBeCloseTo(-0.2, 12);
  });

  it('is symmetric in reciprocal price moves for V2 IL', () => {
    const up = compareV2V3IL(2, 0.5, 2).v2IL;
    const down = compareV2V3IL(0.5, 0.5, 2).v2IL;
    expect(up).toBeCloseTo(down, 12);
    expect(up).toBeCloseTo((2 * Math.sqrt(2)) / 3 - 1, 12);
  });

  it('reports zero V3 IL outside the range with reduction -1 against a negative V2 IL', () => {
    const above = compareV2V3IL(4, 0.5, 2);
    expect(above.v3IL).toBe(0);
    expect(above.reduction).toBeCloseTo(-1, 12);

    const below = compareV2V3IL(0.25, 0.5, 2);
    expect(below.v3IL).toBe(0);
    expect(below.reduction).toBeCloseTo(-1, 12);
  });

  it('matches V2 IL at the middle of the range, with zero reduction', () => {
    const mid = compareV2V3IL(1.25, 0.5, 2);
    expect(mid.v3IL).toBeCloseTo(mid.v2IL, 12);
    expect(mid.reduction).toBeCloseTo(0, 12);
  });

  it('guards the reduction when V2 IL is zero (price unchanged)', () => {
    const flat = compareV2V3IL(1, 0.5, 2);
    expect(flat.v2IL).toBeCloseTo(0, 12);
    expect(flat.v3IL).toBe(0);
    expect(flat.reduction).toBe(0);
  });

  it('returns zero V3 IL at the exact range boundaries', () => {
    expect(compareV2V3IL(0.5, 0.5, 2).v3IL).toBeCloseTo(0, 12);
    expect(compareV2V3IL(2, 0.5, 2).v3IL).toBeCloseTo(0, 12);
  });
});

describe('analyzeILRisk', () => {
  it('partitions probability across below / in-range / above', () => {
    const r = analyzeILRisk(80, 150, 100, 0.5);
    expect(r.probabilityBelow).toBeGreaterThan(0);
    expect(r.probabilityAbove).toBeGreaterThan(0);
    expect(r.probabilityInRange).toBeGreaterThan(0);
    expect(r.probabilityBelow + r.probabilityAbove + r.probabilityInRange).toBeCloseTo(1, 10);
    expect(r.probabilityBelow + r.probabilityAbove).toBeLessThan(1);
  });

  it('gives equal tail probabilities for a log-symmetric range', () => {
    const r = analyzeILRisk(100 / 1.2, 120, 100, 0.5);
    expect(r.probabilityBelow).toBeCloseTo(r.probabilityAbove, 12);
    expect(r.probabilityInRange).toBeCloseTo(1 - 2 * r.probabilityBelow, 12);
  });

  it('gives a wider range more in-range probability and fewer tail hits', () => {
    const narrow = analyzeILRisk(90, 110, 100, 0.5);
    const wide = analyzeILRisk(50, 200, 100, 0.5);
    expect(wide.probabilityInRange).toBeGreaterThan(narrow.probabilityInRange);
    expect(wide.probabilityBelow).toBeLessThan(narrow.probabilityBelow);
    expect(wide.probabilityAbove).toBeLessThan(narrow.probabilityAbove);
    expect(wide.maxIL).toBeGreaterThan(narrow.maxIL);
  });

  it('reduces in-range probability as volatility rises', () => {
    const low = analyzeILRisk(90, 110, 100, 0.2);
    const mid = analyzeILRisk(90, 110, 100, 0.5);
    const high = analyzeILRisk(90, 110, 100, 1.0);
    expect(low.probabilityInRange).toBeGreaterThan(mid.probabilityInRange);
    expect(mid.probabilityInRange).toBeGreaterThan(high.probabilityInRange);
  });

  it('computes maxIL from the larger log-distance to the bounds', () => {
    const r = analyzeILRisk(80, 150, 100, 0.5);
    const expected = Math.max(Math.abs(Math.log(0.8)), Math.abs(Math.log(1.5))) * 0.25;
    expect(r.maxIL).toBeCloseTo(expected, 12);
    expect(r.maxIL).toBeCloseTo(Math.log(1.5) * 0.25, 12);
  });

  it('computes expectedIL as in-range probability * maxIL * 0.5', () => {
    const r = analyzeILRisk(80, 150, 100, 0.5);
    expect(r.expectedIL).toBeCloseTo(r.probabilityInRange * r.maxIL * 0.5, 12);
  });
});
