import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { fetchHistoricalMock } = vi.hoisted(() => ({
  fetchHistoricalMock: vi.fn(),
}));

vi.mock('../lib/data/historical', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/data/historical')>();
  return {
    ...actual,
    fetchPoolHistoricalData: (...args: unknown[]) => fetchHistoricalMock(...args),
  };
});

import {
  runRealBacktest,
  type RealBacktestParams,
} from '../lib/simulation/backtest-real';
import {
  HistoricalDataError,
  type HistoricalPoolData,
} from '../lib/data/historical';
import {
  runBacktest,
  type BacktestParams,
  type PriceDataPoint,
} from '../lib/simulation/backtest';

const DAY = 86_400;
const START_TS = 1_735_689_600; // 2025-01-01T00:00:00Z
const POOL = '0x8ad599c3a0ff1de082011efddc58f1908eb6e6d4' as const;

function makePoints(prices: number[], volumes: number | number[] = 1_000_000): PriceDataPoint[] {
  return prices.map((price, i) => ({
    timestamp: START_TS + i * DAY,
    price,
    volumeUSD: Array.isArray(volumes) ? volumes[i] : volumes,
  }));
}

function makeHistorical(
  overrides: Partial<HistoricalPoolData> = {},
): HistoricalPoolData {
  return {
    chainId: 1,
    poolAddress: POOL,
    token0: {
      address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
      symbol: 'USDC',
      decimals: 6,
      coingeckoId: 'usd-coin',
    },
    token1: {
      address: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
      symbol: 'WETH',
      decimals: 18,
      coingeckoId: 'weth',
    },
    feeTier: 3000,
    points: makePoints([0.98, 0.99, 1.0, 1.01, 1.02, 1.01, 1.0, 1.02]),
    source: 'defillama+coingecko',
    warnings: [],
    ...overrides,
  };
}

function makeParams(overrides: Partial<RealBacktestParams> = {}): RealBacktestParams {
  return {
    chainId: 1,
    poolAddress: POOL,
    lowerPrice: 0.9,
    upperPrice: 1.1,
    depositAmount: 1000,
    depositToken: 'usd',
    rebalanceMode: 'none',
    gasCostGwei: 20,
    gasUnitsPerRebalance: 250_000,
    token0Decimals: 18,
    token1Decimals: 18,
    feeTier: 3000,
    days: 7,
    ...overrides,
  };
}

let fetchSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  fetchHistoricalMock.mockReset();
  fetchSpy = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('unexpected real network call'));
});

afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function expectInvalidInput(
  overrides: Partial<RealBacktestParams>,
  message: string | RegExp,
): Promise<void> {
  await expect(runRealBacktest(makeParams(overrides))).rejects.toSatisfy(
    (err: unknown) =>
      err instanceof HistoricalDataError &&
      err.code === 'INVALID_INPUT' &&
      (typeof message === 'string' ? err.message.includes(message) : message.test(err.message)),
  );
  expect(fetchHistoricalMock).not.toHaveBeenCalled();
}

describe('runRealBacktest — input validation', () => {
  it('rejects invalid chainId values before fetching', async () => {
    for (const chainId of [0, -1, 1.5, NaN, Infinity]) {
      await expectInvalidInput({ chainId }, `Invalid chainId: ${String(chainId)}`);
    }
  });

  it('rejects invalid poolAddress values before fetching', async () => {
    const badAddresses: unknown[] = [
      'not-an-address',
      '0x123',
      '0x' + 'a'.repeat(39),
      '0x' + 'a'.repeat(41),
      '0x' + 'g'.repeat(40),
      '',
      123,
    ];
    for (const poolAddress of badAddresses) {
      await expectInvalidInput(
        { poolAddress: poolAddress as RealBacktestParams['poolAddress'] },
        `Invalid poolAddress: ${String(poolAddress)}`,
      );
    }
  });

  it('rejects non-positive or non-finite price bounds', async () => {
    const badBounds: Array<Partial<RealBacktestParams>> = [
      { lowerPrice: 0 },
      { lowerPrice: -1 },
      { lowerPrice: NaN },
      { lowerPrice: Infinity },
      { upperPrice: 0 },
      { upperPrice: -2 },
      { upperPrice: NaN },
      { upperPrice: Infinity },
    ];
    for (const bounds of badBounds) {
      await expectInvalidInput(
        bounds,
        'lowerPrice and upperPrice must be positive numbers',
      );
    }
  });

  it('requires lowerPrice to be strictly less than upperPrice', async () => {
    await expectInvalidInput({ lowerPrice: 1, upperPrice: 1 }, 'lowerPrice must be strictly less than upperPrice');
    await expectInvalidInput({ lowerPrice: 2, upperPrice: 1 }, 'lowerPrice must be strictly less than upperPrice');
  });

  it('rejects non-positive or non-finite depositAmount', async () => {
    for (const depositAmount of [0, -10, NaN, Infinity]) {
      await expectInvalidInput(
        { depositAmount },
        'depositAmount must be a positive number',
      );
    }
  });

  it('rejects days outside the integer range [1, 365]', async () => {
    for (const days of [0, -1, 366, 1.5, NaN, Infinity]) {
      await expectInvalidInput({ days }, 'days must be an integer in [1, 365]');
    }
  });

  it('accepts the days boundaries 1 and 365 after validation', async () => {
    fetchHistoricalMock.mockResolvedValue(makeHistorical({ points: makePoints([1, 1.02]) }));

    const one = await runRealBacktest(makeParams({ days: 1 }));
    const max = await runRealBacktest(makeParams({ days: 365 }));

    expect(one.dataPointsUsed).toBe(2);
    expect(max.dataPointsUsed).toBe(2);
    expect(fetchHistoricalMock).toHaveBeenNthCalledWith(1, 1, POOL, 1);
    expect(fetchHistoricalMock).toHaveBeenNthCalledWith(2, 1, POOL, 365);
  });
});

describe('runRealBacktest — historical data errors', () => {
  it('rethrows HistoricalDataError instances from the data layer unchanged', async () => {
    const upstream = new HistoricalDataError('NOT_FOUND', 'Pool not indexed by DeFi Llama');
    fetchHistoricalMock.mockRejectedValueOnce(upstream);

    await expect(runRealBacktest(makeParams())).rejects.toBe(upstream);
    expect(upstream.code).toBe('NOT_FOUND');
  });

  it('wraps unexpected Errors as HistoricalDataError(UPSTREAM) with the original message', async () => {
    fetchHistoricalMock.mockRejectedValueOnce(new Error('upstream exploded'));

    await expect(runRealBacktest(makeParams())).rejects.toMatchObject({
      name: 'HistoricalDataError',
      code: 'UPSTREAM',
      message: 'Failed to fetch historical data: upstream exploded',
    });
  });

  it('wraps non-Error rejections with String(err)', async () => {
    fetchHistoricalMock.mockRejectedValueOnce('socket hang up');

    await expect(runRealBacktest(makeParams())).rejects.toMatchObject({
      name: 'HistoricalDataError',
      code: 'UPSTREAM',
      message: 'Failed to fetch historical data: socket hang up',
    });
  });

  it('rejects histories with fewer than 2 points as UPSTREAM', async () => {
    fetchHistoricalMock.mockResolvedValueOnce(makeHistorical({ points: [] }));
    await expect(runRealBacktest(makeParams())).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof HistoricalDataError &&
        err.code === 'UPSTREAM' &&
        err.message === 'Historical data has insufficient points: 0',
    );

    fetchHistoricalMock.mockResolvedValueOnce(
      makeHistorical({ points: makePoints([1]) }),
    );
    await expect(runRealBacktest(makeParams())).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof HistoricalDataError &&
        err.code === 'UPSTREAM' &&
        err.message === 'Historical data has insufficient points: 1',
    );
  });
});

describe('runRealBacktest — mapping into runBacktest', () => {
  it('normalizes feeTier from V3 hundredths-of-a-bip to the engine units (feeTier / 100)', async () => {
    const points = makePoints([1, 1.01, 1.0, 1.02, 1.01, 1.0]);
    fetchHistoricalMock.mockResolvedValueOnce(makeHistorical({ points }));

    const result = await runRealBacktest(
      makeParams({ feeTier: 3000, rebalanceMode: 'none', days: 6 }),
    );

    // Engine formula: dailyFees = volumeUSD * (feeTier/10000) * 0.001.
    // V3 3000 -> engine feeTier 30 -> 0.003 * 0.001 = 3e-6 per USD of volume.
    const expectedDaily = 1_000_000 * (30 / 10_000) * 0.001; // 3
    expect(result.historical.totalFees).toBeCloseTo(points.length * expectedDaily, 9);

    const mapped: BacktestParams = {
      priceHistory: points,
      entryTimestamp: points[0].timestamp,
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
    };
    expect(result.historical).toEqual(runBacktest(mapped));

    // Using the un-normalized V3 feeTier would over-project fees by ~100x.
    const unnormalized = runBacktest({ ...mapped, feeTier: 3000 });
    expect(result.historical.totalFees).toBeLessThan(unnormalized.totalFees);
    expect(unnormalized.totalFees / result.historical.totalFees).toBeCloseTo(100, 6);
  });

  it('returns the wrapper metadata (dataSource, dataPointsUsed, fetchTimestamp)', async () => {
    const points = makePoints([0.98, 0.99, 1.0, 1.01, 1.02]);
    fetchHistoricalMock.mockResolvedValueOnce(
      makeHistorical({ points, source: 'defillama+modeled', warnings: ['modeled price path used'] }),
    );

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2025-06-01T12:00:00.000Z'));
    let result: Awaited<ReturnType<typeof runRealBacktest>>;
    try {
      result = await runRealBacktest(makeParams({ days: 5 }));
    } finally {
      vi.useRealTimers();
    }

    expect(fetchHistoricalMock).toHaveBeenCalledTimes(1);
    expect(fetchHistoricalMock).toHaveBeenCalledWith(1, POOL, 5);
    expect(result.dataSource).toBe('defillama+modeled');
    expect(result.dataPointsUsed).toBe(points.length);
    expect(result.fetchTimestamp).toBe('2025-06-01T12:00:00.000Z');
    expect(Number.isFinite(Date.parse(result.fetchTimestamp))).toBe(true);
    expect(result.historical.equityCurve).toHaveLength(points.length);
    expect(result.historical.equityCurve.map((p) => p.timestamp)).toEqual(
      points.map((p) => p.timestamp),
    );
  });

  it('uses the first historical point as entryTimestamp, not a separate request time', async () => {
    const points = makePoints([1, 1.01, 1.02, 1.01]);
    fetchHistoricalMock.mockResolvedValueOnce(makeHistorical({ points }));

    const result = await runRealBacktest(makeParams({ days: 4 }));

    expect(result.historical.equityCurve[0].timestamp).toBe(points[0].timestamp);
    expect(result.historical.equityCurve).toHaveLength(4);
  });

  it('forwards rebalance params and maps deposit/decimals/gas settings unchanged', async () => {
    const points = makePoints([1, 1.03, 1.06, 1.02, 1.05, 1.01, 1.04, 1.0]);
    fetchHistoricalMock.mockResolvedValueOnce(makeHistorical({ points }));
    const params = makeParams({
      lowerPrice: 0.95,
      upperPrice: 1.08,
      depositAmount: 2500,
      depositToken: 'token1',
      rebalanceMode: 'threshold',
      rebalanceParams: { priceThreshold: 0.04 },
      gasCostGwei: 35,
      gasUnitsPerRebalance: 180_000,
      token0Decimals: 6,
      token1Decimals: 18,
      feeTier: 500,
      days: 8,
    });

    const result = await runRealBacktest(params);

    expect(fetchHistoricalMock).toHaveBeenCalledWith(1, POOL, 8);
    const expected: BacktestParams = {
      priceHistory: points,
      entryTimestamp: points[0].timestamp,
      lowerPrice: 0.95,
      upperPrice: 1.08,
      depositAmount: 2500,
      depositToken: 'token1',
      rebalanceMode: 'threshold',
      rebalanceParams: { priceThreshold: 0.04 },
      gasCostGwei: 35,
      gasUnitsPerRebalance: 180_000,
      token0Decimals: 6,
      token1Decimals: 18,
      feeTier: 5, // 500 / 100
    };
    expect(result.historical).toEqual(runBacktest(expected));
    // The threshold is low enough on this price path to trigger at least once.
    expect(result.historical.rebalanceCount).toBeGreaterThan(0);
    expect(result.historical.gasCosts).toBeGreaterThan(0);
  });

  it('omits rebalanceParams when the caller does not supply them', async () => {
    const points = makePoints([1, 1.05, 1.0, 1.04]);
    fetchHistoricalMock.mockResolvedValueOnce(makeHistorical({ points }));

    const result = await runRealBacktest(
      makeParams({
        rebalanceMode: 'threshold',
        rebalanceParams: undefined,
        days: 4,
      }),
    );

    const expected = runBacktest({
      priceHistory: points,
      entryTimestamp: points[0].timestamp,
      lowerPrice: 0.9,
      upperPrice: 1.1,
      depositAmount: 1000,
      depositToken: 'usd',
      rebalanceMode: 'threshold',
      gasCostGwei: 20,
      gasUnitsPerRebalance: 250_000,
      token0Decimals: 18,
      token1Decimals: 18,
      feeTier: 30,
    });
    expect(result.historical).toEqual(expected);
    // No threshold supplied -> checkRebalance returns false -> no rebalances.
    expect(result.historical.rebalanceCount).toBe(0);
  });
});
