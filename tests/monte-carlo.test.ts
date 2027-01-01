/**
 * Monte Carlo LP engine tests (lib/monte-carlo.ts).
 *
 * runMonteCarlo is async and stochastic; Math.random is stubbed with a fixed
 * value or a small deterministic LCG so paths and statistics are reproducible.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { runMonteCarlo, type MonteCarloParams } from '../lib/monte-carlo';

const CONST_RANDOM = 0.5;
const Z_CONST = Math.sqrt(-2 * Math.log(CONST_RANDOM)) * Math.cos(2 * Math.PI * CONST_RANDOM);

function stubConstantRandom(value = CONST_RANDOM) {
  return vi.spyOn(Math, 'random').mockReturnValue(value);
}

function stubSeededRandom(seed: number) {
  let state = seed;
  return vi.spyOn(Math, 'random').mockImplementation(() => {
    state = (state * 48271) % 2147483647;
    return state / 2147483647;
  });
}

/**
 * Mirror of the arithmetic step used by generatePricePath for the constant
 * stub value (including the 1%-of-start floor).
 */
function expectedPricePath(
  startPrice: number,
  days: number,
  volatility: number,
  drift: number,
  meanReversion = 0,
  targetPrice = startPrice
): number[] {
  const prices = [startPrice];
  for (let d = 1; d < days; d++) {
    const prev = prices[d - 1];
    const next =
      prev +
      drift * prev +
      Z_CONST * volatility * prev +
      meanReversion * (targetPrice - prev);
    prices.push(Math.max(next, startPrice * 0.01));
  }
  return prices;
}

const baseParams: MonteCarloParams = {
  entryPrice: 1000,
  lowerTick: -100000,
  upperTick: 100000,
  depositUSD: 10000,
  feeTier: 3000,
  liquidity: 1_000_000,
  simulations: 5,
  days: 3,
  dailyVolume: 500_000,
  volatilityDaily: 0.02,
  driftDaily: 0,
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('runMonteCarlo price paths and fees', () => {
  it('generates deterministic arithmetic paths and floors prices at 1% of entry', async () => {
    stubConstantRandom();
    const res = await runMonteCarlo(baseParams);
    const expected = expectedPricePath(1000, 3, 0.02, 0, 0, 1000);

    expect(res.paths).toHaveLength(5);
    for (const p of res.paths) {
      expect(p.finalPrice).toBeCloseTo(expected[2], 8);
      expect(p.priceMovePercent).toBeCloseTo(((expected[2] - 1000) / 1000) * 100, 8);
      expect(p.hodlReturn).toBeCloseTo(p.priceMovePercent, 12);
      expect(p.inRangePercent).toBe(1);
      expect(p.peakReturn).toBeGreaterThanOrEqual(p.troughReturn);
    }

    const floored = await runMonteCarlo({
      ...baseParams,
      volatilityDaily: 10,
      simulations: 2,
    });
    const floorPath = expectedPricePath(1000, 3, 10, 0, 0, 1000);
    expect(floorPath[1]).toBeCloseTo(10, 10);
    expect(floorPath[2]).toBeCloseTo(10, 10);
    for (const p of floored.paths) {
      expect(p.finalPrice).toBeCloseTo(10, 10);
    }
  });

  it('applies drift and mean-reversion components, defaulting targetPrice to entryPrice', async () => {
    stubConstantRandom();
    const driftRes = await runMonteCarlo({
      ...baseParams,
      volatilityDaily: 0,
      driftDaily: 0.05,
      simulations: 2,
    });
    // 1000 -> 1050 -> 1102.5
    expect(driftRes.paths[0].finalPrice).toBeCloseTo(1102.5, 8);
    expect(driftRes.paths[0].priceMovePercent).toBeCloseTo(10.25, 8);

    const mrRes = await runMonteCarlo({
      ...baseParams,
      volatilityDaily: 0,
      meanReversionStrength: 0.5,
      targetPrice: 200,
      simulations: 2,
    });
    // prev + 0.5*(200 - prev): 1000 -> 600 -> 400
    expect(mrRes.paths[0].finalPrice).toBeCloseTo(400, 8);

    const defaultTarget = await runMonteCarlo({
      ...baseParams,
      meanReversionStrength: 0.5,
      simulations: 1,
    });
    const expectedDefault = expectedPricePath(1000, 3, 0.02, 0, 0.5, 1000);
    expect(defaultTarget.paths[0].finalPrice).toBeCloseTo(expectedDefault[2], 8);
  });

  it('accrues fees only on in-range days and scales fees with liquidity', async () => {
    stubConstantRandom();
    const inRangeParams = { ...baseParams, days: 4 };
    const allIn = await runMonteCarlo({
      ...inRangeParams,
      lowerTick: -100000,
      upperTick: 100000,
    });
    const partial = await runMonteCarlo({
      ...inRangeParams,
      lowerTick: -300,
      upperTick: 100,
    });
    const doubledLiq = await runMonteCarlo({
      ...inRangeParams,
      liquidity: 2_000_000,
      lowerTick: -100000,
      upperTick: 100000,
    });
    const zeroVolume = await runMonteCarlo({
      ...inRangeParams,
      dailyVolume: 0,
      lowerTick: -100000,
      upperTick: 100000,
    });

    // Deterministic path ticks: 0, ~-238, ~-477, ~-715 -> 2 of 4 days inside [-300, 100].
    const path = expectedPricePath(1000, 4, 0.02, 0, 0, 1000);
    const ticks = path.map((price) => Math.log(price / 1000) / Math.log(1.0001));
    const inRangeDays = ticks.filter((t) => t >= -300 && t <= 100).length;
    expect(inRangeDays).toBe(2);

    expect(allIn.paths[0].inRangePercent).toBe(1);
    expect(partial.paths[0].inRangePercent).toBeCloseTo(inRangeDays / 4, 10);
    expect(allIn.paths[0].feesEarned).toBeGreaterThan(0);
    expect(partial.paths[0].feesEarned).toBeGreaterThan(0);
    expect(partial.paths[0].feesEarned).toBeCloseTo(
      allIn.paths[0].feesEarned * (inRangeDays / 4),
      8
    );
    expect(doubledLiq.paths[0].feesEarned).toBeCloseTo(allIn.paths[0].feesEarned / 2, 8);
    expect(zeroVolume.paths[0].feesEarned).toBe(0);
  });

  it('aggregates identical paths into summary statistics', async () => {
    stubConstantRandom();
    const res = await runMonteCarlo(baseParams);

    expect(res.paths).toHaveLength(5);
    expect(res.paths.map((p) => p.pathId)).toEqual([0, 1, 2, 3, 4]);
    const first = res.paths[0];
    for (const p of res.paths) {
      expect(p.finalPrice).toBeCloseTo(first.finalPrice, 12);
      expect(p.lpReturn).toBeCloseTo(first.lpReturn, 12);
      expect(p.hodlReturn).toBeCloseTo(first.hodlReturn, 12);
      expect(p.netReturn).toBeCloseTo(first.netReturn, 12);
      expect(p.inRangePercent).toBe(1);
    }

    expect(res.meanReturn).toBeCloseTo(first.lpReturn, 12);
    expect(res.stdDev).toBeCloseTo(0, 12);
    expect(res.sharpeRatio).toBe(0); // stdDev === 0 branch
    expect(res.medianReturn).toBeCloseTo(first.netReturn, 12);
    expect(res.p10).toBeCloseTo(first.netReturn, 12);
    expect(res.p25).toBeCloseTo(first.netReturn, 12);
    expect(res.p50).toBeCloseTo(first.netReturn, 12);
    expect(res.p75).toBeCloseTo(first.netReturn, 12);
    expect(res.p90).toBeCloseTo(first.netReturn, 12);

    const expectedProbProfit = first.lpReturn > 0 ? 1 : 0;
    expect(res.probProfit).toBe(expectedProbProfit);
    expect(res.lossPercent).toBe(first.lpReturn < 0 ? 100 : 0);
    expect(res.breakEvenPercent).toBe(first.lpReturn === 0 ? 100 : 0);
    expect(res.probBeatingHODL).toBeGreaterThanOrEqual(0);
    expect(res.probBeatingHODL).toBeLessThanOrEqual(1);
  });

  it('counts an LP loss as beating a larger HODL loss when price falls', async () => {
    stubConstantRandom();
    const res = await runMonteCarlo({
      ...baseParams,
      depositUSD: 1,
      volatilityDaily: 0,
      driftDaily: -0.1,
      simulations: 3,
      days: 3,
    });
    // 1000 -> 900 -> 810
    expect(res.paths[0].finalPrice).toBeCloseTo(810, 8);
    expect(res.paths[0].hodlReturn).toBeCloseTo(-19, 8);
    expect(res.paths[0].lpReturn).toBeCloseTo((Math.sqrt(0.81) - 1) * 100, 8);
    expect(res.paths[0].lpReturn).toBeGreaterThan(res.paths[0].hodlReturn);
    expect(res.probBeatingHODL).toBe(1);
  });

  it('exercises the positive-HODL comparison branch when price rises', async () => {
    stubConstantRandom();
    const res = await runMonteCarlo({
      ...baseParams,
      depositUSD: 1,
      volatilityDaily: 0,
      driftDaily: 0.05,
      simulations: 3,
      days: 3,
    });
    // 1000 -> 1050 -> 1102.5
    expect(res.paths[0].finalPrice).toBeCloseTo(1102.5, 8);
    expect(res.paths[0].hodlReturn).toBeGreaterThan(0);
    expect(res.paths[0].lpReturn).toBeCloseTo((Math.sqrt(1.1025) - 1) * 100, 8);
    expect(res.paths[0].lpReturn).toBeGreaterThan(0);
  });

  it('handles single-day paths and caps returned paths at 100', async () => {
    stubConstantRandom();
    const res = await runMonteCarlo({
      ...baseParams,
      simulations: 120,
      days: 1,
      lowerTick: 1, // excludes tick 0, so the entry price is out of range
      upperTick: 10,
    });
    expect(res.paths).toHaveLength(100);
    expect(res.paths[0].pathId).toBe(0);
    expect(res.paths[99].pathId).toBe(99);
    expect(res.paths[0].finalPrice).toBe(1000); // no random steps when days=1
    expect(res.paths[0].priceMovePercent).toBe(0);
    expect(res.paths[0].inRangePercent).toBe(0);
    expect(res.paths[0].feesEarned).toBe(0);
    expect(res.medianReturn).toBeCloseTo(res.paths[0].netReturn, 12);
  });

  it('computes mean, stdDev and percentiles from varied seeded paths', async () => {
    stubSeededRandom(42);
    const simulations = 10;
    const res = await runMonteCarlo({
      ...baseParams,
      simulations,
      days: 2,
    });
    expect(res.paths).toHaveLength(simulations);

    const lpReturns = res.paths.map((p) => p.lpReturn);
    const sortedByReturn = [...res.paths].sort((a, b) => a.netReturn - b.netReturn);
    // The module sorts returns ascending before computing mean/variance.
    const sortedReturns = [...lpReturns].sort((a, b) => a - b);
    const mean = sortedReturns.reduce((a, b) => a + b, 0) / simulations;
    const variance =
      sortedReturns.reduce((sum, r) => sum + (r - mean) ** 2, 0) / simulations;
    const stdDev = Math.sqrt(variance);
    expect(variance).toBeGreaterThan(0);

    expect(res.meanReturn).toBeCloseTo(mean, 10);
    expect(res.stdDev).toBeCloseTo(stdDev, 10);
    expect(res.sharpeRatio).toBeCloseTo(mean / stdDev, 10);
    expect(res.medianReturn).toBeCloseTo(
      sortedByReturn[Math.floor(simulations * 0.5)].netReturn,
      10
    );
    expect(res.p10).toBeCloseTo(
      sortedByReturn[Math.floor(simulations * 0.1)].netReturn,
      10
    );
    expect(res.p25).toBeCloseTo(
      sortedByReturn[Math.floor(simulations * 0.25)].netReturn,
      10
    );
    expect(res.p50).toBeCloseTo(res.medianReturn, 12);
    expect(res.p75).toBeCloseTo(
      sortedByReturn[Math.floor(simulations * 0.75)].netReturn,
      10
    );
    expect(res.p90).toBeCloseTo(
      sortedByReturn[Math.floor(simulations * 0.9)].netReturn,
      10
    );

    expect(res.probProfit).toBeCloseTo(
      lpReturns.filter((r) => r > 0).length / simulations,
      12
    );
    expect(res.lossPercent).toBeCloseTo(
      (lpReturns.filter((r) => r < 0).length / simulations) * 100,
      12
    );
    expect(res.breakEvenPercent).toBeCloseTo(
      (lpReturns.filter((r) => r === 0).length / simulations) * 100,
      12
    );
    expect(
      res.probProfit + res.lossPercent / 100 + res.breakEvenPercent / 100
    ).toBeCloseTo(1, 12);
  });
});
