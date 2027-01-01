import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/data/rpc', () => ({
  fetchPoolData: vi.fn(),
  getPoolFromFactory: vi.fn(),
  fetchTokenMetadata: vi.fn(),
}));

vi.mock('../lib/data/defillama', () => ({
  getPoolMetrics: vi.fn(),
  fetchDefiLlamaPools: vi.fn(),
}));

import { fetchPoolData, getPoolFromFactory, fetchTokenMetadata } from '../lib/data/rpc';
import { getPoolMetrics, fetchDefiLlamaPools } from '../lib/data/defillama';
import type { DefiLlamaPool } from '../lib/data/defillama';
import type { Pool, Token } from '../types';
import {
  clearPoolCache,
  discoverPool,
  findPool,
  findPoolWithFeeTier,
  getKnownPool,
  getPool,
  getPoolByAddress,
  getPoolMetricsData,
  getPoolsByToken,
  getTopPools,
  searchPools,
  validateToken,
} from '../lib/data/pools';

// Mainnet quote tokens as listed in COMMON_QUOTE_TOKENS.
const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
const USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const USDT = '0xdac17f958d2ee523a2206206994597c13d831ec7';
const WBTC = '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599';
const DAI = '0x6b175474e89094c44da98b954eedeac495271d0f';

const KNOWN_POOL_ADDRESS = '0x88e6a0c2ddd26feeb64f039a2c4122fcb7f78a72';

const hexAddress = (byte: string): string => '0x' + byte.repeat(20);

const makeToken = (chainId: number, address: string, symbol: string): Token => ({
  chainId,
  address: address.toLowerCase(),
  symbol,
  name: symbol,
  decimals: 18,
  verified: true,
});

const makePoolData = (chainId: number, address: string, over: Partial<Pool> = {}): Pool => ({
  chainId,
  address: address.toLowerCase(),
  token0: makeToken(chainId, USDC, 'USDC'),
  token1: makeToken(chainId, WETH, 'WETH'),
  feeTier: 3000,
  tickSpacing: 60,
  currentTick: 100,
  currentSqrtPriceX96: '79228162514264337593543950336',
  currentLiquidity: '999',
  ...over,
});

const makeLlamaPool = (over: Partial<DefiLlamaPool> = {}): DefiLlamaPool => ({
  pool: 'Ethereum:0xdefault',
  chain: 'Ethereum',
  project: 'uniswap-v3',
  symbol: 'USDC/WETH',
  tvlUsd: 100,
  ...over,
});

beforeEach(() => {
  clearPoolCache();
  vi.mocked(fetchPoolData).mockReset();
  vi.mocked(getPoolFromFactory).mockReset();
  vi.mocked(fetchTokenMetadata).mockReset();
  vi.mocked(getPoolMetrics).mockReset();
  vi.mocked(fetchDefiLlamaPools).mockReset();

  vi.mocked(fetchPoolData).mockImplementation(async (chainId, address) =>
    makePoolData(chainId, address),
  );
  vi.mocked(getPoolMetrics).mockResolvedValue(null as never);
  vi.mocked(fetchDefiLlamaPools).mockResolvedValue([]);
});

afterEach(() => {
  vi.restoreAllMocks();
  clearPoolCache();
});

describe('findPool', () => {
  it('lowercases and sorts token addresses before querying the factory', async () => {
    vi.mocked(getPoolFromFactory).mockResolvedValue('0xpool');

    const result = await findPool(1, WETH.toUpperCase().replace('0X', '0x'), USDC);

    expect(result).toBe('0xpool');
    expect(getPoolFromFactory).toHaveBeenCalledWith(1, USDC, WETH, 3000);
  });

  it('preserves an already-sorted pair and forwards a custom fee tier', async () => {
    vi.mocked(getPoolFromFactory).mockResolvedValue(null);

    const result = await findPool(42161, USDC, WETH, 500);

    expect(result).toBeNull();
    expect(getPoolFromFactory).toHaveBeenCalledWith(42161, USDC, WETH, 500);
  });
});

describe('findPoolWithFeeTier', () => {
  it('returns the first existing pool in fee-tier probe order', async () => {
    vi.mocked(getPoolFromFactory).mockImplementation(async (_chainId, _t0, _t1, fee) =>
      fee === 500 ? '0xpool500' : null,
    );

    const result = await findPoolWithFeeTier(1, USDC, WETH);

    expect(result).toEqual({ address: '0xpool500', feeTier: 500 });
    expect(vi.mocked(getPoolFromFactory).mock.calls.map((call) => call[3])).toEqual([3000, 500]);
  });

  it('tries all fee tiers in order and returns null when none exist', async () => {
    vi.mocked(getPoolFromFactory).mockResolvedValue(null);

    const result = await findPoolWithFeeTier(1, USDC, WETH);

    expect(result).toBeNull();
    expect(vi.mocked(getPoolFromFactory).mock.calls.map((call) => call[3])).toEqual([
      3000, 500, 10000, 100,
    ]);
  });
});

describe('getPool', () => {
  const POOL_ADDRESS = '0x' + 'AB'.repeat(20);

  it('merges on-chain pool data with DeFi Llama metrics', async () => {
    vi.mocked(getPoolMetrics).mockResolvedValue({
      tvlUsd: 500,
      volumeUsd1d: 20,
      apy: 0.15,
    });

    const pool = await getPool(1, POOL_ADDRESS);

    expect(pool).toEqual({
      ...makePoolData(1, POOL_ADDRESS),
      tvlUSD: 500,
      volumeUSD24h: 20,
      feesUSD24h: 0,
      apr: 0.15,
    });
    expect(getPoolMetrics).toHaveBeenCalledWith(1, POOL_ADDRESS);
  });

  it('defaults volume and APR to zero and keeps TVL when metrics are partial', async () => {
    vi.mocked(getPoolMetrics).mockResolvedValue({ tvlUsd: 123 } as never);

    const pool = await getPool(1, POOL_ADDRESS);

    expect(pool.tvlUSD).toBe(123);
    expect(pool.volumeUSD24h).toBe(0);
    expect(pool.feesUSD24h).toBe(0);
    expect(pool.apr).toBe(0);
  });

  it('returns pool data without metrics when DeFi Llama has no entry', async () => {
    vi.mocked(getPoolMetrics).mockResolvedValue(null as never);

    const pool = await getPool(1, POOL_ADDRESS);

    expect(pool).toEqual(makePoolData(1, POOL_ADDRESS));
    expect(pool.tvlUSD).toBeUndefined();
  });

  it('tolerates a DeFi Llama failure and still returns the on-chain pool', async () => {
    vi.mocked(getPoolMetrics).mockRejectedValue(new Error('llama down'));

    const pool = await getPool(1, POOL_ADDRESS);

    expect(pool).toEqual(makePoolData(1, POOL_ADDRESS));
    expect(pool.tvlUSD).toBeUndefined();
  });

  it('throws when on-chain pool data cannot be fetched', async () => {
    vi.mocked(fetchPoolData).mockResolvedValue(null);

    await expect(getPool(1, POOL_ADDRESS)).rejects.toThrow(
      `Failed to fetch pool data for ${POOL_ADDRESS}`,
    );
  });

  it('serves cache hits within the TTL and refetches once it expires', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);

    const first = await getPool(1, POOL_ADDRESS);
    now.mockReturnValue(1_000_000 + 29_999);
    const cached = await getPool(1, POOL_ADDRESS);

    expect(cached).toBe(first);
    expect(fetchPoolData).toHaveBeenCalledTimes(1);

    now.mockReturnValue(1_000_000 + 30_000);
    const refetched = await getPool(1, POOL_ADDRESS);

    expect(refetched).not.toBe(first);
    expect(fetchPoolData).toHaveBeenCalledTimes(2);
  });

  it('uses a case-insensitive cache key', async () => {
    await getPool(1, POOL_ADDRESS);
    const again = await getPool(1, POOL_ADDRESS.toLowerCase());

    expect(fetchPoolData).toHaveBeenCalledTimes(1);
    expect(again.address).toBe(POOL_ADDRESS.toLowerCase());
  });

  it('clearPoolCache forces the next call to refetch', async () => {
    await getPool(1, POOL_ADDRESS);
    clearPoolCache();
    await getPool(1, POOL_ADDRESS);

    expect(fetchPoolData).toHaveBeenCalledTimes(2);
  });
});

describe('discoverPool', () => {
  it('uses the explicit fee tier and fetches the pool when it exists', async () => {
    vi.mocked(getPoolFromFactory).mockResolvedValue('0xpool');

    const pool = await discoverPool(1, USDC, WETH, 500);

    expect(pool?.address).toBe('0xpool');
    expect(getPoolFromFactory).toHaveBeenCalledWith(1, USDC, WETH, 500);
    expect(fetchPoolData).toHaveBeenCalledWith(1, '0xpool');
  });

  it('returns null when the explicit fee tier has no pool', async () => {
    vi.mocked(getPoolFromFactory).mockResolvedValue(null);

    const pool = await discoverPool(1, USDC, WETH, 500);

    expect(pool).toBeNull();
    expect(fetchPoolData).not.toHaveBeenCalled();
  });

  it('probes fee tiers when no fee tier is supplied', async () => {
    vi.mocked(getPoolFromFactory).mockImplementation(async (_chainId, _t0, _t1, fee) =>
      fee === 10000 ? '0xpool10000' : null,
    );

    const pool = await discoverPool(1, USDC, WETH);

    expect(pool?.address).toBe('0xpool10000');
    expect(vi.mocked(getPoolFromFactory).mock.calls.map((call) => call[3])).toEqual([
      3000, 500, 10000,
    ]);
  });

  it('returns null when no fee tier produces a pool', async () => {
    vi.mocked(getPoolFromFactory).mockResolvedValue(null);

    const pool = await discoverPool(1, USDC, WETH);

    expect(pool).toBeNull();
    expect(fetchPoolData).not.toHaveBeenCalled();
  });
});

describe('getPoolByAddress', () => {
  it('returns the live pool on success without warning', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const pool = await getPoolByAddress(1, KNOWN_POOL_ADDRESS);

    expect(pool.address).toBe(KNOWN_POOL_ADDRESS);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('falls back to the static known pool and logs the failure message', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(fetchPoolData).mockResolvedValue(null);

    const pool = await getPoolByAddress(1, KNOWN_POOL_ADDRESS);

    expect(pool).toEqual(getKnownPool(1, KNOWN_POOL_ADDRESS));
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toContain('[pools] RPC fetch failed');
    expect(warnSpy.mock.calls[0][1]).toContain('Failed to fetch pool data');
  });

  it('rethrows for unknown pools on chains without a static fallback', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(fetchPoolData).mockResolvedValue(null);

    await expect(getPoolByAddress(42161, KNOWN_POOL_ADDRESS)).rejects.toThrow(
      `Failed to fetch pool data for ${KNOWN_POOL_ADDRESS}`,
    );
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe('validateToken', () => {
  it('returns token metadata from the RPC layer', async () => {
    const token = makeToken(1, USDC, 'USDC');
    vi.mocked(fetchTokenMetadata).mockResolvedValue(token);

    await expect(validateToken(1, USDC)).resolves.toEqual(token);
    expect(fetchTokenMetadata).toHaveBeenCalledWith(1, USDC);
  });

  it('wraps metadata failures with the offending address', async () => {
    vi.mocked(fetchTokenMetadata).mockRejectedValue(new Error('call reverted'));

    await expect(validateToken(1, '0xbad')).rejects.toThrow(
      'Invalid token address 0xbad: Error: call reverted',
    );
  });
});

describe('getTopPools', () => {
  it('filters to V3, sorts by TVL descending, applies the limit and maps symbols', async () => {
    vi.mocked(fetchDefiLlamaPools).mockResolvedValue([
      makeLlamaPool({
        pool: 'u-low',
        project: 'Uniswap-V3',
        symbol: 'USDC/WETH',
        tvlUsd: 100,
        poolMeta: '0.05%',
        underlyingTokens: [USDC.toUpperCase().replace('0X', '0x'), WETH],
        apy: 0.05,
        volumeUsd1d: 10,
      }),
      makeLlamaPool({
        pool: 'u-high',
        project: 'uniswap-v3-extra',
        symbol: 'WBTC-ETH',
        tvlUsd: 400,
        poolMeta: '0.01%',
        underlyingTokens: [WBTC, WETH],
      }),
      makeLlamaPool({
        pool: 'u-sparse',
        project: 'uniswap-v3',
        symbol: undefined as never,
        tvlUsd: undefined as never,
        poolMeta: undefined,
        underlyingTokens: undefined,
      }),
      makeLlamaPool({ pool: 'u-sushi', project: 'sushi', tvlUsd: 9999 }),
      makeLlamaPool({ pool: 'u-no-project', project: undefined as never, tvlUsd: 9000 }),
    ]);

    const pools = await getTopPools(1, 2);

    expect(pools.map((p) => p.address)).toEqual(['u-high', 'u-low']);

    const high = pools[0];
    expect(high.feeTier).toBe(100);
    expect(high.tickSpacing).toBe(1);
    expect(high.token0).toEqual({
      chainId: 1,
      address: WBTC,
      symbol: 'WBTC',
      name: 'WBTC',
      decimals: 18,
    });
    expect(high.token1).toEqual({
      chainId: 1,
      address: WETH,
      symbol: 'ETH',
      name: 'ETH',
      decimals: 18,
    });

    const low = pools[1];
    expect(low.token0.address).toBe(USDC);
    expect(low.token0.symbol).toBe('USDC');
    expect(low.token1.address).toBe(WETH);
    expect(low.token1.symbol).toBe('WETH');
    expect(low.tvlUSD).toBe(100);
    expect(low.volumeUSD24h).toBe(10);
    expect(low.apr).toBe(0.05);
  });

  it('maps symbol separators, missing metadata and fee-tier fallbacks', async () => {
    vi.mocked(fetchDefiLlamaPools).mockResolvedValue([
      makeLlamaPool({ pool: 'p-001', symbol: 'AAA/BBB', poolMeta: '0.01%', tvlUsd: 700 }),
      makeLlamaPool({ pool: 'p-03', symbol: 'CCC-DDD', poolMeta: '0.3%', tvlUsd: 600 }),
      makeLlamaPool({ pool: 'p-1', symbol: 'EEE/FFF', poolMeta: '1%', tvlUsd: 500 }),
      makeLlamaPool({ pool: 'p-unsupported', symbol: 'GGG/HHH', poolMeta: '7%', tvlUsd: 400 }),
      makeLlamaPool({ pool: 'p-nopercent', symbol: 'III/HHH', poolMeta: 'no percent', tvlUsd: 300 }),
      makeLlamaPool({ pool: 'p-nan', symbol: 'JJJ/HHH', poolMeta: '.%', tvlUsd: 200 }),
      makeLlamaPool({
        pool: 'p-missing',
        symbol: undefined as never,
        poolMeta: undefined,
        underlyingTokens: undefined,
        tvlUsd: 100,
      }),
    ]);

    const pools = await getTopPools(1, 10);
    const byAddress = Object.fromEntries(pools.map((p) => [p.address, p]));

    expect(byAddress['p-001']).toMatchObject({ feeTier: 100, tickSpacing: 1 });
    expect(byAddress['p-03']).toMatchObject({ feeTier: 3000, tickSpacing: 60 });
    expect(byAddress['p-03'].token0.symbol).toBe('CCC');
    expect(byAddress['p-03'].token1.symbol).toBe('DDD');
    expect(byAddress['p-1']).toMatchObject({ feeTier: 10000, tickSpacing: 200 });
    expect(byAddress['p-unsupported']).toMatchObject({ feeTier: 3000, tickSpacing: 60 });
    expect(byAddress['p-nopercent']).toMatchObject({ feeTier: 3000, tickSpacing: 60 });
    expect(byAddress['p-nan']).toMatchObject({ feeTier: 3000, tickSpacing: 60 });

    const missing = byAddress['p-missing'];
    expect(missing.feeTier).toBe(3000);
    expect(missing.tickSpacing).toBe(60);
    expect(missing.token0).toEqual({
      chainId: 1,
      address: '',
      symbol: '',
      name: '',
      decimals: 18,
    });
    expect(missing.token1).toEqual({
      chainId: 1,
      address: '',
      symbol: '',
      name: '',
      decimals: 18,
    });
  });

  it('returns at most 20 pools by default', async () => {
    vi.mocked(fetchDefiLlamaPools).mockResolvedValue(
      Array.from({ length: 22 }, (_, i) =>
        makeLlamaPool({ pool: `uuid-${i}`, tvlUsd: i + 1 }),
      ),
    );

    const pools = await getTopPools(1);

    expect(pools).toHaveLength(20);
    expect(pools[0].tvlUSD).toBe(22);
    expect(pools[19].tvlUSD).toBe(3);
  });

  it('passes through the requested chain to DeFi Llama', async () => {
    await getTopPools(42161, 5);

    expect(fetchDefiLlamaPools).toHaveBeenCalledWith(42161);
  });
});

describe('getPoolsByToken', () => {
  const TARGET = '0x' + '1A'.repeat(20);
  const TARGET_LOWER = TARGET.toLowerCase();
  const POOL_A = hexAddress('aa');
  const POOL_B = hexAddress('bb');
  const POOL_C = hexAddress('cc');

  it('returns an empty list when there are no quote tokens and DeFi Llama has no matches', async () => {
    const pools = await getPoolsByToken(999, TARGET);

    expect(pools).toEqual([]);
    expect(getPoolFromFactory).not.toHaveBeenCalled();
    expect(fetchDefiLlamaPools).toHaveBeenCalledWith(999);
  });

  it('discovers pools across quote tokens and fee tiers, dedupes and sorts by TVL', async () => {
    vi.mocked(getPoolFromFactory).mockImplementation(async (_chainId, token0, token1, fee) => {
      if (token0 !== TARGET_LOWER) return null;
      if (token1 === USDC && (fee === 500 || fee === 3000)) return POOL_A;
      if (token1 === WETH && fee === 3000) return POOL_B;
      if (token1 === DAI && fee === 100) return POOL_C;
      return null;
    });
    vi.mocked(getPoolMetrics).mockImplementation(async (_chainId, address) => {
      const normalized = address.toLowerCase();
      if (normalized === POOL_A) return { tvlUsd: 100, volumeUsd1d: 10, apy: 0.05 };
      if (normalized === POOL_B) return { tvlUsd: 300, volumeUsd1d: 30, apy: 0.2 };
      return null as never;
    });

    const pools = await getPoolsByToken(1, TARGET);

    expect(pools.map((p) => p.address)).toEqual([POOL_B, POOL_A, POOL_C]);
    expect(pools.filter((p) => p.address === POOL_A)).toHaveLength(1);
    expect(pools[0]).toMatchObject({ tvlUSD: 300, volumeUSD24h: 30, feesUSD24h: 0, apr: 0.2 });
    expect(pools[2].tvlUSD).toBeUndefined();

    const factoryCalls = vi.mocked(getPoolFromFactory).mock.calls;
    expect(factoryCalls).toHaveLength(5 * 4);
    expect(factoryCalls.every((call) => call[0] === 1 && call[1] === TARGET_LOWER)).toBe(true);
    const feesUsed = new Set(factoryCalls.map((call) => call[3]));
    expect([...feesUsed].sort((a, b) => a - b)).toEqual([100, 500, 3000, 10000]);
  });

  it('swallows per-combination discovery failures', async () => {
    vi.mocked(getPoolFromFactory).mockRejectedValue(new Error('rpc down'));

    const pools = await getPoolsByToken(1, TARGET);

    expect(pools).toEqual([]);
    expect(getPoolFromFactory).toHaveBeenCalledTimes(20);
    expect(fetchPoolData).not.toHaveBeenCalled();
  });

  it('falls back to the DeFi Llama list, skips invalid entries and returns fetched pools sorted by TVL', async () => {
    const CHAIN_WITHOUT_QUOTES = 999;
    const POOL_D = hexAddress('dd');
    const POOL_E = hexAddress('ee');
    const TOKEN_LOWER = TARGET.toLowerCase();

    vi.mocked(fetchPoolData).mockImplementation(async (chainId, address) => {
      if (address.toLowerCase() === POOL_E) return null;
      return makePoolData(chainId, address);
    });
    vi.mocked(getPoolMetrics).mockImplementation(async (_chainId, address) => {
      const normalized = address.toLowerCase();
      if (normalized === POOL_A) return { tvlUsd: 50, volumeUsd1d: 5, apy: 0.01 };
      if (normalized === POOL_B) return { tvlUsd: 500, volumeUsd1d: 50, apy: 0.1 };
      return null as never;
    });
    vi.mocked(fetchDefiLlamaPools).mockResolvedValue([
      makeLlamaPool({
        pool: `ethereum:${POOL_A}`,
        underlyingTokens: [TOKEN_LOWER.toUpperCase()],
      }),
      makeLlamaPool({
        pool: `ethereum:${POOL_A}`,
        underlyingTokens: [TOKEN_LOWER],
      }),
      makeLlamaPool({
        pool: '665dc8bc-c79d-4800-97f7-304bf368e547',
        underlyingTokens: [TOKEN_LOWER],
      }),
      makeLlamaPool({
        pool: `ethereum:${POOL_B}`,
        underlyingTokens: [TOKEN_LOWER],
      }),
      makeLlamaPool({
        pool: `ethereum:${POOL_C}`,
        underlyingTokens: undefined,
      }),
      makeLlamaPool({
        pool: `ethereum:${POOL_D}`,
        underlyingTokens: [hexAddress('99')],
      }),
      makeLlamaPool({
        pool: `ethereum:${POOL_E}`,
        underlyingTokens: [TOKEN_LOWER],
      }),
      makeLlamaPool({
        pool: 'ethereum:',
        underlyingTokens: [TOKEN_LOWER],
      }),
    ]);

    const pools = await getPoolsByToken(CHAIN_WITHOUT_QUOTES, TARGET);

    expect(pools.map((p) => p.address)).toEqual([POOL_B, POOL_A]);
    expect(pools[0]).toMatchObject({ tvlUSD: 500, volumeUSD24h: 50, apr: 0.1 });
    expect(pools[1]).toMatchObject({ tvlUSD: 50, volumeUSD24h: 5, apr: 0.01 });
    expect(getPoolFromFactory).not.toHaveBeenCalled();

    const fetchedAddresses = vi.mocked(fetchPoolData).mock.calls.map((call) => call[1]);
    expect(fetchedAddresses).toEqual([POOL_A, POOL_B, POOL_E]);
  });

  it('treats a DeFi Llama failure as optional', async () => {
    vi.mocked(fetchDefiLlamaPools).mockRejectedValue(new Error('llama down'));

    const pools = await getPoolsByToken(999, TARGET);

    expect(pools).toEqual([]);
  });
});

describe('searchPools and getPoolMetricsData stubs', () => {
  it('searchPools returns an empty list and warns', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(searchPools(1, 'usdc')).resolves.toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith(
      'searchPools: Using empty array - implement with DeFi Llama search',
    );
  });

  it('getPoolMetricsData returns null and warns', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(getPoolMetricsData(1, KNOWN_POOL_ADDRESS)).resolves.toBeNull();
    expect(warnSpy).toHaveBeenCalledWith('getPoolMetricsData: Not implemented - returns null');
  });
});
