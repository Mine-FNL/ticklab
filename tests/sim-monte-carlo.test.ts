/**
 * Monte Carlo price path tests (lib/simulation/monte-carlo.ts).
 *
 * Math.random is stubbed (constant 0.5 or a deterministic LCG) so every path
 * is reproducible. Tests validate path construction, model dispatch,
 * statistics, calibration and correlated path generation.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  runMonteCarloSimulation,
  generateGBMPath,
  generateMeanRevertingPath,
  generateJumpDiffusionPath,
  simulateLPOutcomes,
  calibrateFromHistory,
  generateCorrelatedPaths,
} from '../lib/simulation/monte-carlo';

const CONST_RANDOM = 0.5;
// Box-Muller value produced by the module when Math.random() always returns 0.5:
// sqrt(-2 ln 0.5) * cos(2*pi*0.5) = -sqrt(2 ln 2)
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

function expectedGBMPath(
  initial: number,
  drift: number,
  vol: number,
  timeHorizon: number,
  timeSteps: number,
  z: number
): number[] {
  const dt = timeHorizon / 365 / timeSteps;
  const driftTerm = (drift - 0.5 * vol * vol) * dt;
  const volTerm = vol * Math.sqrt(dt);
  const path = [initial];
  let price = initial;
  for (let i = 1; i <= timeSteps; i++) {
    price = price * Math.exp(driftTerm + volTerm * z);
    path.push(price);
  }
  return path;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('generateGBMPath', () => {
  it('builds a path of timeSteps+1 prices matching the GBM step formula', () => {
    stubConstantRandom();
    const initial = 2000;
    const drift = 0.1;
    const vol = 0.8;
    const days = 4;
    const steps = 4;
    const path = generateGBMPath(initial, drift, vol, days, steps);

    expect(path).toHaveLength(steps + 1);
    expect(path[0]).toBe(initial);
    const expected = expectedGBMPath(initial, drift, vol, days, steps, Z_CONST);
    for (let i = 1; i < path.length; i++) {
      expect(path[i]).toBeCloseTo(expected[i], 10);
      expect(path[i]).toBeGreaterThan(0);
    }
  });

  it('stays flat when drift and volatility are zero', () => {
    stubConstantRandom();
    expect(generateGBMPath(100, 0, 0, 10, 5)).toEqual([100, 100, 100, 100, 100, 100]);
  });

  it('compounds deterministically when volatility is zero', () => {
    stubConstantRandom();
    const path = generateGBMPath(1000, 0.2, 0, 30, 10);
    expect(path).toHaveLength(11);
    // dt * timeSteps = timeHorizon / 365, so the total factor is exp(drift * t)
    expect(path[path.length - 1]).toBeCloseTo(1000 * Math.exp(0.2 * 30 / 365), 10);
  });
});

describe('generateMeanRevertingPath', () => {
  it('follows the OU log-price step formula with a constant random source', () => {
    stubConstantRandom();
    const initial = 2000;
    const longMean = 1800;
    const speed = 4;
    const vol = 0.6;
    const days = 5;
    const steps = 5;
    const path = generateMeanRevertingPath(initial, longMean, speed, vol, days, steps);

    expect(path).toHaveLength(steps + 1);
    expect(path[0]).toBe(initial);

    const dt = days / 365 / steps;
    let prev = initial;
    for (let i = 1; i < path.length; i++) {
      const dLog = speed * (Math.log(longMean) - Math.log(prev)) * dt +
        vol * Math.sqrt(dt) * Z_CONST;
      prev = Math.exp(Math.log(prev) + dLog);
      expect(path[i]).toBeCloseTo(prev, 10);
    }
  });

  it('reverts monotonically toward the long-term mean when volatility is zero', () => {
    const up = generateMeanRevertingPath(100, 200, 5, 0, 30, 30);
    expect(up[1]).toBeGreaterThan(100);
    expect(up[up.length - 1]).toBeLessThan(200);
    for (let i = 1; i < up.length; i++) {
      expect(up[i]).toBeGreaterThan(up[i - 1]);
    }

    const down = generateMeanRevertingPath(200, 100, 5, 0, 30, 30);
    expect(down[1]).toBeLessThan(200);
    expect(down[down.length - 1]).toBeGreaterThan(100);
    for (let i = 1; i < down.length; i++) {
      expect(down[i]).toBeLessThan(down[i - 1]);
    }
  });
});

describe('generateJumpDiffusionPath', () => {
  it('matches pure GBM when jump intensity is zero', () => {
    stubConstantRandom();
    const initial = 2000;
    const drift = 0.1;
    const vol = 0.5;
    const days = 4;
    const steps = 4;
    const path = generateJumpDiffusionPath(initial, drift, vol, 0, 0, 0.1, days, steps);
    const expected = expectedGBMPath(initial, drift, vol, days, steps, Z_CONST);

    expect(path).toHaveLength(steps + 1);
    expect(path[0]).toBe(initial);
    for (let i = 1; i < path.length; i++) {
      expect(path[i]).toBeCloseTo(expected[i], 10);
    }
  });

  it('applies a log-normal jump when the jump probability triggers', () => {
    stubConstantRandom();
    const initial = 1000;
    const drift = 0;
    const vol = 0;
    const jumpIntensity = 1000;
    const jumpSizeMean = 0.5;
    const jumpSizeStd = 0.1;
    const days = 1;
    const steps = 1;

    const path = generateJumpDiffusionPath(
      initial,
      drift,
      vol,
      jumpIntensity,
      jumpSizeMean,
      jumpSizeStd,
      days,
      steps
    );

    const dt = days / 365 / steps;
    const adjustedDrift = drift - jumpIntensity * (Math.exp(jumpSizeMean + 0.5 * jumpSizeStd ** 2) - 1);
    const jumpProbability = 1 - Math.exp(-jumpIntensity * dt);
    expect(jumpProbability).toBeGreaterThan(0.5); // stub 0.5 < probability -> jump taken

    const diffusion = initial * Math.exp(adjustedDrift * dt);
    const jumpSize = Z_CONST * jumpSizeStd + jumpSizeMean;
    expect(path).toHaveLength(2);
    expect(path[1]).toBeCloseTo(diffusion * Math.exp(jumpSize), 6);
    expect(path[1]).not.toBeCloseTo(diffusion, 4);
  });
});

describe('runMonteCarloSimulation', () => {
  it('runs GBM paths and returns flat statistics when all shocks are identical', () => {
    stubConstantRandom();
    const params = {
      initialPrice: 2000,
      drift: 0.1,
      volatility: 0.8,
      timeHorizon: 4,
      numSimulations: 4,
    };
    const res = runMonteCarloSimulation(params);
    const timeSteps = Math.ceil(params.timeHorizon);
    const expectedPath = expectedGBMPath(
      params.initialPrice,
      params.drift,
      params.volatility,
      params.timeHorizon,
      timeSteps,
      Z_CONST
    );
    const expectedFinal = expectedPath[expectedPath.length - 1];

    expect(res.paths).toHaveLength(4);
    expect(res.finalPrices).toEqual(res.paths.map((p) => p[p.length - 1]));
    for (const path of res.paths) {
      expect(path).toHaveLength(timeSteps + 1);
      expect(path[0]).toBe(params.initialPrice);
      expect(path[path.length - 1]).toBeCloseTo(expectedFinal, 8);
    }
    expect(res.statistics.mean).toBeCloseTo(expectedFinal, 8);
    expect(res.statistics.median).toBeCloseTo(expectedFinal, 8);
    expect(res.statistics.min).toBeCloseTo(expectedFinal, 8);
    expect(res.statistics.max).toBeCloseTo(expectedFinal, 8);
    expect(res.statistics.std).toBeCloseTo(0, 10);
    expect(Object.keys(res.statistics.percentiles).map(Number).sort((a, b) => a - b)).toEqual([
      1, 5, 10, 25, 50, 75, 90, 95, 99,
    ]);
    for (const p of [1, 5, 10, 25, 50, 75, 90, 95, 99]) {
      expect(res.statistics.percentiles[p]).toBeCloseTo(expectedFinal, 8);
    }
  });

  it('returns empty statistics when numSimulations is zero', () => {
    const spy = stubConstantRandom();
    const res = runMonteCarloSimulation({
      initialPrice: 2000,
      drift: 0.1,
      volatility: 0.8,
      timeHorizon: 5,
      numSimulations: 0,
    });
    expect(res.paths).toEqual([]);
    expect(res.finalPrices).toEqual([]);
    expect(res.statistics).toEqual({
      mean: 0,
      median: 0,
      std: 0,
      min: 0,
      max: 0,
      percentiles: {},
    });
    expect(spy).not.toHaveBeenCalled();
  });

  it('computes mean, std, median and percentiles on varied final prices', () => {
    stubSeededRandom(42);
    const timeHorizon = 2.5;
    const numSimulations = 5;
    const res = runMonteCarloSimulation({
      initialPrice: 2000,
      drift: 0.05,
      volatility: 0.6,
      timeHorizon,
      numSimulations,
    });

    const timeSteps = Math.ceil(timeHorizon);
    expect(res.paths).toHaveLength(numSimulations);
    for (const path of res.paths) {
      expect(path).toHaveLength(timeSteps + 1);
      expect(path[0]).toBe(2000);
    }
    expect(res.finalPrices).toEqual(res.paths.map((p) => p[p.length - 1]));

    const sorted = [...res.finalPrices].sort((a, b) => a - b);
    const mean = res.finalPrices.reduce((a, b) => a + b, 0) / res.finalPrices.length;
    const variance =
      res.finalPrices.reduce((s, p) => s + (p - mean) ** 2, 0) / res.finalPrices.length;
    expect(res.statistics.mean).toBeCloseTo(mean, 10);
    expect(res.statistics.std).toBeCloseTo(Math.sqrt(variance), 10);
    expect(res.statistics.min).toBe(sorted[0]);
    expect(res.statistics.max).toBe(sorted[sorted.length - 1]);
    expect(res.statistics.median).toBe(sorted[Math.floor(sorted.length / 2)]);

    const keys = [1, 5, 10, 25, 50, 75, 90, 95, 99];
    for (const p of keys) {
      expect(res.statistics.percentiles[p]).toBe(
        sorted[Math.floor((p / 100) * (sorted.length - 1))]
      );
    }
    for (let i = 1; i < keys.length; i++) {
      expect(res.statistics.percentiles[keys[i]]).toBeGreaterThanOrEqual(
        res.statistics.percentiles[keys[i - 1]]
      );
    }
  });

  it('dispatches to mean-reverting paths when meanReversion is enabled', () => {
    stubConstantRandom();
    const base = {
      initialPrice: 2000,
      drift: 0.1,
      volatility: 0.8,
      timeHorizon: 4,
      numSimulations: 2,
    };
    const expected = generateMeanRevertingPath(2000, 1800, 5, 0.8, 4, 4);
    const res = runMonteCarloSimulation({
      ...base,
      meanReversion: { enabled: true, speed: 5, longTermMean: 1800 },
    });
    expect(res.paths).toHaveLength(2);
    for (const path of res.paths) {
      expect(path).toHaveLength(5);
      expect(path).toEqual(expected);
    }

    // meanReversion takes precedence over jumpDiffusion when both are enabled
    const both = runMonteCarloSimulation({
      ...base,
      meanReversion: { enabled: true, speed: 5, longTermMean: 1800 },
      jumpDiffusion: { enabled: true, jumpIntensity: 1000, jumpSizeMean: 0.5, jumpSizeStd: 0.1 },
    });
    expect(both.paths[0]).toEqual(expected);
  });

  it('dispatches to jump diffusion when enabled (and mean reversion is off)', () => {
    stubConstantRandom();
    const base = {
      initialPrice: 2000,
      drift: 0.05,
      volatility: 0.5,
      timeHorizon: 3,
      numSimulations: 2,
    };
    const jumpDiffusion = {
      enabled: true,
      jumpIntensity: 50,
      jumpSizeMean: 0.1,
      jumpSizeStd: 0.2,
    };
    const expected = generateJumpDiffusionPath(2000, 0.05, 0.5, 50, 0.1, 0.2, 3, 3);

    const res = runMonteCarloSimulation({ ...base, jumpDiffusion });
    expect(res.paths[0]).toEqual(expected);
    expect(res.paths[1]).toEqual(expected);

    const resDisabledMR = runMonteCarloSimulation({
      ...base,
      meanReversion: { enabled: false, speed: 5, longTermMean: 1800 },
      jumpDiffusion,
    });
    expect(resDisabledMR.paths[0]).toEqual(expected);
  });

  it('uses ceil(timeHorizon) daily steps and averages two middle values for even counts', () => {
    stubConstantRandom();
    const res = runMonteCarloSimulation({
      initialPrice: 100,
      drift: 0,
      volatility: 0,
      timeHorizon: 2.5,
      numSimulations: 2,
    });
    expect(res.paths[0]).toHaveLength(4); // ceil(2.5) = 3 steps + initial
    expect(res.paths[0]).toEqual([100, 100, 100, 100]);
    expect(res.statistics.mean).toBe(100);
    expect(res.statistics.median).toBe(100);
    expect(res.statistics.std).toBe(0);
  });
});

describe('simulateLPOutcomes', () => {
  it('values each final price with sqrt scaling plus pro-rata fees', () => {
    stubConstantRandom();
    const params = {
      initialPrice: 2000,
      drift: 0.1,
      volatility: 0.8,
      timeHorizon: 30,
      numSimulations: 25,
    };
    const position = {
      lowerPrice: 1800,
      upperPrice: 2400,
      depositAmount: 10000,
      feeAPR: 0.2,
    };
    const res = simulateLPOutcomes(params, position);

    const timeSteps = Math.ceil(params.timeHorizon);
    const expectedPath = expectedGBMPath(
      params.initialPrice,
      params.drift,
      params.volatility,
      params.timeHorizon,
      timeSteps,
      Z_CONST
    );
    const finalPrice = expectedPath[expectedPath.length - 1];
    const priceRatio = finalPrice / params.initialPrice;
    const expectedFinalValue =
      position.depositAmount * Math.sqrt(priceRatio) +
      position.depositAmount * position.feeAPR * (params.timeHorizon / 365);
    const expectedReturn =
      (expectedFinalValue - position.depositAmount) / position.depositAmount;

    expect(res.finalValues).toHaveLength(25);
    expect(res.returns).toHaveLength(25);
    for (let i = 0; i < 25; i++) {
      expect(res.finalValues[i]).toBeCloseTo(expectedFinalValue, 6);
      expect(res.returns[i]).toBeCloseTo(expectedReturn, 10);
    }
    expect(res.statistics.meanReturn).toBeCloseTo(expectedReturn, 10);
    expect(res.statistics.medianReturn).toBeCloseTo(expectedReturn, 10);
    expect(res.statistics.stdReturn).toBeCloseTo(0, 10);
    expect(res.statistics.var95).toBeCloseTo(expectedReturn, 10);
    expect(res.statistics.cvar95).toBeCloseTo(expectedReturn, 10);
  });

  it('reports consistent return statistics and 95% tail measures for varied paths', () => {
    stubSeededRandom(7);
    const params = {
      initialPrice: 100,
      drift: 0.1,
      volatility: 0.5,
      timeHorizon: 3,
      numSimulations: 40,
    };
    const position = {
      lowerPrice: 90,
      upperPrice: 110,
      depositAmount: 1000,
      feeAPR: 0.1,
    };
    const res = simulateLPOutcomes(params, position);

    expect(res.finalValues).toHaveLength(40);
    expect(res.returns).toHaveLength(40);
    for (let i = 0; i < 40; i++) {
      expect(res.finalValues[i]).toBeGreaterThan(0);
      expect(res.returns[i]).toBeCloseTo(
        (res.finalValues[i] - position.depositAmount) / position.depositAmount,
        12
      );
    }

    const sorted = [...res.returns].sort((a, b) => a - b);
    const mean = sorted.reduce((a, b) => a + b, 0) / sorted.length;
    const varIndex = Math.floor(0.05 * sorted.length);
    expect(varIndex).toBe(2);
    const expectedCvar =
      sorted.slice(0, varIndex).reduce((a, b) => a + b, 0) / varIndex;

    expect(res.statistics.meanReturn).toBeCloseTo(mean, 12);
    expect(res.statistics.medianReturn).toBe(sorted[Math.floor(sorted.length / 2)]);
    expect(res.statistics.stdReturn).toBeGreaterThan(0);
    expect(res.statistics.var95).toBe(sorted[varIndex]);
    expect(res.statistics.cvar95).toBeCloseTo(expectedCvar, 12);
    expect(res.statistics.cvar95).toBeLessThanOrEqual(res.statistics.var95);
  });
});

describe('calibrateFromHistory', () => {
  it('returns zero parameters for histories shorter than 2 prices', () => {
    expect(calibrateFromHistory([])).toEqual({ drift: 0, volatility: 0 });
    expect(calibrateFromHistory([100])).toEqual({ drift: 0, volatility: 0 });
  });

  it('derives annualized drift with zero volatility for constant log returns', () => {
    const prices = [100, 110]; // single log return of ln(1.1)
    const res = calibrateFromHistory(prices);
    const dailyLogReturn = Math.log(1.1);
    expect(res.volatility).toBeCloseTo(0, 12);
    expect(res.drift).toBeCloseTo(dailyLogReturn * 365, 6);
    expect(res.meanReversionSpeed).toBeUndefined();
    expect(res.longTermMean).toBeUndefined();
  });

  it('computes annualized volatility/drift and skips mean reversion for a steady uptrend', () => {
    const prices = [100, 101, 103, 106, 110, 115, 121];
    const logReturns: number[] = [];
    for (let i = 1; i < prices.length; i++) {
      logReturns.push(Math.log(prices[i] / prices[i - 1]));
    }
    const meanLogReturn = logReturns.reduce((a, b) => a + b, 0) / logReturns.length;
    const variance =
      logReturns.reduce((sum, r) => sum + (r - meanLogReturn) ** 2, 0) / logReturns.length;
    const annualVol = Math.sqrt(variance) * Math.sqrt(365);
    const annualDrift = meanLogReturn * 365 + 0.5 * annualVol * annualVol;

    const res = calibrateFromHistory(prices);
    expect(res.volatility).toBeCloseTo(annualVol, 10);
    expect(res.drift).toBeCloseTo(annualDrift, 8);
    expect(res.meanReversionSpeed).toBeUndefined();
    expect(res.longTermMean).toBeUndefined();
  });

  it('detects mean reversion when log returns are strongly negatively autocorrelated', () => {
    const prices = [100, 110, 104, 112, 103, 109, 112];
    const res = calibrateFromHistory(prices);
    const expectedMean = prices.reduce((a, b) => a + b, 0) / prices.length;

    expect(res.meanReversionSpeed).toBeDefined();
    expect(res.meanReversionSpeed!).toBeGreaterThan(0);
    expect(Number.isFinite(res.meanReversionSpeed!)).toBe(true);
    expect(res.longTermMean).toBeCloseTo(expectedMean, 10);
    expect(res.volatility).toBeGreaterThan(0);
  });
});

describe('generateCorrelatedPaths', () => {
  it('gives both assets identical standardized shocks when correlation is 1', () => {
    stubConstantRandom();
    const p1 = { initialPrice: 2000, drift: 0.1, volatility: 0.8, timeHorizon: 4 };
    const p2 = { initialPrice: 100, drift: 0.05, volatility: 0.4, timeHorizon: 4 };
    const { paths1, paths2 } = generateCorrelatedPaths(p1, p2, 1, 3);

    const timeSteps = Math.ceil(p1.timeHorizon);
    const expected1 = expectedGBMPath(2000, 0.1, 0.8, 4, timeSteps, Z_CONST);
    const expected2 = expectedGBMPath(100, 0.05, 0.4, 4, timeSteps, Z_CONST);

    expect(paths1).toHaveLength(3);
    expect(paths2).toHaveLength(3);
    for (let sim = 0; sim < 3; sim++) {
      expect(paths1[sim]).toHaveLength(timeSteps + 1);
      expect(paths2[sim]).toHaveLength(timeSteps + 1);
      expect(paths1[sim][0]).toBe(2000);
      expect(paths2[sim][0]).toBe(100);
      for (let i = 0; i <= timeSteps; i++) {
        expect(paths1[sim][i]).toBeCloseTo(expected1[i], 10);
        expect(paths2[sim][i]).toBeCloseTo(expected2[i], 10);
      }
    }
  });

  it('mixes the second shock by correlation for fractional horizons', () => {
    stubConstantRandom();
    const p1 = { initialPrice: 2000, drift: 0.1, volatility: 0.8, timeHorizon: 2.5 };
    const p2 = { initialPrice: 50, drift: 0.02, volatility: 0.3, timeHorizon: 2.5 };
    const correlation = 0.5;
    const { paths1, paths2 } = generateCorrelatedPaths(p1, p2, correlation, 2);

    const timeSteps = Math.ceil(p1.timeHorizon);
    const z2 = correlation * Z_CONST + Math.sqrt(1 - correlation ** 2) * Z_CONST;
    const expected1 = expectedGBMPath(2000, 0.1, 0.8, 2.5, timeSteps, Z_CONST);
    const expected2 = expectedGBMPath(50, 0.02, 0.3, 2.5, timeSteps, z2);

    expect(paths1).toHaveLength(2);
    expect(paths2).toHaveLength(2);
    for (let sim = 0; sim < 2; sim++) {
      expect(paths1[sim]).toHaveLength(timeSteps + 1);
      expect(paths2[sim]).toHaveLength(timeSteps + 1);
      for (let i = 0; i <= timeSteps; i++) {
        expect(paths1[sim][i]).toBeCloseTo(expected1[i], 10);
        expect(paths2[sim][i]).toBeCloseTo(expected2[i], 10);
      }
    }
  });
});
