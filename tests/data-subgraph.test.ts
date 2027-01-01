/**
 * Unit tests for lib/data/subgraph.ts — Uniswap V3 subgraph GraphQL queries
 * and snapshot metric aggregation.
 *
 * fetch is replaced with a fake that returns canned GraphQL payloads; the
 * module has no cache, so each test starts from a clean state.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  calculatePoolMetrics,
  getSubgraphUrl,
  queryPool,
  queryPoolDayData,
  queryPoolsByToken,
  queryToken,
  queryTopPools,
} from '../lib/data/subgraph';
import type { PoolSnapshot } from '../types';

const ETHEREUM_SUBGRAPH = 'https://api.thegraph.com/subgraphs/name/uniswap/uniswap-v3';

const response = (
  body: unknown,
  init: { ok?: boolean; status?: number; statusText?: string } = {},
) => ({
  ok: init.ok ?? true,
  status: init.status ?? 200,
  statusText: init.statusText ?? 'OK',
  json: async () => body,
});

const token = (over: Record<string, unknown> = {}) => ({
  id: '0xtoken0',
  symbol: 'WETH',
  name: 'Wrapped Ether',
  decimals: '18',
  ...over,
});

const graphPool = (over: Record<string, unknown> = {}) => ({
  id: '0xpool',
  token0: token(),
  token1: token({ id: '0xtoken1', symbol: 'USDC', name: 'USD Coin', decimals: '6' }),
  feeTier: '3000',
  tick: '-200000',
  sqrtPriceX96: '79228162514264337593543950336',
  liquidity: '123456789',
  totalValueLockedUSD: '1000000',
  volumeUSD: '500000',
  feesUSD: '1000',
  txCount: '42',
  ...over,
});

const snapshot = (over: Partial<PoolSnapshot> = {}): PoolSnapshot => ({
  timestamp: 0,
  blockNumber: 0,
  tick: 0,
  sqrtPriceX96: '0',
  liquidity: '0',
  token0Price: 1,
  token1Price: 1,
  volumeUSD24h: 100,
  feesUSD24h: 10,
  tvlUSD: 1000,
  dataConfidence: 1,
  ...over,
});

let fetchMock: ReturnType<typeof vi.fn>;
let errorSpy: ReturnType<typeof vi.spyOn>;

const requestBody = (callIndex = 0) =>
  JSON.parse(fetchMock.mock.calls[callIndex][1].body as string) as {
    query: string;
    variables: Record<string, unknown>;
  };

const errorMessage = (callIndex = 0): string => {
  const call = errorSpy.mock.calls[callIndex];
  return (call[1] as Error).message;
};

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('getSubgraphUrl', () => {
  it('returns the configured subgraph URL for each supported chain', () => {
    expect(getSubgraphUrl(1)).toBe(ETHEREUM_SUBGRAPH);
    expect(getSubgraphUrl(42161)).toBe(
      'https://api.thegraph.com/subgraphs/name/ianlapham/uniswap-arbitrum-one',
    );
    expect(getSubgraphUrl(8453)).toBe(
      'https://api.thegraph.com/subgraphs/name/uniswap/uniswap-v3-base',
    );
    expect(getSubgraphUrl(10)).toBe(
      'https://api.thegraph.com/subgraphs/name/ianlapham/optimism-post-regenesis',
    );
    expect(getSubgraphUrl(137)).toBe(
      'https://api.thegraph.com/subgraphs/name/ianlapham/uniswap-v3-polygon',
    );
  });

  it('throws for a chain with no configured subgraph', () => {
    expect(() => getSubgraphUrl(999)).toThrow('No subgraph URL for chain 999');
  });
});

describe('queryPoolsByToken', () => {
  it('posts the PoolsByToken query and maps pools with fee-tier tick spacing', async () => {
    fetchMock.mockResolvedValue(
      response({
        data: {
          pools: [
            graphPool({ id: '0x100', feeTier: '100', tick: '10' }),
            graphPool({ id: '0x500', feeTier: '500', tick: '20' }),
            graphPool({ id: '0x3000', feeTier: '3000', tick: '-30' }),
            graphPool({ id: '0x10000', feeTier: '10000', tick: '40' }),
          ],
        },
      }),
    );

    const pools = await queryPoolsByToken(1, '0xAB12');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(ETHEREUM_SUBGRAPH);
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
    const body = requestBody();
    expect(body.query).toContain('query PoolsByToken');
    expect(body.variables).toEqual({ token: '0xab12' });

    expect(pools.map((pool) => pool.tickSpacing)).toEqual([1, 10, 60, 200]);
    expect(pools[2]).toEqual({
      chainId: 1,
      address: '0x3000',
      token0: {
        chainId: 1,
        address: '0xtoken0',
        symbol: 'WETH',
        name: 'Wrapped Ether',
        decimals: 18,
        verified: true,
      },
      token1: {
        chainId: 1,
        address: '0xtoken1',
        symbol: 'USDC',
        name: 'USD Coin',
        decimals: 6,
        verified: true,
      },
      feeTier: 3000,
      tickSpacing: 60,
      currentTick: -30,
      currentSqrtPriceX96: '79228162514264337593543950336',
      currentLiquidity: '123456789',
    });
  });

  it('returns an empty array when the subgraph returns no pools', async () => {
    fetchMock.mockResolvedValue(response({ data: { pools: [] } }));

    await expect(queryPoolsByToken(1, '0xabc')).resolves.toEqual([]);
  });

  it('returns an empty array and logs when the subgraph reports GraphQL errors', async () => {
    fetchMock.mockResolvedValue(response({ errors: [{ message: 'bad query' }] }));

    await expect(queryPoolsByToken(1, '0xabc')).resolves.toEqual([]);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorMessage()).toBe('GraphQL errors: [{"message":"bad query"}]');
  });
});

describe('queryPool', () => {
  it('posts the Pool query and maps the pool fields', async () => {
    fetchMock.mockResolvedValue(
      response({ data: { pool: graphPool({ feeTier: '500' }) } }),
    );

    const pool = await queryPool(1, '0xABC');

    const body = requestBody();
    expect(body.query).toContain('query Pool(');
    expect(body.variables).toEqual({ id: '0xabc' });
    expect(pool).toEqual({
      chainId: 1,
      address: '0xpool',
      token0: {
        chainId: 1,
        address: '0xtoken0',
        symbol: 'WETH',
        name: 'Wrapped Ether',
        decimals: 18,
        verified: true,
      },
      token1: {
        chainId: 1,
        address: '0xtoken1',
        symbol: 'USDC',
        name: 'USD Coin',
        decimals: 6,
        verified: true,
      },
      feeTier: 500,
      tickSpacing: 10,
      currentTick: -200000,
      currentSqrtPriceX96: '79228162514264337593543950336',
      currentLiquidity: '123456789',
    });
  });

  it('returns null when the subgraph has no pool for the id', async () => {
    fetchMock.mockResolvedValue(response({ data: { pool: null } }));

    await expect(queryPool(1, '0xmissing')).resolves.toBeNull();
  });

  it('returns null and logs when the HTTP response is not ok', async () => {
    fetchMock.mockResolvedValue(
      response({}, { ok: false, status: 502, statusText: 'Bad Gateway' }),
    );

    await expect(queryPool(1, '0xabc')).resolves.toBeNull();
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorMessage()).toBe('Subgraph request failed: Bad Gateway');
  });

  it('returns null when the response payload is missing data', async () => {
    fetchMock.mockResolvedValue(response({}));

    await expect(queryPool(1, '0xabc')).resolves.toBeNull();
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });
});

describe('queryPoolDayData', () => {
  it('passes the pool and time range and maps daily snapshots', async () => {
    const day = {
      date: '1700000000',
      tick: '-120',
      sqrtPriceX96: '79228162514264337593543950336',
      liquidity: '555000',
      volumeUSD: '1234.56',
      feesUSD: '12.34',
      tvlUSD: '99999.50',
      token0Price: '1.5',
      token1Price: '0.6667',
    };
    fetchMock.mockResolvedValue(response({ data: { poolDayDatas: [day] } }));

    const snapshots = await queryPoolDayData(1, '0xPOOL', 1000, 2000);

    const body = requestBody();
    expect(body.query).toContain('query PoolDayData');
    expect(body.variables).toEqual({ pool: '0xpool', startTime: 1000, endTime: 2000 });
    expect(snapshots).toEqual([
      {
        timestamp: 1700000000 * 1000,
        blockNumber: 0,
        tick: -120,
        sqrtPriceX96: '79228162514264337593543950336',
        liquidity: '555000',
        token0Price: 1.5,
        token1Price: 0.6667,
        volumeUSD24h: 1234.56,
        feesUSD24h: 12.34,
        tvlUSD: 99999.5,
        dataConfidence: 1.0,
      },
    ]);
  });

  it('returns an empty array when no day data exists', async () => {
    fetchMock.mockResolvedValue(response({ data: { poolDayDatas: [] } }));

    await expect(queryPoolDayData(1, '0xpool', 1, 2)).resolves.toEqual([]);
  });

  it('returns an empty array and logs when the request rejects', async () => {
    fetchMock.mockRejectedValue(new Error('socket hang up'));

    await expect(queryPoolDayData(1, '0xpool', 1, 2)).resolves.toEqual([]);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorMessage()).toBe('socket hang up');
  });
});

describe('queryTopPools', () => {
  it('posts the TopPools query with the requested limit and maps pools', async () => {
    fetchMock.mockResolvedValue(
      response({ data: { pools: [graphPool({ id: '0xtop', feeTier: '10000' })] } }),
    );

    const pools = await queryTopPools(42161, 5);

    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://api.thegraph.com/subgraphs/name/ianlapham/uniswap-arbitrum-one',
    );
    const body = requestBody();
    expect(body.query).toContain('query TopPools');
    expect(body.variables).toEqual({ first: 5 });
    expect(pools).toHaveLength(1);
    expect(pools[0]).toMatchObject({
      chainId: 42161,
      address: '0xtop',
      feeTier: 10000,
      tickSpacing: 200,
      currentTick: -200000,
    });
  });

  it('defaults the limit to 100', async () => {
    fetchMock.mockResolvedValue(response({ data: { pools: [] } }));

    await expect(queryTopPools(1)).resolves.toEqual([]);
    expect(requestBody().variables).toEqual({ first: 100 });
  });

  it('returns an empty array and logs when the payload is malformed', async () => {
    fetchMock.mockResolvedValue(response({ data: {} }));

    await expect(queryTopPools(1, 10)).resolves.toEqual([]);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });
});

describe('queryToken', () => {
  it('posts the Token query and maps metadata', async () => {
    fetchMock.mockResolvedValue(
      response({
        data: {
          token: {
            id: '0xtoken',
            symbol: 'UNI',
            name: 'Uniswap',
            decimals: '18',
            volumeUSD: '5',
            txCount: '7',
          },
        },
      }),
    );

    const result = await queryToken(1, '0xTOKEN');

    const body = requestBody();
    expect(body.query).toContain('query Token(');
    expect(body.variables).toEqual({ id: '0xtoken' });
    expect(result).toEqual({
      chainId: 1,
      address: '0xtoken',
      symbol: 'UNI',
      name: 'Uniswap',
      decimals: 18,
      verified: true,
    });
  });

  it('returns null when the token does not exist', async () => {
    fetchMock.mockResolvedValue(response({ data: { token: null } }));

    await expect(queryToken(1, '0xmissing')).resolves.toBeNull();
  });

  it('returns null and logs when the HTTP response is not ok', async () => {
    fetchMock.mockResolvedValue(
      response({}, { ok: false, status: 500, statusText: 'Internal Server Error' }),
    );

    await expect(queryToken(1, '0xabc')).resolves.toBeNull();
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorMessage()).toBe('Subgraph request failed: Internal Server Error');
  });
});

describe('unsupported chains', () => {
  it('rejects every query before fetching when the chain has no subgraph', async () => {
    await expect(queryPoolsByToken(999, '0xabc')).rejects.toThrow('No subgraph URL for chain 999');
    await expect(queryPool(999, '0xabc')).rejects.toThrow('No subgraph URL for chain 999');
    await expect(queryPoolDayData(999, '0xabc', 1, 2)).rejects.toThrow(
      'No subgraph URL for chain 999',
    );
    await expect(queryTopPools(999)).rejects.toThrow('No subgraph URL for chain 999');
    await expect(queryToken(999, '0xabc')).rejects.toThrow('No subgraph URL for chain 999');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('calculatePoolMetrics', () => {
  it('returns zeros for an empty snapshot list', () => {
    expect(calculatePoolMetrics([])).toEqual({
      avgVolume: 0,
      avgFees: 0,
      avgLiquidity: 0,
      priceVolatility: 0,
    });
  });

  it('averages volume, fees and TVL across snapshots', () => {
    const result = calculatePoolMetrics([
      snapshot({ volumeUSD24h: 100, feesUSD24h: 10, tvlUSD: 1000, token0Price: 2 }),
      snapshot({ volumeUSD24h: 300, feesUSD24h: 30, tvlUSD: 3000, token0Price: 2 }),
    ]);

    expect(result).toEqual({
      avgVolume: 200,
      avgFees: 20,
      avgLiquidity: 2000,
      priceVolatility: 0,
    });
  });

  it('treats NaN volume, fee and TVL values as zero', () => {
    const result = calculatePoolMetrics([
      snapshot({ volumeUSD24h: 100, feesUSD24h: 20, tvlUSD: 500, token0Price: 1 }),
      snapshot({
        volumeUSD24h: Number.NaN,
        feesUSD24h: Number.NaN,
        tvlUSD: Number.NaN,
        token0Price: 1,
      }),
    ]);

    expect(result).toEqual({
      avgVolume: 50,
      avgFees: 10,
      avgLiquidity: 250,
      priceVolatility: 0,
    });
  });

  it('annualises price volatility from log returns', () => {
    const result = calculatePoolMetrics([
      snapshot({ token0Price: 1 }),
      snapshot({ token0Price: 2 }),
      snapshot({ token0Price: 1 }),
    ]);

    // returns are ±ln(2), so the RMS return is ln(2) and the annualised
    // volatility is ln(2) * sqrt(365)
    expect(result.priceVolatility).toBeCloseTo(Math.log(2) * Math.sqrt(365), 10);
  });
});
