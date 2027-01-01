import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CACHE_TTL } from '../lib/constants';
import {
  cachedQueryPool,
  cachedQueryPoolDayData,
  cachedQueryPoolsByToken,
  cacheClear,
  cacheDelete,
  cacheGet,
  cacheKeys,
  cacheSet,
  cacheStats,
  fetchWithCache,
  getBacktestCacheKey,
  getHistoricalCacheKey,
  getPoolCacheKey,
  getPoolStateCacheKey,
  getPositionCacheKey,
  getSimulationCacheKey,
  getTokenCacheKey,
  memoizeWithCache,
} from '../lib/data/cache';

let fetchMock: ReturnType<typeof vi.fn>;

const subgraphResponse = (body: unknown, init: { ok?: boolean; status?: number; statusText?: string } = {}) => ({
  ok: init.ok ?? true,
  status: init.status ?? 200,
  statusText: init.statusText ?? 'OK',
  json: async () => body,
});

const token0 = { id: '0xtoken0', symbol: 'USDC', name: 'USD Coin', decimals: '6' };
const token1 = { id: '0xtoken1', symbol: 'WETH', name: 'Wrapped Ether', decimals: '18' };

beforeEach(() => {
  cacheClear();
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cacheClear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.doUnmock('../lib/data/rpc');
  vi.resetModules();
});

describe('basic cache operations', () => {
  it('returns undefined for a key that was never set', () => {
    expect(cacheGet('missing')).toBeUndefined();
  });

  it('round-trips objects and falsy values', () => {
    cacheSet('obj', { a: 1 }, 10_000);
    cacheSet('zero', 0, 10_000);
    cacheSet('empty', '', 10_000);
    cacheSet('nil', null, 10_000);
    cacheSet('flag', false, 10_000);

    expect(cacheGet('obj')).toEqual({ a: 1 });
    expect(cacheGet('zero')).toBe(0);
    expect(cacheGet('empty')).toBe('');
    expect(cacheGet('nil')).toBeNull();
    expect(cacheGet('flag')).toBe(false);
  });

  it('treats an entry as live until Date.now() passes expiresAt', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    cacheSet('k', 'v', 500);

    // expiresAt = 1500; expiry check is `now > expiresAt`
    now.mockReturnValue(1_500);
    expect(cacheGet('k')).toBe('v');

    now.mockReturnValue(1_501);
    expect(cacheGet('k')).toBeUndefined();
  });

  it('deletes expired entries on read', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    cacheSet('stale', 1, 100);
    expect(cacheKeys()).toEqual(['stale']);

    now.mockReturnValue(10_101);
    expect(cacheGet('stale')).toBeUndefined();
    expect(cacheKeys()).toEqual([]);
  });

  it('cacheDelete removes one key and is a no-op for missing keys', () => {
    cacheSet('a', 1, 10_000);
    cacheSet('b', 2, 10_000);

    cacheDelete('a');
    cacheDelete('does-not-exist');

    expect(cacheGet('a')).toBeUndefined();
    expect(cacheGet('b')).toBe(2);
  });

  it('cacheClear empties the store', () => {
    cacheSet('a', 1, 10_000);
    cacheSet('b', 2, 10_000);
    cacheClear();
    expect(cacheKeys()).toEqual([]);
    expect(cacheGet('a')).toBeUndefined();
  });
});

describe('cacheKeys and cacheStats', () => {
  it('lists all keys and filters by substring pattern', () => {
    cacheSet('token:1:0xa', 1, 10_000);
    cacheSet('token:42161:0xb', 2, 10_000);
    cacheSet('pool:1:0xc', 3, 10_000);

    expect(cacheKeys().sort()).toEqual(['pool:1:0xc', 'token:1:0xa', 'token:42161:0xb']);
    expect(cacheKeys('token:')).toEqual(['token:1:0xa', 'token:42161:0xb']);
    expect(cacheKeys('42161')).toEqual(['token:42161:0xb']);
    expect(cacheKeys('nope')).toEqual([]);
  });

  it('reports store size with placeholder hit/miss rates', () => {
    expect(cacheStats()).toEqual({ size: 0, hitRate: 0, missRate: 0 });
    cacheSet('a', 1, 10_000);
    cacheSet('b', 2, 10_000);
    expect(cacheStats()).toEqual({ size: 2, hitRate: 0, missRate: 0 });
  });
});

describe('cache key generators', () => {
  it('lowercases addresses and keeps the remaining segments intact', () => {
    expect(getTokenCacheKey(1, '0xAbCd')).toBe('token:1:0xabcd');
    expect(getPoolCacheKey(42161, '0xABCDEF')).toBe('pool:42161:0xabcdef');
    expect(getPoolStateCacheKey(8453, '0xAbC')).toBe('pool-state:8453:0xabc');
    expect(getPositionCacheKey(1, 'Pos-ABC')).toBe('position:1:Pos-ABC');
    expect(getHistoricalCacheKey(1, '0xPOOL', 100, 200)).toBe('historical:1:0xpool:100:200');
    expect(getSimulationCacheKey('0xPOOL', 'Hash1')).toBe('simulation:0xpool:Hash1');
    expect(getBacktestCacheKey('0xPOOL', '2024-01-01', '2024-02-01', 'h')).toBe(
      'backtest:0xpool:2024-01-01:2024-02-01:h',
    );
  });
});

describe('fetchWithCache', () => {
  it('calls the fetcher on a miss, caches the value and serves the hit', async () => {
    const fetchFn = vi.fn(async () => ({ value: 42 }));

    const first = await fetchWithCache('key', fetchFn, 10_000);
    const second = await fetchWithCache('key', fetchFn, 10_000);

    expect(first).toEqual({ value: 42 });
    expect(second).toEqual({ value: 42 });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(cacheGet('key')).toEqual({ value: 42 });
  });

  it('treats cached falsy values other than undefined as hits', async () => {
    const fetchZero = vi.fn(async () => 0);
    expect(await fetchWithCache('zero', fetchZero, 10_000)).toBe(0);
    expect(await fetchWithCache('zero', fetchZero, 10_000)).toBe(0);
    expect(fetchZero).toHaveBeenCalledTimes(1);

    const fetchNull = vi.fn(async () => null);
    expect(await fetchWithCache('null', fetchNull, 10_000)).toBeNull();
    expect(await fetchWithCache('null', fetchNull, 10_000)).toBeNull();
    expect(fetchNull).toHaveBeenCalledTimes(1);
  });

  it('does not treat a cached undefined as a hit', async () => {
    const fetchUndefined = vi.fn(async () => undefined);
    await fetchWithCache('undef', fetchUndefined, 10_000);
    await fetchWithCache('undef', fetchUndefined, 10_000);
    expect(fetchUndefined).toHaveBeenCalledTimes(2);
  });

  it('refetches after the TTL elapses', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(2_000);
    const fetchFn = vi.fn(async () => 'fresh');

    await fetchWithCache('ttl', fetchFn, 1_000);
    now.mockReturnValue(3_000); // expiresAt, still live (strict >)
    await fetchWithCache('ttl', fetchFn, 1_000);
    expect(fetchFn).toHaveBeenCalledTimes(1);

    now.mockReturnValue(3_001);
    await fetchWithCache('ttl', fetchFn, 1_000);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('propagates a rejected fetch and does not cache the failure', async () => {
    const fetchFn = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('upstream down'))
      .mockResolvedValueOnce('ok');

    await expect(fetchWithCache('err', fetchFn, 10_000)).rejects.toThrow('upstream down');
    expect(cacheGet('err')).toBeUndefined();
    await expect(fetchWithCache('err', fetchFn, 10_000)).resolves.toBe('ok');
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
});

describe('memoizeWithCache', () => {
  it('keys entries by keyFn output and forwards arguments', async () => {
    const add = vi.fn(async (a: number, b: number) => a + b);
    const memoized = memoizeWithCache(add, (a, b) => `sum:${a}:${b}`, 10_000);

    expect(await memoized(1, 2)).toBe(3);
    expect(await memoized(1, 2)).toBe(3);
    expect(add).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledWith(1, 2);

    expect(await memoized(2, 3)).toBe(5);
    expect(add).toHaveBeenCalledTimes(2);
    expect(cacheKeys('sum:')).toEqual(['sum:1:2', 'sum:2:3']);
  });

  it('re-invokes the wrapped function after a rejection', async () => {
    const fn = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce('done');
    const memoized = memoizeWithCache(fn, () => 'fixed-key', 10_000);

    await expect(memoized()).rejects.toThrow('boom');
    await expect(memoized()).resolves.toBe('done');
    await expect(memoized()).resolves.toBe('done');
    expect(fn).toHaveBeenCalledTimes(2);
  });
});

describe('predefined subgraph-backed cached fetchers', () => {
  it('cachedQueryPoolsByToken caches by lowercased chain + token address', async () => {
    fetchMock.mockResolvedValue(
      subgraphResponse({
        data: {
          pools: [
            {
              id: '0xpool',
              token0,
              token1,
              feeTier: '3000',
              tick: '123',
              sqrtPriceX96: '99',
              liquidity: '1000',
            },
          ],
        },
      }),
    );

    const first = await cachedQueryPoolsByToken(1, '0xTOKEN');
    const second = await cachedQueryPoolsByToken(1, '0xtoken');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.thegraph.com/subgraphs/name/uniswap/uniswap-v3');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(JSON.parse(init.body).variables).toEqual({ token: '0xtoken' });
    expect(first).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          chainId: 1,
          address: '0xpool',
          feeTier: 3000,
          tickSpacing: 60,
          currentTick: 123,
        }),
      ]),
    );
    expect(second).toEqual(first);
    expect(cacheGet('pools-by-token:1:0xtoken')).toEqual(first);
  });

  it('cachedQueryPool caches by chain + lowercased pool address', async () => {
    fetchMock.mockResolvedValue(
      subgraphResponse({
        data: {
          pool: {
            id: '0xpool',
            token0,
            token1,
            feeTier: '500',
            tick: '-5',
            sqrtPriceX96: '77',
            liquidity: '5',
          },
        },
      }),
    );

    const first = await cachedQueryPool(42161, '0xPOOL');
    const second = await cachedQueryPool(42161, '0xpool');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://api.thegraph.com/subgraphs/name/ianlapham/uniswap-arbitrum-one',
    );
    expect(first).toMatchObject({ chainId: 42161, address: '0xpool', feeTier: 500, tickSpacing: 10 });
    expect(second).toEqual(first);
    expect(cacheGet('pool:42161:0xpool')).toEqual(first);
  });

  it('cachedQueryPool resolves null on a GraphQL error and memoizes that null per key', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockResolvedValue(subgraphResponse({ errors: [{ message: 'bad query' }] }));

    await expect(cachedQueryPool(1, '0xbad')).resolves.toBeNull();
    expect(errorSpy).toHaveBeenCalled();
    // queryPool swallows the GraphQL error and returns null, which the memoizer caches.
    expect(cacheGet('pool:1:0xbad')).toBeNull();

    await expect(cachedQueryPool(1, '0xbad')).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // A different pool address is a distinct key and still hits the network.
    fetchMock.mockResolvedValue(
      subgraphResponse({
        data: {
          pool: {
            id: '0xgood',
            token0,
            token1,
            feeTier: '3000',
            tick: '0',
            sqrtPriceX96: '1',
            liquidity: '1',
          },
        },
      }),
    );
    await expect(cachedQueryPool(1, '0xgood')).resolves.toMatchObject({ address: '0xgood' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('cachedQueryPoolDayData caches by historical key and refetches after its TTL', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    fetchMock.mockResolvedValue(
      subgraphResponse({
        data: {
          poolDayDatas: [
            {
              date: 1_700_000_000,
              tick: '10',
              sqrtPriceX96: '1',
              liquidity: '2',
              token0Price: '1.5',
              token1Price: '0.5',
              volumeUSD: '100',
              feesUSD: '3',
              tvlUSD: '1000',
            },
          ],
        },
      }),
    );

    const snapshots = await cachedQueryPoolDayData(1, '0xPOOL', 100, 200);

    expect(snapshots).toEqual([
      expect.objectContaining({
        timestamp: 1_700_000_000_000,
        tick: 10,
        token0Price: 1.5,
        token1Price: 0.5,
        volumeUSD24h: 100,
        feesUSD24h: 3,
        tvlUSD: 1000,
      }),
    ]);
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://api.thegraph.com/subgraphs/name/uniswap/uniswap-v3',
    );
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).variables).toEqual({
      pool: '0xpool',
      startTime: 100,
      endTime: 200,
    });
    expect(cacheGet('historical:1:0xpool:100:200')).toEqual(snapshots);

    // Same key inside the HISTORICAL_DATA TTL is a cache hit.
    now.mockReturnValue(1_000_000 + CACHE_TTL.HISTORICAL_DATA - 1);
    await cachedQueryPoolDayData(1, '0xpool', 100, 200);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Different endTime is a distinct key.
    await cachedQueryPoolDayData(1, '0xpool', 100, 300);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Exactly at expiresAt the entry is still live (expiry check is strict >).
    now.mockReturnValue(1_000_000 + CACHE_TTL.HISTORICAL_DATA);
    await cachedQueryPoolDayData(1, '0xpool', 100, 200);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // One millisecond past expiresAt the original key refetches.
    now.mockReturnValue(1_000_000 + CACHE_TTL.HISTORICAL_DATA + 1);
    await cachedQueryPoolDayData(1, '0xpool', 100, 200);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

describe('predefined rpc-backed cached fetchers', () => {
  it('memoizes token metadata for TOKEN_METADATA and pool state for POOL_STATE', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(5_000);
    const token = {
      chainId: 1,
      address: '0xabc',
      symbol: 'WETH',
      name: 'Wrapped Ether',
      decimals: 18,
      verified: true,
    };
    const poolState = {
      chainId: 1,
      address: '0xpool',
      currentTick: 10,
      currentSqrtPriceX96: '1',
      currentLiquidity: '2',
      token0Price: 1,
      token1Price: 1,
    };
    const fetchTokenMetadata = vi.fn(async () => token);
    const fetchPoolState = vi.fn(async () => poolState);

    vi.resetModules();
    vi.doMock('../lib/data/rpc', () => ({ fetchTokenMetadata, fetchPoolState }));
    const cache = await import('../lib/data/cache');

    const t1 = await cache.cachedFetchTokenMetadata(1, '0xABC');
    const t2 = await cache.cachedFetchTokenMetadata(1, '0xabc');
    expect(t1).toEqual(token);
    expect(t2).toEqual(token);
    expect(fetchTokenMetadata).toHaveBeenCalledTimes(1);
    expect(cache.cacheGet('token:1:0xabc')).toEqual(token);

    await cache.cachedFetchPoolState(1, '0xPOOL');
    now.mockReturnValue(5_000 + CACHE_TTL.POOL_STATE);
    await cache.cachedFetchPoolState(1, '0xpool');
    expect(fetchPoolState).toHaveBeenCalledTimes(1);

    now.mockReturnValue(5_000 + CACHE_TTL.POOL_STATE + 1);
    await cache.cachedFetchPoolState(1, '0xpool');
    expect(fetchPoolState).toHaveBeenCalledTimes(2);

    // Token metadata TTL is 24h: still cached well after POOL_STATE expired.
    now.mockReturnValue(5_000 + CACHE_TTL.TOKEN_METADATA);
    await cache.cachedFetchTokenMetadata(1, '0xabc');
    expect(fetchTokenMetadata).toHaveBeenCalledTimes(1);
    now.mockReturnValue(5_000 + CACHE_TTL.TOKEN_METADATA + 1);
    await cache.cachedFetchTokenMetadata(1, '0xabc');
    expect(fetchTokenMetadata).toHaveBeenCalledTimes(2);
  });
});
