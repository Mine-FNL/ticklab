import { describe, it, expect } from 'vitest';

import {
  calculatePnLScenarios,
  findOptimalRangeWidth,
  generateRangeWidthAnalysis,
  generateScenarioGrid,
  summarizeScenarios,
  type ScenarioParams,
  type ScenarioResult,
} from '../lib/scenarios';
import type { LPStrategy } from '../lib/lp-vs-hodl';
import {
  getPositionValueAtPrice,
  getTokenAmountsFromLiquidity,
  roundTickToFeeTier,
  tickToPrice,
  tickToSqrtPrice,
} from '../lib/lp-math';
import { estimateTimeInRange } from '../lib/fee-model';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const LOWER_TICK = -600;
const UPPER_TICK = 600;
const LIQUIDITY = 10n ** 42n;
const DECIMALS0 = 6;
const DECIMALS1 = 63;

const initialAmounts = getTokenAmountsFromLiquidity(
  tickToSqrtPrice(0),
  tickToSqrtPrice(LOWER_TICK),
  tickToSqrtPrice(UPPER_TICK),
  LIQUIDITY,
  false,
);
const token0Amount = Number(initialAmounts.amount0) / 10 ** DECIMALS0;
const token1Amount = Number(initialAmounts.amount1) / 10 ** DECIMALS1;

const position: LPStrategy = {
  token0Amount,
  token1Amount,
  liquidity: LIQUIDITY,
  entryPrice: 1,
  lowerTick: LOWER_TICK,
  upperTick: UPPER_TICK,
  decimals0: DECIMALS0,
  decimals1: DECIMALS1,
};

const entryPrice = 1;
const entryValue = token0Amount * entryPrice + token1Amount;

const baseParams: ScenarioParams = {
  priceLow: 0.5,
  priceHigh: 2,
  priceSteps: 3,
  volumeLow: 100_000,
  volumeBase: 200_000,
  volumeHigh: 300_000,
  horizonDays: [1, 7],
  rangeWidths: [0.1, 0.3],
};

function scenarioWithReturn(netReturn: number): ScenarioResult {
  return {
    price: 1,
    priceMovePercent: 0,
    lpValue: 0,
    hodlValue: 0,
    fees: 0,
    il: 0,
    netReturn,
    inRange: true,
  };
}

// ---------------------------------------------------------------------------
// generateScenarioGrid
// ---------------------------------------------------------------------------

describe('generateScenarioGrid', () => {
  it('builds a log-spaced price grid x 3 volumes x horizons matrix', () => {
    const grid = generateScenarioGrid(entryPrice, baseParams, position);

    // 3 prices * 3 volumes * 2 horizons; each price block holds 3*2 = 6 rows.
    expect(grid).toHaveLength(3 * 3 * 2);
    for (let i = 1; i < grid.length; i++) {
      expect(grid[i].price).toBeGreaterThanOrEqual(grid[i - 1].price);
    }

    const prices = [grid[0].price, grid[6].price, grid[12].price];
    expect(prices[0]).toBeCloseTo(0.5, 12);
    expect(prices[1]).toBeCloseTo(1, 12);
    expect(prices[2]).toBeCloseTo(2, 12);
    // Log-spaced between 0.5 and 2 with 3 steps -> each ratio is 4^(1/2) = 2.
    expect(prices[1] / prices[0]).toBeCloseTo(2, 10);
    expect(prices[2] / prices[1]).toBeCloseTo(2, 10);

    // priceMovePercent = multiplier - 1 for each price block.
    expect(grid[0].priceMovePercent).toBeCloseTo(-0.5, 12);
    expect(grid[6].priceMovePercent).toBeCloseTo(0, 12);
    expect(grid[12].priceMovePercent).toBeCloseTo(1, 12);
  });

  it('pays entryValue * feeRate/10 * days in fees while in range', () => {
    const grid = generateScenarioGrid(entryPrice, baseParams, position);
    const inRangeBlock = grid.slice(6, 12);

    // Volume slots are ordered [low, base, high] and horizons [1, 7].
    const horizonByIndex = [1, 7, 1, 7, 1, 7];
    inRangeBlock.forEach((row, idx) => {
      const days = horizonByIndex[idx];
      // estimateFees with liquidity = volume * 10 cancels volume out:
      // volume * 0.003 * (entryValue / (volume * 10)) * 1 * days
      // = entryValue * 0.0003 * days.
      expect(row.price).toBeCloseTo(1, 12);
      expect(row.inRange).toBe(true);
      expect(row.fees).toBeCloseTo(entryValue * 0.0003 * days, 6);
      expect(row.il).toBeCloseTo(0, 10);
      expect(row.hodlValue).toBeCloseTo(entryValue, 6);
      expect(row.lpValue).toBeCloseTo(entryValue + row.fees, 6);
      expect(row.netReturn).toBeCloseTo(0.0003 * days, 10);
    });
  });

  it('reports LP value from lp-math and positive IL below the range', () => {
    const grid = generateScenarioGrid(entryPrice, baseParams, position);
    const belowBlock = grid.slice(0, 6);
    const price = belowBlock[0].price;

    const tick = Math.round(Math.log(price) / Math.log(1.0001));
    const sqrtPrice = tickToSqrtPrice(tick);
    const { amount0, amount1 } = getTokenAmountsFromLiquidity(
      sqrtPrice,
      tickToSqrtPrice(LOWER_TICK),
      tickToSqrtPrice(UPPER_TICK),
      LIQUIDITY,
      false,
    );
    const expectedRaw = getPositionValueAtPrice(
      sqrtPrice,
      amount0,
      amount1,
      price,
      DECIMALS0,
      DECIMALS1,
    );
    const expectedHodl = token0Amount * price + token1Amount;

    for (const row of belowBlock) {
      expect(row.inRange).toBe(false);
      // price 0.5 lies far outside the derived +/-6% time-in-range band.
      expect(row.fees).toBe(0);
      expect(row.lpValue).toBeCloseTo(expectedRaw, 6);
      expect(row.hodlValue).toBeCloseTo(expectedHodl, 6);
      expect(row.il).toBeCloseTo(Math.max(0, expectedHodl - expectedRaw), 6);
      expect(row.il).toBeGreaterThan(0);
      expect(row.netReturn).toBeCloseTo((row.lpValue - entryValue) / entryValue, 10);
    }
  });

  it('keeps netReturn and IL relations consistent above the range', () => {
    const grid = generateScenarioGrid(entryPrice, baseParams, position);
    const aboveBlock = grid.slice(12, 18);

    for (const row of aboveBlock) {
      expect(row.inRange).toBe(false);
      expect(row.fees).toBe(0);
      expect(row.hodlValue).toBeCloseTo(token0Amount * row.price + token1Amount, 6);
      expect(row.il).toBeCloseTo(Math.max(0, row.hodlValue - row.lpValue), 6);
      expect(row.netReturn).toBeCloseTo((row.lpValue - entryValue) / entryValue, 10);
    }
  });

  it('returns an empty grid when there are no horizons to test', () => {
    const grid = generateScenarioGrid(entryPrice, { ...baseParams, horizonDays: [] }, position);
    expect(grid).toEqual([]);
  });

  it('treats a zero low-volume scenario as zero fees (empty liquidity guard)', () => {
    const params: ScenarioParams = {
      ...baseParams,
      priceLow: 1,
      priceHigh: 1,
      priceSteps: 3,
      volumeLow: 0,
      horizonDays: [1],
    };
    const grid = generateScenarioGrid(entryPrice, params, position);

    expect(grid).toHaveLength(3 * 3 * 1);
    // Each price block orders volumes low (0), base, high.
    expect(grid[0].fees).toBe(0);
    expect(grid[1].fees).toBeCloseTo(entryValue * 0.0003, 6);
    expect(grid[2].fees).toBeCloseTo(entryValue * 0.0003, 6);
    expect(grid[0].netReturn).toBeCloseTo((grid[0].lpValue - entryValue) / entryValue, 10);
  });

  it('falls back to 50% time-in-range when the price bounds are degenerate', () => {
    // lowerTick == upperTick -> derived lowerPrice === upperPrice, which makes
    // estimateTimeInRange throw; the helper catches it and returns 0.5.
    const degenerate: LPStrategy = { ...position, lowerTick: 0, upperTick: 0 };
    const params: ScenarioParams = {
      ...baseParams,
      priceLow: 1.1,
      priceHigh: 1.2,
      priceSteps: 2,
      horizonDays: [1],
    };
    const grid = generateScenarioGrid(entryPrice, params, degenerate);

    expect(grid).toHaveLength(2 * 3 * 1);
    for (const row of grid) {
      expect(row.inRange).toBe(false);
      // volume * 0.003 * (entryValue / (volume * 10)) * 0.5 * 1
      expect(row.fees).toBeCloseTo(entryValue * 0.00015, 6);
      expect(row.fees).toBeGreaterThan(0);
    }
  });
});

// ---------------------------------------------------------------------------
// generateRangeWidthAnalysis
// ---------------------------------------------------------------------------

describe('generateRangeWidthAnalysis', () => {
  it('derives fee-tier-rounded ticks and generates scenarios for each width', () => {
    const analysis = generateRangeWidthAnalysis(entryPrice, baseParams, position, 0.03);

    expect(analysis).toHaveLength(baseParams.rangeWidths.length);
    expect(analysis.map((a) => a.rangeWidth)).toEqual([0.1, 0.3]);

    // width 0.1: tickDelta = round(ln(1.1)/ln(1.0001)) = 953, half = 476.5,
    // rounded to nearest 60-tick spacing -> +/-480.
    expect(analysis[0].lowerTick).toBe(-480);
    expect(analysis[0].upperTick).toBe(480);
    // width 0.3: tickDelta = 2624, half = 1312 -> nearest 60-tick -> +/-1320.
    expect(analysis[1].lowerTick).toBe(-1320);
    expect(analysis[1].upperTick).toBe(1320);

    // Wider width widens the tick range.
    expect(analysis[1].lowerTick).toBeLessThan(analysis[0].lowerTick);
    expect(analysis[1].upperTick).toBeGreaterThan(analysis[0].upperTick);

    for (const row of analysis) {
      expect(row.scenarios).toHaveLength(3 * 3 * 2);
    }
  });

  it('computes expectedReturn and sharpeRatio from the generated returns', () => {
    const analysis = generateRangeWidthAnalysis(entryPrice, baseParams, position, 0.03);

    for (const row of analysis) {
      const returns = row.scenarios.map((s) => s.netReturn);
      const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
      const variance =
        returns.reduce((sum, r) => sum + (r - mean) ** 2, 0) / returns.length;
      const stdDev = Math.sqrt(variance);

      expect(row.expectedReturn).toBeCloseTo(mean, 8);
      expect(row.sharpeRatio).toBeCloseTo(stdDev > 0 ? mean / stdDev : 0, 8);
    }
  });

  it('returns a zero Sharpe ratio when every scenario has the same return', () => {
    const params: ScenarioParams = {
      ...baseParams,
      priceLow: 1,
      priceHigh: 1,
      priceSteps: 3,
      horizonDays: [1],
      rangeWidths: [0.1],
    };
    const analysis = generateRangeWidthAnalysis(entryPrice, params, position);

    expect(analysis).toHaveLength(1);
    const row = analysis[0];
    expect(row.scenarios).toHaveLength(3 * 3 * 1);
    for (const scenario of row.scenarios) {
      expect(scenario.netReturn).toBeCloseTo(row.expectedReturn, 12);
    }
    expect(row.expectedReturn).toBeCloseTo(row.scenarios[0].netReturn, 12);
    expect(row.sharpeRatio).toBe(0);
  });

  it('defaults targetVolatility to 0.03', () => {
    const withDefault = generateRangeWidthAnalysis(entryPrice, baseParams, position);
    const explicit = generateRangeWidthAnalysis(entryPrice, baseParams, position, 0.03);
    expect(withDefault).toEqual(explicit);
  });
});

// ---------------------------------------------------------------------------
// findOptimalRangeWidth
// ---------------------------------------------------------------------------

describe('findOptimalRangeWidth', () => {
  it('returns the tick range matching the target when the tolerance is hit', () => {
    // The binary search starts at midWidth = (0.001 + 1.0) / 2 = 0.5005.
    const midWidth = (0.001 + 1.0) / 2;
    const tickDelta = Math.round(Math.log(1 + midWidth) / Math.log(1.0001));
    const expectedLower = roundTickToFeeTier(-tickDelta / 2, 3000);
    const expectedUpper = roundTickToFeeTier(tickDelta / 2, 3000);
    // tickDelta = 4058, half = 2029 -> nearest 60-tick multiple = 2040.
    expect(expectedLower).toBe(-2040);
    expect(expectedUpper).toBe(2040);

    const target = estimateTimeInRange(
      entryPrice,
      tickToPrice(expectedLower),
      tickToPrice(expectedUpper),
      0.03,
      30,
    );
    const out = findOptimalRangeWidth(entryPrice, 0.03, target, 30);

    expect(out.width).toBeCloseTo(midWidth, 12);
    expect(out.lowerTick).toBe(-2040);
    expect(out.upperTick).toBe(2040);
    expect(out.expectedInRangePct).toBeCloseTo(target, 12);
  });

  it('returns a self-consistent fallback range after the search runs out', () => {
    const out = findOptimalRangeWidth(entryPrice, 0.03, 0.5, 30);

    expect(Number.isFinite(out.width)).toBe(true);
    expect(out.width).toBeGreaterThanOrEqual(0.001);
    expect(out.width).toBeLessThanOrEqual(1);
    expect(out.lowerTick).toBeLessThan(out.upperTick);
    expect(out.lowerTick).toBeLessThan(0);
    expect(out.upperTick).toBeGreaterThan(0);

    // Ticks are derived from the range width using 60-tick (fee 3000) spacing.
    const tickDelta = Math.round(Math.log(1 + out.width) / Math.log(1.0001));
    expect(out.lowerTick).toBe(roundTickToFeeTier(-tickDelta / 2, 3000));
    expect(out.upperTick).toBe(roundTickToFeeTier(tickDelta / 2, 3000));

    // Reported probability matches the returned tick bounds.
    const recomputed = estimateTimeInRange(
      entryPrice,
      tickToPrice(out.lowerTick),
      tickToPrice(out.upperTick),
      0.03,
      30,
    );
    expect(out.expectedInRangePct).toBeCloseTo(recomputed, 12);
    expect(out.expectedInRangePct).toBeGreaterThan(0);
    expect(out.expectedInRangePct).toBeLessThanOrEqual(1);
  });

  it('defaults days to 30', () => {
    expect(findOptimalRangeWidth(entryPrice, 0.03, 0.5)).toEqual(
      findOptimalRangeWidth(entryPrice, 0.03, 0.5, 30),
    );
  });
});

// ---------------------------------------------------------------------------
// calculatePnLScenarios
// ---------------------------------------------------------------------------

describe('calculatePnLScenarios', () => {
  const volume24h = 1_000_000;
  const poolLiquidity = 10_000_000;
  const daysHeld = 10;

  function checkRelations(
    scenario: { price: number; lpValue: number; hodlValue: number; fees: number; il: number; net: number },
    pos: LPStrategy,
    entry: number,
  ): void {
    const entryVal = pos.token0Amount * entry + pos.token1Amount;
    const hodl = pos.token0Amount * scenario.price + pos.token1Amount;
    expect(scenario.hodlValue).toBeCloseTo(hodl, 6);
    expect(scenario.il).toBeCloseTo(Math.max(0, hodl - (scenario.lpValue - scenario.fees)), 6);
    expect(scenario.net).toBeCloseTo(scenario.lpValue - entryVal, 6);
  }

  it('builds best/base/worst scenarios at ±50% price and scales fees', () => {
    const out = calculatePnLScenarios(position, 1, 1, daysHeld, volume24h, poolLiquidity);

    expect(out.best.price).toBe(1.5);
    expect(out.base.price).toBe(1);
    expect(out.worst.price).toBe(0.5);

    // base is in range: fees = volume * 0.003 * (entryValue / pool) * days.
    const expectedBaseFees =
      volume24h * 0.003 * (entryValue / poolLiquidity) * daysHeld;
    expect(out.base.fees).toBeCloseTo(expectedBaseFees, 6);
    expect(out.base.fees).toBeCloseTo(entryValue * 0.003, 6);
    expect(out.base.il).toBeCloseTo(0, 10);
    expect(out.base.net).toBeCloseTo(out.base.fees, 6);

    // 1.5x and 0.5x both sit outside the ±6% range -> zero time-in-range fee.
    expect(out.best.fees).toBeCloseTo(0, 10);
    expect(out.worst.fees).toBeCloseTo(0, 10);

    checkRelations(out.best, position, 1);
    checkRelations(out.base, position, 1);
    checkRelations(out.worst, position, 1);
    expect(out.worst.il).toBeGreaterThan(0);
  });

  it('scales best/worst fees by 1.3x and 0.5x when all scenarios are in range', () => {
    const wideTicks = 12000;
    const wideAmounts = getTokenAmountsFromLiquidity(
      tickToSqrtPrice(0),
      tickToSqrtPrice(-wideTicks),
      tickToSqrtPrice(wideTicks),
      LIQUIDITY,
      false,
    );
    const widePosition: LPStrategy = {
      ...position,
      token0Amount: Number(wideAmounts.amount0) / 10 ** DECIMALS0,
      token1Amount: Number(wideAmounts.amount1) / 10 ** DECIMALS1,
      lowerTick: -wideTicks,
      upperTick: wideTicks,
    };
    const wideEntry = widePosition.token0Amount + widePosition.token1Amount;

    const out = calculatePnLScenarios(widePosition, 1, 1, daysHeld, volume24h, poolLiquidity);

    expect(out.base.fees).toBeCloseTo(wideEntry * 0.003, 6);
    expect(out.best.fees).toBeCloseTo(out.base.fees * 1.3, 6);
    expect(out.worst.fees).toBeCloseTo(out.base.fees * 0.5, 6);

    checkRelations(out.best, widePosition, 1);
    checkRelations(out.base, widePosition, 1);
    checkRelations(out.worst, widePosition, 1);
  });

  it('charges no fees when the pool has zero liquidity', () => {
    const out = calculatePnLScenarios(position, 1, 1, daysHeld, volume24h, 0);

    expect(out.best.fees).toBe(0);
    expect(out.base.fees).toBe(0);
    expect(out.worst.fees).toBe(0);
    checkRelations(out.best, position, 1);
    checkRelations(out.base, position, 1);
    checkRelations(out.worst, position, 1);
  });
});

// ---------------------------------------------------------------------------
// summarizeScenarios
// ---------------------------------------------------------------------------

describe('summarizeScenarios', () => {
  it('returns all zeros for an empty scenario list', () => {
    expect(summarizeScenarios([])).toEqual({
      medianReturn: 0,
      bestReturn: 0,
      worstReturn: 0,
      breakEvenProbability: 0,
      var95: 0,
    });
  });

  it('sorts returns and reports order statistics and break-even probability', () => {
    // Unsorted input; sorted -> [-0.2, -0.1, 0, 0.05, 0.1, 0.5].
    const scenarios = [0.5, -0.1, 0.05, -0.2, 0.1, 0].map(scenarioWithReturn);
    const summary = summarizeScenarios(scenarios);

    // median index = floor(6 / 2) = 3 -> 0.05
    expect(summary.medianReturn).toBeCloseTo(0.05, 12);
    expect(summary.bestReturn).toBeCloseTo(0.5, 12);
    expect(summary.worstReturn).toBeCloseTo(-0.2, 12);
    // 5th percentile index = floor(6 * 0.05) = 0 -> worst return.
    expect(summary.var95).toBeCloseTo(-0.2, 12);
    // Positive returns: 0.05, 0.1, 0.5 -> 3 / 6 (zero is not break-even).
    expect(summary.breakEvenProbability).toBeCloseTo(3 / 6, 12);
  });

  it('treats exactly zero return as not breaking even', () => {
    const summary = summarizeScenarios([0, -0.1, 0.2].map(scenarioWithReturn));

    // Sorted [-0.1, 0, 0.2]: median index floor(3/2) = 1 -> 0.
    expect(summary.medianReturn).toBe(0);
    expect(summary.worstReturn).toBeCloseTo(-0.1, 12);
    expect(summary.bestReturn).toBeCloseTo(0.2, 12);
    expect(summary.var95).toBeCloseTo(-0.1, 12);
    expect(summary.breakEvenProbability).toBeCloseTo(1 / 3, 12);
  });

  it('indexes the 5th percentile at floor(n * 0.05)', () => {
    // 20 returns from -0.20 to -0.01; all negative.
    const returns = Array.from({ length: 20 }, (_, i) => -(20 - i) / 100);
    const summary = summarizeScenarios(returns.map(scenarioWithReturn));

    // floor(20 * 0.05) = 1 -> second worst return (-0.19).
    expect(summary.var95).toBeCloseTo(-0.19, 12);
    expect(summary.worstReturn).toBeCloseTo(-0.2, 12);
    // median index floor(20 / 2) = 10 -> -0.1 + ... value: sorted[i] = -(20-i)/100
    // index 10 -> -(20-10)/100 = -0.10.
    expect(summary.medianReturn).toBeCloseTo(-0.1, 12);
    expect(summary.breakEvenProbability).toBe(0);
  });
});
