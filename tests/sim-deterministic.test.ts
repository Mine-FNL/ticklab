/**
 * Deterministic scenario simulation tests (lib/simulation/deterministic.ts).
 *
 * The engine is fully deterministic; assertions focus on grid construction,
 * fee/gas accounting, IL direction, break-even interpolation and stats helpers.
 */

import { describe, it, expect } from 'vitest';
import {
  runDeterministicScenario,
  findBreakEvenPrice,
  findMaxProfitScenario,
  findMaxLossScenario,
  calculateScenarioStats,
  compareStrategies,
  formatScenariosForChart,
  generateRiskRewardSummary,
  type DeterministicScenarioParams,
  type ScenarioPoint,
} from '../lib/simulation/deterministic';

const baseParams: DeterministicScenarioParams = {
  entryPrice: 2000,
  token0Decimals: 18,
  token1Decimals: 6,
  lowerPrice: 1800,
  upperPrice: 2400,
  depositAmount: 10000,
  depositToken: 'usd',
  dailyVolumeUSD: 1_000_000,
  feeTier: 500,
  liquidityShare: 0.02,
  horizonDays: 30,
  gasCostGwei: 20,
  rebalanceCount: 0,
};

const baseNoRange: Omit<DeterministicScenarioParams, 'lowerPrice' | 'upperPrice'> = {
  entryPrice: baseParams.entryPrice,
  token0Decimals: baseParams.token0Decimals,
  token1Decimals: baseParams.token1Decimals,
  depositAmount: baseParams.depositAmount,
  depositToken: baseParams.depositToken,
  dailyVolumeUSD: baseParams.dailyVolumeUSD,
  feeTier: baseParams.feeTier,
  liquidityShare: baseParams.liquidityShare,
  horizonDays: baseParams.horizonDays,
  gasCostGwei: baseParams.gasCostGwei,
  rebalanceCount: baseParams.rebalanceCount,
};

function point(overrides: Partial<ScenarioPoint> = {}): ScenarioPoint {
  return {
    exitPrice: 100,
    priceChangePercent: 0,
    lpValue: 0,
    hodlValue: 0,
    feesEarned: 0,
    gasCosts: 0,
    netReturn: 0,
    excessReturnVsHODL: 0,
    divergenceLoss: 0,
    token0Amount: 0,
    token1Amount: 0,
    inRange: true,
    ...overrides,
  };
}

describe('runDeterministicScenario', () => {
  // With min=1000 max=4000 and 5 log steps the grid is 1000, 1414.2, 2000,
  // 2828.4, 4000 — the middle point lands exactly on the 2000 entry price.
  const scenarios = runDeterministicScenario(baseParams, { min: 1000, max: 4000, steps: 5 });

  it('builds a log-spaced grid of the requested length', () => {
    expect(scenarios).toHaveLength(5);
    expect(scenarios[0].exitPrice).toBeCloseTo(1000, 8);
    expect(scenarios[4].exitPrice).toBeCloseTo(4000, 8);

    const ratio = Math.pow(4, 1 / 4);
    for (let i = 1; i < scenarios.length; i++) {
      expect(scenarios[i].exitPrice / scenarios[i - 1].exitPrice).toBeCloseTo(ratio, 10);
    }
  });

  it('derives price change, net return and excess return consistently', () => {
    for (const s of scenarios) {
      expect(s.priceChangePercent).toBeCloseTo((s.exitPrice - 2000) / 2000, 12);
      expect(s.gasCosts).toBe(0);
      expect(s.netReturn).toBeCloseTo(s.lpValue + s.feesEarned - 10000, 6);
      expect(s.excessReturnVsHODL).toBeCloseTo(s.netReturn - (s.hodlValue - 10000), 6);
    }
  });

  it('accrues fees only when the exit price is in range', () => {
    expect(scenarios.map((s) => s.inRange)).toEqual([false, false, true, false, false]);
    expect(scenarios[2].feesEarned).toBeGreaterThan(0);
    expect(scenarios[0].feesEarned).toBe(0);
    expect(scenarios[1].feesEarned).toBe(0);
    expect(scenarios[3].feesEarned).toBe(0);
    expect(scenarios[4].feesEarned).toBe(0);
  });

  it('models token composition and divergence loss outside the range', () => {
    // Below range: all token0, LP value falls short of HODL.
    expect(scenarios[0].token1Amount).toBe(0);
    expect(scenarios[0].token0Amount).toBeGreaterThan(0);
    expect(scenarios[0].divergenceLoss).toBeGreaterThan(0);

    // Above range: all token1 and value stays constant once fully converted.
    expect(scenarios[3].token0Amount).toBe(0);
    expect(scenarios[3].token1Amount).toBeGreaterThan(0);
    expect(scenarios[3].lpValue).toBeCloseTo(scenarios[4].lpValue, 6);
    expect(scenarios[3].divergenceLoss).toBeGreaterThan(0);

    // Midpoint (in range at entry) holds both tokens.
    expect(scenarios[2].token0Amount).toBeGreaterThan(0);
    expect(scenarios[2].token1Amount).toBeGreaterThan(0);
  });

  it('charges gas per rebalance (250k gas * 20 gwei * $3000 ETH * 2)', () => {
    const withGas = runDeterministicScenario(
      { ...baseParams, rebalanceCount: 2 },
      { min: 1000, max: 4000, steps: 5 }
    );
    const expectedGasPerRebalance = (20 * 250000 / 1e9) * 3000;
    const expectedTotalGas = expectedGasPerRebalance * 2;
    expect(expectedTotalGas).toBeCloseTo(30, 10);

    for (const s of withGas) {
      expect(s.gasCosts).toBeCloseTo(expectedTotalGas, 10);
      expect(s.netReturn).toBeCloseTo(
        s.lpValue + s.feesEarned - expectedTotalGas - 10000,
        6
      );
    }
  });
});

describe('findBreakEvenPrice', () => {
  it('interpolates linearly at a symmetric sign change', () => {
    const scenarios = [
      point({ exitPrice: 100, netReturn: -100 }),
      point({ exitPrice: 200, netReturn: 100 }),
    ];
    expect(findBreakEvenPrice(scenarios)).toBeCloseTo(150, 10);
  });

  it('interpolates according to return magnitudes', () => {
    const scenarios = [
      point({ exitPrice: 100, netReturn: -25 }),
      point({ exitPrice: 200, netReturn: 75 }),
    ];
    expect(findBreakEvenPrice(scenarios)).toBeCloseTo(125, 10);
  });

  it('handles descending sign changes and exact zeros at a point', () => {
    expect(
      findBreakEvenPrice([
        point({ exitPrice: 100, netReturn: 100 }),
        point({ exitPrice: 200, netReturn: -100 }),
      ])
    ).toBeCloseTo(150, 10);

    expect(
      findBreakEvenPrice([
        point({ exitPrice: 100, netReturn: 0 }),
        point({ exitPrice: 200, netReturn: 100 }),
      ])
    ).toBeCloseTo(100, 10);
  });

  it('returns null when there is no sign change or too few points', () => {
    expect(
      findBreakEvenPrice([
        point({ exitPrice: 100, netReturn: -50 }),
        point({ exitPrice: 200, netReturn: -10 }),
      ])
    ).toBeNull();
    expect(findBreakEvenPrice([])).toBeNull();
    expect(findBreakEvenPrice([point({ netReturn: 1 })])).toBeNull();
  });
});

describe('findMaxProfitScenario / findMaxLossScenario', () => {
  const scenarios = [
    point({ exitPrice: 100, netReturn: 10 }),
    point({ exitPrice: 200, netReturn: -5 }),
    point({ exitPrice: 300, netReturn: 20 }),
    point({ exitPrice: 400, netReturn: 0 }),
  ];

  it('selects the scenario with the maximum net return', () => {
    expect(findMaxProfitScenario(scenarios)?.exitPrice).toBe(300);
  });

  it('selects the scenario with the minimum net return', () => {
    expect(findMaxLossScenario(scenarios)?.exitPrice).toBe(200);
  });

  it('returns null for an empty scenario list', () => {
    expect(findMaxProfitScenario([])).toBeNull();
    expect(findMaxLossScenario([])).toBeNull();
  });
});

describe('calculateScenarioStats', () => {
  it('returns zeroed stats for an empty scenario list', () => {
    expect(calculateScenarioStats([])).toEqual({
      meanReturn: 0,
      medianReturn: 0,
      maxReturn: 0,
      minReturn: 0,
      stdDev: 0,
      sharpeRatio: 0,
      percentiles: {},
    });
  });

  it('computes mean, even-length median, population stdDev and sharpe', () => {
    const values = [1, 2, 3, 4];
    const stats = calculateScenarioStats(values.map((v) => point({ netReturn: v })));
    const mean = (1 + 2 + 3 + 4) / 4;
    const variance = values.reduce((s, v) => s + (v - mean) ** 2, 0) / values.length;
    const stdDev = Math.sqrt(variance);

    expect(stats.meanReturn).toBeCloseTo(mean, 12);
    expect(stats.medianReturn).toBeCloseTo(2.5, 12);
    expect(stats.maxReturn).toBe(4);
    expect(stats.minReturn).toBe(1);
    expect(stats.stdDev).toBeCloseTo(stdDev, 12);
    expect(stats.sharpeRatio).toBeCloseTo(mean / stdDev, 12);
    expect(stats.percentiles).toEqual({ 5: 1, 10: 1, 25: 1, 50: 2, 75: 3, 90: 3, 95: 3 });
  });

  it('uses the middle element for an odd-length median', () => {
    const stats = calculateScenarioStats(
      [1, 2, 100].map((v) => point({ netReturn: v }))
    );
    expect(stats.medianReturn).toBe(2);
    expect(stats.meanReturn).toBeCloseTo(103 / 3, 12);
  });

  it('reports zero sharpe when all returns are identical', () => {
    const stats = calculateScenarioStats(
      [5, 5, 5].map((v) => point({ netReturn: v }))
    );
    expect(stats.stdDev).toBe(0);
    expect(stats.sharpeRatio).toBe(0);
    expect(stats.medianReturn).toBe(5);
    expect(Object.keys(stats.percentiles).map(Number)).toEqual([5, 10, 25, 50, 75, 90, 95]);
  });
});

describe('compareStrategies', () => {
  it('runs each strategy and attaches stats / extrema', () => {
    const comparisons = compareStrategies(
      baseNoRange,
      [
        { name: 'narrow', lowerPrice: 1900, upperPrice: 2100 },
        { name: 'wide', lowerPrice: 1500, upperPrice: 2500 },
      ],
      { min: 1950, max: 2050, steps: 5 }
    );

    expect(comparisons).toHaveLength(2);
    expect(comparisons.map((c) => c.name)).toEqual(['narrow', 'wide']);

    for (const c of comparisons) {
      expect(c.scenarios).toHaveLength(5);
      expect(c.stats).toEqual(calculateScenarioStats(c.scenarios));
      expect(c.maxProfit).not.toBeNull();
      expect(c.maxLoss).not.toBeNull();
      if (c.maxProfit && c.maxLoss) {
        expect(c.maxProfit.netReturn).toBeGreaterThanOrEqual(c.maxLoss.netReturn);
      }
      expect(c.breakEvenPrice === null || Number.isFinite(c.breakEvenPrice)).toBe(true);
    }
  });
});

describe('formatScenariosForChart', () => {
  it('formats percentage labels and aligned datasets', () => {
    const scenarios = [
      point({ priceChangePercent: 0.1, lpValue: 110, hodlValue: 105, netReturn: 5, feesEarned: 2 }),
      point({ priceChangePercent: -0.25, lpValue: 90, hodlValue: 95, netReturn: -5, feesEarned: 1 }),
      point({ priceChangePercent: 0, lpValue: 100, hodlValue: 100, netReturn: 0, feesEarned: 0 }),
    ];
    const chart = formatScenariosForChart(scenarios);

    expect(chart.labels).toEqual(['10.0%', '-25.0%', '0.0%']);
    expect(chart.datasets.map((d) => d.label)).toEqual([
      'LP Value',
      'HODL Value',
      'Net Return',
      'Fees Earned',
    ]);
    expect(chart.datasets[0].data).toEqual([110, 90, 100]);
    expect(chart.datasets[1].data).toEqual([105, 95, 100]);
    expect(chart.datasets[2].data).toEqual([5, -5, 0]);
    expect(chart.datasets[3].data).toEqual([2, 1, 0]);
  });
});

describe('generateRiskRewardSummary', () => {
  it('summarises upside, downside, ratio and probability of profit', () => {
    const scenarios = [
      point({ netReturn: -50 }),
      point({ netReturn: 0 }),
      point({ netReturn: 100 }),
    ];
    const summary = generateRiskRewardSummary(scenarios);

    expect(summary.upsidePotential).toBe(100);
    expect(summary.downsideRisk).toBe(50);
    expect(summary.riskRewardRatio).toBeCloseTo(0.5, 12);
    // zero return is not counted as a profit
    expect(summary.probabilityOfProfit).toBeCloseTo(1 / 3, 12);
    expect(summary.expectedReturn).toBeCloseTo(50 / 3, 12);
  });

  it('reports infinite risk/reward when no scenario is profitable', () => {
    const summary = generateRiskRewardSummary([
      point({ netReturn: -20 }),
      point({ netReturn: -10 }),
    ]);
    expect(summary.upsidePotential).toBe(-10);
    expect(summary.downsideRisk).toBe(20);
    expect(summary.riskRewardRatio).toBe(Infinity);
    expect(summary.probabilityOfProfit).toBe(0);
    expect(summary.expectedReturn).toBe(-15);
  });

  it('handles an empty scenario list', () => {
    const summary = generateRiskRewardSummary([]);
    expect(summary).toEqual({
      upsidePotential: 0,
      downsideRisk: 0,
      riskRewardRatio: Infinity,
      probabilityOfProfit: 0,
      expectedReturn: 0,
    });
  });
});
