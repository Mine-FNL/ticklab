import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

import {
  fetchPriceHistory,
  runBacktest,
  type BacktestParams,
  type PricePoint,
} from '../lib/backtest';

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const DAY = 86_400;
const BASE_TS = 1735689600; // 2025-01-01T00:00:00Z

const WETH_MAINNET = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';

const START = new Date('2025-01-01T00:00:00Z');
const END = new Date('2025-01-03T00:00:00Z');
const START_TS = 1735689600;
const END_TS = 1735862400;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// fetchPriceHistory (network mocked)
// ---------------------------------------------------------------------------

describe('fetchPriceHistory', () => {
  it('queries CoinGecko market_chart for the mapped token and converts ms -> s', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse({
        prices: [
          [1735689600123, 2400.5],
          [1735776000999, 2450.25],
        ],
      }),
    );

    const out = await fetchPriceHistory(WETH_MAINNET, 1, START, END);

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(
      `https://api.coingecko.com/api/v3/coins/weth/market_chart?vs_currency=usd&from=${START_TS}&to=${END_TS}&interval=daily`,
    );
    expect(out).toEqual([
      { timestamp: 1735689600, price: 2400.5 },
      { timestamp: 1735776000, price: 2450.25 },
    ]);
    expect(out[0].timestamp).toBe(Math.floor(1735689600123 / 1000));
  });

  it('maps every supported chain to its CoinGecko token id', async () => {
    const cases: Array<[number, string, string]> = [
      [42161, '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', 'weth'],
      [8453, '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', 'usd-coin'],
      [10, '0x0b2c639c533813f4aa9d7837caf62653d097ff85', 'usd-coin'],
      [137, '0x2791bca1f2de4661ed88a30c99a7a9449aa84174', 'usd-coin'],
    ];

    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => jsonResponse({ prices: [] }));

    for (const [chainId, address, geckoId] of cases) {
      const out = await fetchPriceHistory(address, chainId, START, END);
      expect(out).toEqual([]);
      const lastUrl = spy.mock.calls[spy.mock.calls.length - 1][0] as string;
      expect(lastUrl).toBe(
        `https://api.coingecko.com/api/v3/coins/${geckoId}/market_chart?vs_currency=usd&from=${START_TS}&to=${END_TS}&interval=daily`,
      );
    }
    expect(spy).toHaveBeenCalledTimes(cases.length);
  });

  it('rejects unsupported chains before touching the network', async () => {
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('network should not be called'));

    await expect(fetchPriceHistory(WETH_MAINNET, 999, START, END)).rejects.toThrow(
      'Unsupported chain: 999',
    );
    expect(spy).not.toHaveBeenCalled();
  });

  it('rejects tokens without a CoinGecko mapping before touching the network', async () => {
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('network should not be called'));

    await expect(
      fetchPriceHistory('0x000000000000000000000000000000000000dEaD', 1, START, END),
    ).rejects.toThrow('Need token->CoinGecko ID mapping for historical prices');
    // WETH is mapped on mainnet but not on Polygon.
    await expect(fetchPriceHistory(WETH_MAINNET, 137, START, END)).rejects.toThrow(
      'Need token->CoinGecko ID mapping for historical prices',
    );
    expect(spy).not.toHaveBeenCalled();
  });

  it('surfaces CoinGecko rate-limit responses', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse({}, 429));

    await expect(fetchPriceHistory(WETH_MAINNET, 1, START, END)).rejects.toThrow(
      'CoinGecko rate limit exceeded. Try again later or use an API key.',
    );
  });

  it('surfaces other non-ok CoinGecko status codes', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse({}, 500));

    await expect(fetchPriceHistory(WETH_MAINNET, 1, START, END)).rejects.toThrow(
      'CoinGecko API error: 500',
    );
  });

  it('rejects malformed price payloads', async () => {
    for (const body of [{}, { prices: 'not-an-array' }, { prices: null }]) {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse(body));

      await expect(fetchPriceHistory(WETH_MAINNET, 1, START, END)).rejects.toThrow(
        'Invalid response from CoinGecko',
      );
    }
  });

  it('rethrows Error rejections unchanged and wraps non-Error rejections', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('DNS failure'));
    await expect(fetchPriceHistory(WETH_MAINNET, 1, START, END)).rejects.toThrow('DNS failure');

    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce('socket hang up');
    await expect(fetchPriceHistory(WETH_MAINNET, 1, START, END)).rejects.toThrow(
      'Failed to fetch price history',
    );
  });
});

// ---------------------------------------------------------------------------
// runBacktest (pure, offline)
// ---------------------------------------------------------------------------

describe('runBacktest', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    // Guard: runBacktest must never reach the network.
    fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('unexpected network call in runBacktest'));
  });

  afterEach(() => {
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // Engine assumption: dailyFeeRate = 0.0003 * (depositUSD / 1_000_000).
  const DAILY_FEE_RATE = 0.0003 * (100_000 / 1_000_000); // 0.00003

  const makeHistory = (prices: number[]): PricePoint[] =>
    prices.map((price, i) => ({ timestamp: BASE_TS + i * DAY, price }));

  const makeParams = (overrides: Partial<BacktestParams> = {}): BacktestParams => ({
    poolAddress: '0x8ad599c3a0ff1de082011efddc58f1908eb6e6d4',
    chainId: 1,
    lowerTick: -20000,
    upperTick: 20000,
    depositUSD: 100_000,
    startDate: START,
    endDate: END,
    rebalanceMode: 'none',
    ...overrides,
  });

  it('emits one snapshot per day after entry and accrues in-range fees', async () => {
    const params = makeParams();
    const result = await runBacktest(params, makeHistory([1, 1, 1.1, 1.1]));

    expect(result.pool).toBe(params.poolAddress);
    expect(result.startDate).toBe(params.startDate);
    expect(result.endDate).toBe(params.endDate);
    expect(result.lowerTick).toBe(-20000);
    expect(result.upperTick).toBe(20000);

    expect(result.dailyData).toHaveLength(3);
    expect(result.dailyData.map((d) => d.date.getTime())).toEqual([
      (BASE_TS + DAY) * 1000,
      (BASE_TS + 2 * DAY) * 1000,
      (BASE_TS + 3 * DAY) * 1000,
    ]);
    expect(result.dailyData.map((d) => d.price)).toEqual([1, 1.1, 1.1]);
    expect(result.dailyData.every((d) => d.inRange)).toBe(true);
    expect(result.dailyData.every((d) => !d.rebalanced)).toBe(true);
    expect(result.timeInRangePercent).toBe(1);
    expect(result.timeOutOfRangePercent).toBe(0);

    result.dailyData.forEach((snap, i) => {
      expect(snap.feesCumulative).toBeCloseTo((i + 1) * DAILY_FEE_RATE, 12);
      expect(snap.hodlValue).toBeCloseTo(params.depositUSD * snap.price, 6);
      // LP value = deposit + fees - IL (no gas without rebalancing).
      expect(snap.lpValue).toBeCloseTo(
        params.depositUSD + snap.feesCumulative - snap.ilCumulative,
        8,
      );
      expect(snap.netReturn).toBeCloseTo(
        ((snap.lpValue - params.depositUSD) / params.depositUSD) * 100,
        10,
      );
    });

    expect(result.totalFees).toBeCloseTo(3 * DAILY_FEE_RATE, 12);
    expect(result.totalFees).toBeCloseTo(result.dailyData[2].feesCumulative, 12);

    // IL is zero at unchanged price, then non-zero and stable once price stops moving.
    expect(result.dailyData[0].ilCumulative).toBeCloseTo(0, 12);
    expect(result.dailyData[1].ilCumulative).toBeGreaterThan(0);
    expect(result.dailyData[2].ilCumulative).toBeCloseTo(
      result.dailyData[1].ilCumulative,
      12,
    );
    expect(result.totalIL).toBeCloseTo(result.dailyData[2].ilCumulative, 12);

    expect(result.rebalanceCount).toBe(0);
    expect(result.totalGasCost).toBe(0);

    const last = result.dailyData[2];
    expect(result.netReturn).toBeCloseTo(
      ((last.lpValue - params.depositUSD) / params.depositUSD) * 100,
      10,
    );
    expect(result.hodlReturn).toBeCloseTo(
      ((last.hodlValue - params.depositUSD) / params.depositUSD) * 100,
      8,
    );
    expect(result.hodlReturn).toBeCloseTo(10, 8);
    expect(result.excessReturn).toBeCloseTo(result.netReturn - result.hodlReturn, 10);
  });

  it('counts only in-range days toward fees and time-in-range stats', async () => {
    // Ticks: 1 -> 0 (in), 1.25 -> ~4463 (above 3000), 1.1 -> ~1906 (in).
    const params = makeParams({ lowerTick: -3000, upperTick: 3000 });
    const result = await runBacktest(params, makeHistory([1, 1.25, 1.1]));

    expect(result.dailyData).toHaveLength(2);
    expect(result.dailyData.map((d) => d.inRange)).toEqual([false, true]);
    expect(result.dailyData.map((d) => d.feesCumulative)).toEqual([
      0,
      expect.closeTo(DAILY_FEE_RATE, 12),
    ]);
    expect(result.totalFees).toBeCloseTo(DAILY_FEE_RATE, 12);
    expect(result.timeInRangePercent).toBe(0.5);
    expect(result.timeOutOfRangePercent).toBe(0.5);

    // Out-of-range day still reflects IL caused by the price move.
    expect(result.dailyData[0].ilCumulative).toBeGreaterThan(0);
    expect(result.dailyData[0].lpValue).toBeCloseTo(
      params.depositUSD - result.dailyData[0].ilCumulative,
      8,
    );
  });

  it('yields zero fees, zero IL and zero Sharpe on a flat out-of-range path', async () => {
    const params = makeParams({ lowerTick: 100, upperTick: 200 });
    const result = await runBacktest(params, makeHistory([1, 1, 1]));

    expect(result.dailyData).toHaveLength(2);
    expect(result.dailyData.every((d) => !d.inRange)).toBe(true);
    expect(result.totalFees).toBe(0);
    expect(result.totalIL).toBe(0);
    for (const snap of result.dailyData) {
      expect(snap.lpValue).toBe(params.depositUSD);
      expect(snap.hodlValue).toBe(params.depositUSD);
      expect(snap.netReturn).toBe(0);
    }
    expect(result.netReturn).toBe(0);
    expect(result.hodlReturn).toBe(0);
    expect(result.excessReturn).toBe(0);
    // Constant net returns -> zero standard deviation -> Sharpe 0.
    expect(result.sharpeRatio).toBe(0);
    expect(result.maxDrawdown).toBe(0);
    expect(result.timeInRangePercent).toBe(0);
    expect(result.timeOutOfRangePercent).toBe(1);
  });

  it('computes the Sharpe ratio and max drawdown from the daily snapshots', async () => {
    const params = makeParams();
    const result = await runBacktest(params, makeHistory([1, 1.02, 0.99, 1.05]));

    expect(result.dailyData).toHaveLength(3);
    expect(result.dailyData.every((d) => d.inRange)).toBe(true);

    const returns = result.dailyData.map((d) => d.netReturn);
    const avg = returns.reduce((a, b) => a + b, 0) / returns.length;
    const variance =
      returns.reduce((sum, r) => sum + (r - avg) ** 2, 0) / returns.length;
    const stdDev = Math.sqrt(variance);
    expect(stdDev).toBeGreaterThan(0);
    expect(result.sharpeRatio).toBeCloseTo(avg / stdDev, 10);

    let peak = params.depositUSD;
    let maxDrawdown = 0;
    for (const snap of result.dailyData) {
      if (snap.lpValue > peak) peak = snap.lpValue;
      const drawdown = (peak - snap.lpValue) / peak;
      if (drawdown > maxDrawdown) maxDrawdown = drawdown;
    }
    expect(maxDrawdown).toBeGreaterThan(0);
    expect(result.maxDrawdown).toBeCloseTo(maxDrawdown * 100, 10);
  });

  it('scales IL monotonically with the final price move', async () => {
    const flat = await runBacktest(makeParams(), makeHistory([1, 1]));
    const small = await runBacktest(makeParams(), makeHistory([1, 1.01]));
    const large = await runBacktest(makeParams(), makeHistory([1, 1.2]));

    expect(flat.totalIL).toBe(0);
    expect(flat.dailyData[0].inRange).toBe(true);
    expect(small.totalIL).toBeGreaterThan(0);
    expect(large.totalIL).toBeGreaterThan(small.totalIL);
    expect(large.totalIL).toBeCloseTo(large.dailyData[0].ilCumulative, 12);
  });

  it('returns empty daily data and -100% returns for empty or single-point histories', async () => {
    const histories: PricePoint[][] = [[], [{ timestamp: BASE_TS, price: 1 }]];

    for (const history of histories) {
      const result = await runBacktest(makeParams(), history);

      expect(result.dailyData).toEqual([]);
      expect(result.totalFees).toBe(0);
      expect(result.totalIL).toBe(0);
      expect(result.netReturn).toBe(-100);
      expect(result.hodlReturn).toBe(-100);
      expect(result.excessReturn).toBe(0);
      expect(result.rebalanceCount).toBe(0);
      expect(result.totalGasCost).toBe(0);
      expect(result.timeInRangePercent).toBe(0);
      expect(result.timeOutOfRangePercent).toBe(0);
      expect(result.maxDrawdown).toBe(0);
      expect(result.sharpeRatio).toBeUndefined();
    }
  });

  it('never rebalances in none or periodic mode', async () => {
    const history = makeHistory([1, 1, 1.2]);
    const none = await runBacktest(makeParams({ rebalanceMode: 'none' }), history);
    // 'periodic' is an accepted rebalanceMode but the engine has no periodic
    // branch, so it behaves identically to 'none' (pinned current behavior).
    const periodic = await runBacktest(makeParams({ rebalanceMode: 'periodic' }), history);

    for (const result of [none, periodic]) {
      expect(result.rebalanceCount).toBe(0);
      expect(result.totalGasCost).toBe(0);
      expect(result.dailyData.every((d) => !d.rebalanced)).toBe(true);
    }
    expect(periodic).toEqual(none);
  });

  it('shifts ticks on a threshold rebalance, accrues fees again and charges gas', async () => {
    // Ticks: 1 -> 0, 1.1 -> ~1906. Range [-1000, 1000] starts out-ranged on the
    // move to 1.1; the 953-tick shift makes it [-47, 1953], bringing 1906 back
    // in range on the following day.
    const history = makeHistory([1, 1, 1.1, 1.1]);
    const none = await runBacktest(
      makeParams({ lowerTick: -1000, upperTick: 1000, rebalanceMode: 'none' }),
      history,
    );
    const thr = await runBacktest(
      makeParams({
        lowerTick: -1000,
        upperTick: 1000,
        rebalanceMode: 'threshold',
        rebalanceThreshold: 0.05,
        gasCostPerRebalance: 50,
      }),
      history,
    );

    expect(thr.rebalanceCount).toBe(1);
    expect(thr.totalGasCost).toBe(50);
    expect(thr.dailyData.map((d) => d.rebalanced)).toEqual([false, true, false]);
    expect(thr.dailyData.map((d) => d.inRange)).toEqual([true, false, true]);
    expect(none.dailyData.map((d) => d.inRange)).toEqual([true, false, false]);

    expect(thr.timeInRangePercent).toBeCloseTo(2 / 3, 12);
    expect(thr.timeOutOfRangePercent).toBeCloseTo(1 / 3, 12);
    expect(none.timeInRangePercent).toBeCloseTo(1 / 3, 12);

    // One extra in-range day of fees after the range follows the price.
    expect(thr.totalFees).toBeCloseTo(2 * DAILY_FEE_RATE, 12);
    expect(none.totalFees).toBeCloseTo(DAILY_FEE_RATE, 12);

    // The rebalance-day snapshot is computed before the gas is charged, so it
    // matches the no-rebalance run exactly.
    expect(thr.dailyData[1].lpValue).toBeCloseTo(none.dailyData[1].lpValue, 8);
    // The next day reflects the extra fee day and the 50 gas cost.
    expect(thr.dailyData[2].lpValue).toBeCloseTo(
      none.dailyData[2].lpValue + DAILY_FEE_RATE - 50,
      6,
    );
    expect(thr.netReturn).toBeCloseTo(
      ((thr.dailyData[2].lpValue - 100_000) / 100_000) * 100,
      10,
    );
  });

  it('uses 5% and 50 gas as threshold-mode defaults and honours overrides', async () => {
    const params = (overrides: Partial<BacktestParams> = {}) =>
      makeParams({ lowerTick: -1000, upperTick: 1000, rebalanceMode: 'threshold', ...overrides });

    // Default threshold 5%: a 10% move triggers, with default 50 gas.
    const defaultTrigger = await runBacktest(params(), makeHistory([1, 1, 1.1]));
    expect(defaultTrigger.rebalanceCount).toBe(1);
    expect(defaultTrigger.totalGasCost).toBe(50);
    expect(defaultTrigger.dailyData[1].rebalanced).toBe(true);

    // Default threshold 5%: a 4% move does not trigger.
    const defaultNoTrigger = await runBacktest(params(), makeHistory([1, 1, 1.04]));
    expect(defaultNoTrigger.rebalanceCount).toBe(0);
    expect(defaultNoTrigger.totalGasCost).toBe(0);
    expect(defaultNoTrigger.dailyData.every((d) => !d.rebalanced)).toBe(true);

    // Custom 20% threshold ignores the 10% move.
    const highThreshold = await runBacktest(
      params({ rebalanceThreshold: 0.2 }),
      makeHistory([1, 1, 1.1]),
    );
    expect(highThreshold.rebalanceCount).toBe(0);
    expect(highThreshold.totalGasCost).toBe(0);
    expect(highThreshold.totalFees).toBeCloseTo(DAILY_FEE_RATE, 12);

    // Custom gas cost is charged instead of the 50 default.
    const customGas = await runBacktest(
      params({ rebalanceThreshold: 0.05, gasCostPerRebalance: 12 }),
      makeHistory([1, 1, 1.1]),
    );
    expect(customGas.rebalanceCount).toBe(1);
    expect(customGas.totalGasCost).toBe(12);
  });
});
