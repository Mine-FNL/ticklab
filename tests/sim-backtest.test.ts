import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import {
  runBacktest,
  calculateMaxDrawdown,
  calculateSharpeRatio,
  compareBacktestStrategies,
  generateBacktestSummary,
  type BacktestParams,
  type BacktestResult,
  type PriceDataPoint,
} from '../lib/simulation/backtest';

const DAY = 86_400;
const T0 = 1_700_000_000;

function makeHistory(prices: number[], volumes: number | number[] = 1_000_000): PriceDataPoint[] {
  return prices.map((price, i) => ({
    timestamp: T0 + i * DAY,
    price,
    volumeUSD: Array.isArray(volumes) ? volumes[i] : volumes,
  }));
}

function makeParams(overrides: Partial<BacktestParams> = {}): BacktestParams {
  return {
    priceHistory: makeHistory([1, 1.05, 1.1]),
    entryTimestamp: T0,
    lowerPrice: 0.9,
    upperPrice: 1.1,
    depositAmount: 1000,
    depositToken: 'usd',
    rebalanceMode: 'none',
    gasCostGwei: 20,
    gasUnitsPerRebalance: 250_000,
    token0Decimals: 18,
    token1Decimals: 18,
    feeTier: 30,
    ...overrides,
  };
}

function expectedDrawdownSeries(
  curve: Array<{ lpValue: number }>,
  initialPeak: number,
): number[] {
  let peak = initialPeak;
  return curve.map((point) => {
    if (point.lpValue > peak) peak = point.lpValue;
    return peak > 0 ? (peak - point.lpValue) / peak : 0;
  });
}

function expectedWindows(curve: Array<{ timestamp: number; lpValue: number }>) {
  const windowDays = 7;
  let bestReturn = -Infinity;
  let worstReturn = Infinity;
  let bestStart = curve[0].timestamp;
  let bestEnd = curve[0].timestamp;
  let worstStart = curve[0].timestamp;
  let worstEnd = curve[0].timestamp;
  for (let i = 0; i < curve.length - windowDays; i++) {
    const startValue = curve[i].lpValue;
    const endValue = curve[i + windowDays].lpValue;
    const windowReturn = (endValue - startValue) / startValue;
    if (windowReturn > bestReturn) {
      bestReturn = windowReturn;
      bestStart = curve[i].timestamp;
      bestEnd = curve[i + windowDays].timestamp;
    }
    if (windowReturn < worstReturn) {
      worstReturn = windowReturn;
      worstStart = curve[i].timestamp;
      worstEnd = curve[i + windowDays].timestamp;
    }
  }
  return {
    bestWindow: { start: bestStart, end: bestEnd, return: bestReturn },
    worstWindow: { start: worstStart, end: worstEnd, return: worstReturn },
  };
}

// Guard: the backtest engine is pure and must never touch the network.
let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fetchSpy = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('unexpected network call in runBacktest'));
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});

describe('runBacktest — entry selection and validation', () => {
  it('throws when no history point is at or after entryTimestamp', () => {
    const params = makeParams({
      priceHistory: makeHistory([1, 1.05]),
      entryTimestamp: T0 + 10 * DAY,
    });
    expect(() => runBacktest(params)).toThrow('Entry timestamp not found in price history');
  });

  it('throws for an empty price history', () => {
    expect(() => runBacktest(makeParams({ priceHistory: [] }))).toThrow(
      'Entry timestamp not found in price history',
    );
  });

  it('starts at the first point whose timestamp is >= entryTimestamp', () => {
    const history = makeHistory([1, 1.05, 1.02]);
    const exact = runBacktest(
      makeParams({ priceHistory: history, entryTimestamp: T0 + DAY }),
    );
    expect(exact.equityCurve).toHaveLength(2);
    expect(exact.equityCurve.map((p) => p.timestamp)).toEqual([
      T0 + DAY,
      T0 + 2 * DAY,
    ]);

    // A timestamp between two points snaps forward to the next point.
    const between = runBacktest(
      makeParams({ priceHistory: history, entryTimestamp: T0 + DAY + 100 }),
    );
    expect(between.equityCurve).toHaveLength(1);
    expect(between.equityCurve[0].timestamp).toBe(T0 + 2 * DAY);
    // Entry price is the snapped point's price (1.02), and the entry is in
    // range so the single day accrues volume * (feeTier/10000) * 0.001.
    const dailyFees = 1_000_000 * (30 / 10_000) * 0.001; // 3
    expect(between.totalFees).toBeCloseTo(dailyFees, 12);
  });

  it('returns zeroed best/worst windows when the equity curve has fewer than 2 points', () => {
    const res = runBacktest(
      makeParams({ priceHistory: makeHistory([1]), entryTimestamp: T0 }),
    );
    expect(res.equityCurve).toHaveLength(1);
    expect(res.bestWindow).toEqual({ start: 0, end: 0, return: 0 });
    expect(res.worstWindow).toEqual({ start: 0, end: 0, return: 0 });
    // No price move, all in range: only the single day's fees are earned.
    expect(res.totalFees).toBeCloseTo(3, 12);
    expect(res.totalReturn).toBeCloseTo(3 / 1000, 12);
    expect(res.hodlReturn).toBeCloseTo(0, 12);
  });
});

describe('runBacktest — fee accrual, range accounting and equity curve', () => {
  it('accrues fees only while in range, using volumeUSD * (feeTier/10000) * 0.001', () => {
    // Prices: 1 (in), 1.5 (above 1.1), 1.05 (in).
    const history = makeHistory([1, 1.5, 1.05], [1_000_000, 2_000_000, 500_000]);
    const res = runBacktest(makeParams({ priceHistory: history }));

    const rate = 30 / 10_000; // feeTier / 10000
    const day0 = 1_000_000 * rate * 0.001; // 3
    const day2 = 500_000 * rate * 0.001; // 1.5
    expect(day0).toBeCloseTo(3, 12);
    expect(day2).toBeCloseTo(1.5, 12);

    expect(res.equityCurve).toHaveLength(3);
    expect(res.equityCurve.map((p) => p.timestamp)).toEqual([
      T0,
      T0 + DAY,
      T0 + 2 * DAY,
    ]);
    expect(res.equityCurve.map((p) => p.fees)).toEqual([
      expect.closeTo(day0, 12),
      expect.closeTo(day0, 12),
      expect.closeTo(day0 + day2, 12),
    ]);
    expect(res.totalFees).toBeCloseTo(day0 + day2, 12);
    expect(res.totalFees).toBeCloseTo(res.equityCurve[2].fees, 12);
    expect(res.timeInRange).toBeCloseTo(2 / 3, 12);
    expect(res.periodsOutOfRange).toBe(1);
    expect(res.rebalanceCount).toBe(0);
    expect(res.gasCosts).toBe(0);

    // Without rebalancing the engine keeps the entry token amounts fixed, so
    // LP value minus HODL value is exactly the cumulative fees.
    for (const point of res.equityCurve) {
      expect(point.lpValue - point.hodlValue).toBeCloseTo(point.fees, 10);
    }

    const last = res.equityCurve[2];
    expect(res.totalReturn).toBeCloseTo((last.lpValue - 1000) / 1000, 12);
    expect(res.hodlReturn).toBeCloseTo((last.hodlValue - 1000) / 1000, 12);
    expect(res.excessReturn).toBeCloseTo(res.totalReturn - res.hodlReturn, 12);
    // Realized IL is computed on token value (fees excluded); with no
    // rebalance the token basket equals HODL, so IL is zero.
    expect(res.realizedIL).toBeCloseTo(0, 9);
  });

  it('tracks drawdowns against the running peak, and the peak resets upward', () => {
    // 1 -> 0.8 (out of range, value falls) -> 1.0 (in range, new peak w/ fees)
    const history = makeHistory([1, 0.8, 1.0]);
    const res = runBacktest(makeParams({ priceHistory: history }));

    expect(res.equityCurve).toHaveLength(3);
    expect(res.drawdowns.map((d) => d.timestamp)).toEqual([
      T0,
      T0 + DAY,
      T0 + 2 * DAY,
    ]);
    expect(res.drawdowns.map((d) => d.drawdown)).toEqual(
      expectedDrawdownSeries(res.equityCurve, 1000).map((v) => expect.closeTo(v, 12)),
    );
    expect(res.drawdowns[0].drawdown).toBe(0);
    expect(res.drawdowns[1].drawdown).toBeGreaterThan(0);
    // Third point is a new peak (fees accrued), so its drawdown is zero.
    expect(res.equityCurve[2].lpValue).toBeGreaterThan(res.equityCurve[0].lpValue);
    expect(res.drawdowns[2].drawdown).toBe(0);

    expect(res.timeInRange).toBeCloseTo(2 / 3, 12);
    expect(res.periodsOutOfRange).toBe(1);
  });

  it('counts every period as out of range with zero fees when price is outside the range', () => {
    const history = makeHistory([1.5, 1.6]);
    const res = runBacktest(
      makeParams({ priceHistory: history, lowerPrice: 0.9, upperPrice: 1.1 }),
    );

    expect(res.timeInRange).toBe(0);
    expect(res.periodsOutOfRange).toBe(2);
    expect(res.totalFees).toBe(0);
    expect(res.gasCosts).toBe(0);
    expect(res.rebalanceCount).toBe(0);
    // Entry price 1.5 is above the range -> all in token1 (1000), whose value
    // stays 1000 across the move; HODL holds the same token1 basket.
    for (const point of res.equityCurve) {
      expect(point.lpValue).toBeCloseTo(1000, 10);
      expect(point.hodlValue).toBeCloseTo(1000, 10);
      expect(point.fees).toBe(0);
    }
    expect(res.totalReturn).toBeCloseTo(0, 12);
    expect(res.hodlReturn).toBeCloseTo(0, 12);
    expect(res.excessReturn).toBeCloseTo(0, 12);
  });

  it('supports depositToken token0 and token1 entries and uses their token amounts for HODL', () => {
    const flat = makeHistory([1, 1]);
    for (const depositToken of ['token0', 'token1'] as const) {
      const res = runBacktest(
        makeParams({ priceHistory: flat, depositToken }),
      );

      expect(res.rebalanceCount).toBe(0);
      // Heavy entries deposit the requested token amount plus the required
      // counterpart, so entry value is above the nominal deposit amount.
      expect(res.equityCurve[0].hodlValue).toBeGreaterThan(1000);
      expect(res.totalFees).toBeCloseTo(6, 12);

      const entryValue = res.equityCurve[0].hodlValue;
      // Flat price: LP value = entry token value + fees; HODL unchanged.
      for (const point of res.equityCurve) {
        expect(point.hodlValue).toBeCloseTo(entryValue, 10);
        expect(point.lpValue - point.hodlValue).toBeCloseTo(point.fees, 10);
      }
      expect(res.hodlReturn).toBeCloseTo(0, 12);
      expect(res.totalReturn).toBeCloseTo(res.totalFees / entryValue, 12);
      expect(res.excessReturn).toBeCloseTo(res.totalReturn, 12);
    }
  });

  it('propagates entry errors for token-heavy deposits outside their allowed side', () => {
    // token0 cannot be deposited when price is above the range.
    expect(() =>
      runBacktest(
        makeParams({
          priceHistory: makeHistory([1]),
          depositToken: 'token0',
          lowerPrice: 0.5,
          upperPrice: 0.9,
        }),
      ),
    ).toThrow('Cannot deposit token0 when price is above range');

    // token1 cannot be deposited when price is below the range.
    expect(() =>
      runBacktest(
        makeParams({
          priceHistory: makeHistory([1]),
          depositToken: 'token1',
          lowerPrice: 1.2,
          upperPrice: 1.5,
        }),
      ),
    ).toThrow('Cannot deposit token1 when price is below range');
  });
});

describe('runBacktest — rebalance modes', () => {
  it('never rebalances in none mode', () => {
    const res = runBacktest(
      makeParams({
        priceHistory: makeHistory([1, 1.2, 1.05, 1.3]),
        lowerPrice: 0.5,
        upperPrice: 2,
        rebalanceMode: 'none',
      }),
    );
    expect(res.rebalanceCount).toBe(0);
    expect(res.gasCosts).toBe(0);
  });

  it('rebalances on the configured period and charges gas per rebalance', () => {
    const history = makeHistory([1, 1, 1, 1, 1, 1]);
    const res = runBacktest(
      makeParams({
        priceHistory: history,
        rebalanceMode: 'periodic',
        rebalanceParams: { periodDays: 2 },
      }),
    );

    // Rebalances at i=2 and i=4: gas = 20 gwei * 250k units = 0.005 ETH * $3000 = $15.
    const gasPerRebalance = ((20 * 250_000) / 1e9) * 3000;
    expect(gasPerRebalance).toBeCloseTo(15, 12);
    expect(res.rebalanceCount).toBe(2);
    expect(res.gasCosts).toBeCloseTo(2 * gasPerRebalance, 12);

    // Fees accrue every day regardless of the rebalance schedule.
    expect(res.totalFees).toBeCloseTo(6 * 3, 12);
    expect(res.equityCurve.map((p) => p.fees)).toEqual(
      [3, 6, 9, 12, 15, 18].map((v) => expect.closeTo(v, 12)),
    );
    expect(res.timeInRange).toBe(1);
    expect(res.periodsOutOfRange).toBe(0);
  });

  it('rebalances in threshold mode once the price move reaches the threshold and follows the price', () => {
    // Range [0.9, 0.95] with entry price 1.1 (all token1, out of range).
    // Day 1 price 1.2 is a 9.09% move >= 5% -> rebalance; new range is built
    // around 1.2 using the previous range width (0.05 / 0.9).
    const history = makeHistory([1.1, 1.2, 1.2]);
    const res = runBacktest(
      makeParams({
        priceHistory: history,
        lowerPrice: 0.9,
        upperPrice: 0.95,
        rebalanceMode: 'threshold',
        rebalanceParams: { priceThreshold: 0.05 },
        gasCostGwei: 100,
        gasUnitsPerRebalance: 100_000,
      }),
    );

    const gasPerRebalance = ((100 * 100_000) / 1e9) * 3000; // $30
    expect(gasPerRebalance).toBeCloseTo(30, 12);
    expect(res.rebalanceCount).toBe(1);
    expect(res.gasCosts).toBeCloseTo(gasPerRebalance, 12);

    // Days 0 and 1 pre-rebalance price are outside [0.9, 0.95]; after the
    // rebalance the new range [1.1667, 1.2333] contains 1.2 on day 2.
    expect(res.timeInRange).toBeCloseTo(1 / 3, 12);
    expect(res.periodsOutOfRange).toBe(2);
    expect(res.totalFees).toBeCloseTo(3, 12);

    // No fees were accrued before the rebalance, so day-2 LP value is the
    // re-invested principal ($1000 - $30 gas) plus day-2 fees ($3).
    expect(res.equityCurve[0].lpValue).toBeCloseTo(1000, 9);
    expect(res.equityCurve[1].lpValue).toBeCloseTo(1000, 9);
    expect(res.equityCurve[2].lpValue).toBeCloseTo(1000 - 30 + 3, 9);
    expect(res.totalReturn).toBeCloseTo((973 - 1000) / 1000, 9);
    expect(res.totalReturn).toBeCloseTo(
      (res.totalFees - res.gasCosts) / 1000,
      9,
    );
    expect(res.realizedIL).toBeCloseTo(0, 9);
  });

  it('does not rebalance in threshold mode when the move stays below the threshold', () => {
    const res = runBacktest(
      makeParams({
        priceHistory: makeHistory([1.1, 1.2, 1.2]),
        lowerPrice: 0.9,
        upperPrice: 0.95,
        rebalanceMode: 'threshold',
        rebalanceParams: { priceThreshold: 0.2 },
      }),
    ); // 9.09% move < 20%
    expect(res.rebalanceCount).toBe(0);
    expect(res.gasCosts).toBe(0);
    // Range never follows the price -> every period out of range, no fees.
    expect(res.timeInRange).toBe(0);
    expect(res.periodsOutOfRange).toBe(3);
    expect(res.totalFees).toBe(0);
    for (const point of res.equityCurve) {
      expect(point.lpValue).toBeCloseTo(1000, 10);
    }
    expect(res.totalReturn).toBeCloseTo(0, 12);
  });

  it('rebalances in volatility mode once the 7-day rolling window is volatile enough', () => {
    // Seven flat days give zero volatility; the 1.2 spike on day 7 produces a
    // rolling annualized volatility of ~1.22 at day 8, crossing threshold 1.0.
    const history = makeHistory([1, 1, 1, 1, 1, 1, 1, 1.2, 1]);
    const res = runBacktest(
      makeParams({
        priceHistory: history,
        lowerPrice: 0.8,
        upperPrice: 1.3,
        rebalanceMode: 'volatility',
        rebalanceParams: { volatilityThreshold: 1.0 },
      }),
    );

    expect(res.rebalanceCount).toBe(1);
    expect(res.gasCosts).toBeCloseTo(15, 12);
    expect(res.timeInRange).toBe(1);
    expect(res.periodsOutOfRange).toBe(0);
    expect(res.totalFees).toBeCloseTo(9 * 3, 12);
    // Equity snapshots are taken before the day's rebalance, so all 9 days
    // show the original position plus accrued fees.
    expect(res.equityCurve).toHaveLength(9);
    expect(res.equityCurve.map((p) => p.fees)).toEqual(
      Array.from({ length: 9 }, (_, i) => expect.closeTo((i + 1) * 3, 12)),
    );
    expect(res.drawdowns.map((d) => d.drawdown)).toEqual(
      expectedDrawdownSeries(res.equityCurve, 1000).map((v) => expect.closeTo(v, 12)),
    );
  });

  it('does not rebalance in volatility mode when the threshold is not reached', () => {
    const history = makeHistory([1, 1, 1, 1, 1, 1, 1, 1.2, 1]);
    const res = runBacktest(
      makeParams({
        priceHistory: history,
        lowerPrice: 0.8,
        upperPrice: 1.3,
        rebalanceMode: 'volatility',
        rebalanceParams: { volatilityThreshold: 5 },
      }),
    );

    expect(res.rebalanceCount).toBe(0);
    expect(res.gasCosts).toBe(0);
    // Final price is 1, so LP = principal + fees and HODL = principal.
    expect(res.totalFees).toBeCloseTo(27, 12);
    expect(res.totalReturn).toBeCloseTo(27 / 1000, 12);
    expect(res.hodlReturn).toBeCloseTo(0, 12);
    expect(res.excessReturn).toBeCloseTo(27 / 1000, 12);
    expect(res.realizedIL).toBeCloseTo(0, 9);
  });

  it('ignores volatility rebalancing until the price window has at least 7 observations', () => {
    // 7 data points means the check at the last (7th) iteration only sees the
    // 6 previously pushed prices.
    const history = makeHistory([1, 1, 1, 1, 1, 1, 1.2]);
    const res = runBacktest(
      makeParams({
        priceHistory: history,
        lowerPrice: 0.8,
        upperPrice: 1.3,
        rebalanceMode: 'volatility',
        rebalanceParams: { volatilityThreshold: 0.01 },
      }),
    );
    expect(res.rebalanceCount).toBe(0);
    expect(res.gasCosts).toBe(0);
  });

  it('never rebalances when rebalance params are missing/falsy or the mode is unknown', () => {
    const history = makeHistory([1, 1.1, 1.2, 1.3, 1.4, 1.5]);
    const overrides: Array<Partial<BacktestParams>> = [
      { rebalanceMode: 'periodic' },
      { rebalanceMode: 'periodic', rebalanceParams: {} },
      { rebalanceMode: 'periodic', rebalanceParams: { periodDays: 0 } },
      { rebalanceMode: 'threshold' },
      { rebalanceMode: 'threshold', rebalanceParams: { priceThreshold: 0 } },
      { rebalanceMode: 'volatility' },
      { rebalanceMode: 'volatility', rebalanceParams: { volatilityThreshold: 0 } },
      { rebalanceMode: 'bogus' as unknown as BacktestParams['rebalanceMode'] },
    ];
    for (const override of overrides) {
      const res = runBacktest(
        makeParams({
          priceHistory: history,
          lowerPrice: 0.5,
          upperPrice: 2,
          ...override,
        }),
      );
      expect(res.rebalanceCount, JSON.stringify(override)).toBe(0);
      expect(res.gasCosts, JSON.stringify(override)).toBe(0);
    }
  });
});

describe('runBacktest — best/worst 7-point windows', () => {
  it('identifies the best and worst windows from the equity curve for curves with >= 8 points', () => {
    for (const length of [8, 9, 10]) {
      const prices = Array.from({ length }, (_, i) => 1 + i * 0.005);
      const res = runBacktest(
        makeParams({
          priceHistory: makeHistory(prices),
          lowerPrice: 0.9,
          upperPrice: 1.2,
        }),
      );
      expect(res.equityCurve).toHaveLength(length);
      const expected = expectedWindows(res.equityCurve);
      expect(res.bestWindow.start).toBe(expected.bestWindow.start);
      expect(res.bestWindow.end).toBe(expected.bestWindow.end);
      expect(res.bestWindow.return).toBeCloseTo(expected.bestWindow.return, 12);
      expect(res.worstWindow.start).toBe(expected.worstWindow.start);
      expect(res.worstWindow.end).toBe(expected.worstWindow.end);
      expect(res.worstWindow.return).toBeCloseTo(expected.worstWindow.return, 12);
      expect(res.bestWindow.return).toBeGreaterThanOrEqual(res.worstWindow.return);
      if (length === 8) {
        // Only one 7-step window exists, so best === worst.
        expect(res.bestWindow).toEqual(res.worstWindow);
      }
    }
  });
});

describe('calculateMaxDrawdown', () => {
  it('returns 0 for an empty or monotonically non-decreasing curve', () => {
    expect(calculateMaxDrawdown([])).toBe(0);
    expect(calculateMaxDrawdown([{ lpValue: 100 }])).toBe(0);
    expect(
      calculateMaxDrawdown([{ lpValue: 100 }, { lpValue: 110 }, { lpValue: 120 }]),
    ).toBe(0);
  });

  it('returns the deepest peak-to-trough decline', () => {
    // Peak 120 -> trough 90 is 25%; later peak stays 120 -> trough 60 is 50%.
    expect(
      calculateMaxDrawdown([
        { lpValue: 100 },
        { lpValue: 120 },
        { lpValue: 90 },
        { lpValue: 110 },
        { lpValue: 60 },
        { lpValue: 150 },
      ]),
    ).toBeCloseTo(0.5, 12);

    // New peak 150 then drop to 120 is 20% even though 120 > earlier 100.
    expect(
      calculateMaxDrawdown([{ lpValue: 100 }, { lpValue: 150 }, { lpValue: 120 }]),
    ).toBeCloseTo(0.2, 12);

    // Monotonic decline from the first point.
    expect(
      calculateMaxDrawdown([{ lpValue: 100 }, { lpValue: 80 }, { lpValue: 60 }]),
    ).toBeCloseTo(0.4, 12);
  });
});

describe('calculateSharpeRatio', () => {
  const points = (values: number[]) =>
    values.map((lpValue, i) => ({ lpValue, timestamp: T0 + i * DAY }));

  function manualSharpe(curve: Array<{ lpValue: number }>, riskFreeRate = 0): number {
    const returns: number[] = [];
    for (let i = 1; i < curve.length; i++) {
      returns.push((curve[i].lpValue - curve[i - 1].lpValue) / curve[i - 1].lpValue);
    }
    const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
    const variance =
      returns.reduce((sum, r) => sum + (r - mean) ** 2, 0) / returns.length;
    const stdDev = Math.sqrt(variance);
    const annualReturn = mean * 365;
    const annualStdDev = stdDev * Math.sqrt(365);
    return annualStdDev > 0 ? (annualReturn - riskFreeRate) / annualStdDev : 0;
  }

  it('returns 0 for fewer than 2 points and for zero-variance returns', () => {
    expect(calculateSharpeRatio([])).toBe(0);
    expect(calculateSharpeRatio(points([100]))).toBe(0);
    // Constant +10% return each period -> zero standard deviation.
    expect(calculateSharpeRatio(points([100, 110, 121]))).toBe(0);
  });

  it('annualizes mean return and volatility using sqrt(365)', () => {
    const curve = points([100, 110, 100, 121]);
    const expected = manualSharpe(curve);
    expect(expected).toBeGreaterThan(0);
    expect(calculateSharpeRatio(curve)).toBeCloseTo(expected, 12);

    const curve2 = points([100, 95, 102, 96]);
    const expected2 = manualSharpe(curve2);
    expect(expected2).toBeLessThan(0);
    expect(calculateSharpeRatio(curve2)).toBeCloseTo(expected2, 12);
  });

  it('subtracts the risk-free rate from the annualized return', () => {
    const curve = points([100, 110, 100, 121]);
    const rf = 0.2;
    const zeroRf = manualSharpe(curve, 0);
    const withRf = manualSharpe(curve, rf);
    expect(calculateSharpeRatio(curve, rf)).toBeCloseTo(withRf, 12);
    expect(calculateSharpeRatio(curve, rf)).toBeLessThan(calculateSharpeRatio(curve));
    // Difference = rf / annualStdDev.
    const annualStdDev = (zeroRf - withRf) > 0 ? rf / (zeroRf - withRf) : NaN;
    expect(annualStdDev).toBeGreaterThan(0);
    expect(zeroRf - withRf).toBeCloseTo(rf / annualStdDev, 12);
  });
});

describe('compareBacktestStrategies', () => {
  it('runs each strategy on top of the base params and attaches drawdown/Sharpe', () => {
    const priceHistory = makeHistory([1, 1.05, 1, 1.08, 1.02, 1.06, 1.01, 1.04, 1, 1.05]);
    const base: Omit<BacktestParams, 'lowerPrice' | 'upperPrice' | 'rebalanceMode'> = {
      priceHistory,
      entryTimestamp: T0,
      depositAmount: 1000,
      depositToken: 'usd',
      gasCostGwei: 20,
      gasUnitsPerRebalance: 250_000,
      token0Decimals: 18,
      token1Decimals: 18,
      feeTier: 30,
    };
    const strategies: Array<{
      name: string;
      lowerPrice: number;
      upperPrice: number;
      rebalanceMode: BacktestParams['rebalanceMode'];
      rebalanceParams?: BacktestParams['rebalanceParams'];
    }> = [
      { name: 'wide', lowerPrice: 0.9, upperPrice: 1.1, rebalanceMode: 'none' },
      { name: 'tight', lowerPrice: 0.95, upperPrice: 1.05, rebalanceMode: 'none' },
      {
        name: 'banded-threshold',
        lowerPrice: 0.95,
        upperPrice: 1.05,
        rebalanceMode: 'threshold',
        rebalanceParams: { priceThreshold: 0.04 },
      },
    ];

    const results = compareBacktestStrategies(base, strategies);

    expect(results).toHaveLength(strategies.length);
    results.forEach((entry, idx) => {
      const strategy = strategies[idx];
      const expectedParams: BacktestParams = {
        ...base,
        lowerPrice: strategy.lowerPrice,
        upperPrice: strategy.upperPrice,
        rebalanceMode: strategy.rebalanceMode,
        rebalanceParams: strategy.rebalanceParams,
      };
      const expected = runBacktest(expectedParams);
      expect(entry.name).toBe(strategy.name);
      expect(entry.result).toEqual(expected);
      expect(entry.maxDrawdown).toBeCloseTo(calculateMaxDrawdown(expected.equityCurve), 12);
      expect(entry.sharpeRatio).toBeCloseTo(
        calculateSharpeRatio(expected.equityCurve),
        12,
      );
    });

    expect(results[0].result.equityCurve).toHaveLength(priceHistory.length);
    // Strategy overrides are applied: the threshold strategy actually rebalances
    // while the two 'none' strategies never do.
    expect(results[0].result.rebalanceCount).toBe(0);
    expect(results[1].result.rebalanceCount).toBe(0);
    expect(results[2].result.rebalanceCount).toBeGreaterThan(0);
    expect(compareBacktestStrategies(base, [])).toEqual([]);
  });
});

describe('generateBacktestSummary', () => {
  const baseResult: BacktestResult = {
    totalReturn: 0.15,
    hodlReturn: 0.05,
    excessReturn: 0.1,
    totalFees: 123.456,
    realizedIL: 10.1,
    gasCosts: 2.5,
    rebalanceCount: 3,
    timeInRange: 0.75,
    periodsOutOfRange: 1,
    equityCurve: [
      { timestamp: 1, lpValue: 100, hodlValue: 100, fees: 0 },
      { timestamp: 2, lpValue: 110, hodlValue: 100, fees: 0 },
    ],
    drawdowns: [],
    bestWindow: { start: 1, end: 2, return: 0.1234 },
    worstWindow: { start: 1, end: 2, return: -0.0567 },
  };

  it('formats percentages, USD values, counts and metric lines exactly', () => {
    const expected = [
      '',
      'Backtest Summary',
      '================',
      'Total Return: 15.00%',
      'HODL Return: 5.00%',
      'Excess Return: 10.00%',
      '',
      'Fee Income: $123.46',
      'Gas Costs: $2.50',
      'Realized IL: $10.10',
      '',
      'Rebalances: 3',
      'Time In Range: 75.00%',
      '',
      'Max Drawdown: 0.00%',
      'Sharpe Ratio: 0.00',
      '',
      'Best 7D Window: 12.34%',
      'Worst 7D Window: -5.67%',
      '',
    ].join('\n');

    expect(generateBacktestSummary(baseResult)).toBe(expected);
  });

  it('computes drawdown and Sharpe from the equity curve embedded in the result', () => {
    const curve = [
      { timestamp: 1, lpValue: 100, hodlValue: 100, fees: 0 },
      { timestamp: 2, lpValue: 120, hodlValue: 100, fees: 0 },
      { timestamp: 3, lpValue: 90, hodlValue: 100, fees: 0 },
    ];
    const result: BacktestResult = {
      ...baseResult,
      equityCurve: curve,
      bestWindow: { start: curve[0].timestamp, end: curve[0].timestamp, return: 0 },
      worstWindow: { start: curve[0].timestamp, end: curve[0].timestamp, return: 0 },
    };

    const summary = generateBacktestSummary(result);
    const maxDrawdown = calculateMaxDrawdown(curve);
    const sharpe = calculateSharpeRatio(curve);
    expect(maxDrawdown).toBeCloseTo(0.25, 12);
    expect(summary).toContain(`Max Drawdown: ${(maxDrawdown * 100).toFixed(2)}%`);
    expect(summary).toContain('Max Drawdown: 25.00%');
    expect(summary).toContain(`Sharpe Ratio: ${sharpe.toFixed(2)}`);
    expect(sharpe).not.toBe(0);
    expect(summary).toContain('Best 7D Window: 0.00%');
    expect(summary).toContain('Worst 7D Window: 0.00%');
  });
});
