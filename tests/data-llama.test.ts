/**
 * Unit tests for lib/data/llama.ts — DeFi Llama per-chain pools endpoint.
 *
 * Network access is replaced with a fake fetch, the module cache is cleared
 * before each test, and Date.now is controlled where cache TTL matters.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  clearLlamaCache,
  fetchLlamaPools,
  getLlamaPoolMetrics,
} from '../lib/data/llama';

const ETHEREUM = 1;
const UNSUPPORTED = 999999;
const LLAMA_TTL = 5 * 60 * 1000; // CACHE_TTL in llama.ts

interface RawPool {
  pool: string;
  chain?: string;
  project: string;
  symbol: string;
  tvlUsd: number;
  apyBase?: number;
  apy?: number;
  volumeUsd1d?: number;
}

const rawPool = (over: Partial<RawPool> = {}): RawPool => ({
  pool: 'ethereum:0xabc',
  chain: 'Ethereum',
  project: 'uniswap-v3',
  symbol: 'WETH-USDC',
  tvlUsd: 1_000_000,
  apyBase: 5,
  volumeUsd1d: 250_000,
  ...over,
});

const response = (body: unknown, init: { ok?: boolean; status?: number } = {}) => ({
  ok: init.ok ?? true,
  status: init.status ?? 200,
  json: async () => body,
});

let fetchMock: ReturnType<typeof vi.fn>;
let warnSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;

const errorMessage = (callIndex = 0): string => {
  const call = errorSpy.mock.calls[callIndex];
  return (call[1] as Error).message;
};

beforeEach(() => {
  clearLlamaCache();
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('fetchLlamaPools', () => {
  it('warns and returns an empty list for an unsupported chain', async () => {
    const pools = await fetchLlamaPools(UNSUPPORTED);

    expect(pools).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(`Chain ${UNSUPPORTED} not supported by DeFi Llama`);
  });

  it('requests the chain pool list with a JSON Accept header and filters to Uniswap pools', async () => {
    fetchMock.mockResolvedValue(
      response({
        data: [
          rawPool({
            pool: 'ethereum:0xaaa',
            project: 'Uniswap-V3',
            symbol: 'WETH-USDC',
            tvlUsd: 1234,
            volumeUsd1d: 55,
            apyBase: 5,
            apy: 9,
          }),
          rawPool({
            pool: 'ethereum:0xbbb',
            project: 'univ3-legacy',
            symbol: 'ETH-USDT',
            tvlUsd: 2000,
            volumeUsd1d: undefined,
            apyBase: undefined,
            apy: 3,
          }),
          rawPool({
            pool: 'ethereum:0xccc',
            project: 'uniswap',
            symbol: 'DAI-USDC',
            apyBase: undefined,
            apy: undefined,
          }),
          rawPool({ pool: 'ethereum:0xddd', project: 'curve', symbol: 'CRV-USDC' }),
        ],
      }),
    );

    const pools = await fetchLlamaPools(ETHEREUM);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.llama.fi/pools/ethereum');
    expect(init).toEqual({ headers: { Accept: 'application/json' } });

    expect(pools).toHaveLength(3);
    expect(pools[0]).toEqual({
      chainId: ETHEREUM,
      address: '0xaaa',
      token0: {
        chainId: ETHEREUM,
        address: '',
        symbol: 'WETH',
        name: 'WETH',
        decimals: 18,
        verified: true,
      },
      token1: {
        chainId: ETHEREUM,
        address: '',
        symbol: 'USDC',
        name: 'USDC',
        decimals: 6,
        verified: true,
      },
      feeTier: 3000,
      tickSpacing: 60,
      tvlUSD: 1234,
      volumeUSD24h: 55,
      apr: 0.05,
    });
    expect(pools[1].address).toBe('0xbbb');
    expect(pools[1].apr).toBeCloseTo(0.03, 10);
    expect(pools[1].volumeUSD24h).toBeUndefined();
    expect(pools[2].apr).toBe(0);
  });

  it('maps every supported chain id to its DeFi Llama slug', async () => {
    fetchMock.mockResolvedValue(response({ data: [] }));
    const cases: Array<[number, string]> = [
      [1, 'ethereum'],
      [42161, 'arbitrum'],
      [8453, 'base'],
      [10, 'optimism'],
      [137, 'polygon'],
    ];

    for (const [chainId] of cases) {
      await expect(fetchLlamaPools(chainId)).resolves.toEqual([]);
    }

    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual(
      cases.map(([, slug]) => `https://api.llama.fi/pools/${slug}`),
    );
  });

  it('falls back to UNKNOWN symbols and an empty address for sparse pool entries', async () => {
    fetchMock.mockResolvedValue(
      response({
        data: [
          rawPool({ pool: 'no-colon-here', symbol: 'ONLYONE' }),
        ],
      }),
    );

    const [pool] = await fetchLlamaPools(ETHEREUM);

    expect(pool.address).toBe('');
    expect(pool.token0.symbol).toBe('ONLYONE');
    expect(pool.token1.symbol).toBe('UNKNOWN');
    expect(pool.token0.decimals).toBe(18);
    expect(pool.token1.decimals).toBe(6);
  });

  it('parses token symbols from fee-annotated symbols', async () => {
    fetchMock.mockResolvedValue(
      response({
        data: [rawPool({ symbol: 'WETH-USDC 0.05%' })],
      }),
    );

    const [pool] = await fetchLlamaPools(ETHEREUM);

    expect(pool.token0.symbol).toBe('WETH');
    expect(pool.token1.symbol).toBe('USDC');
  });

  it('caches results per chain and serves repeat calls without fetching', async () => {
    fetchMock.mockResolvedValue(response({ data: [rawPool()] }));

    const first = await fetchLlamaPools(ETHEREUM);
    const second = await fetchLlamaPools(ETHEREUM);

    expect(second).toBe(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refetches after the cache TTL expires', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    fetchMock.mockResolvedValue(response({ data: [rawPool()] }));

    await fetchLlamaPools(ETHEREUM);
    now.mockReturnValue(1_000_000 + LLAMA_TTL - 1);
    await fetchLlamaPools(ETHEREUM);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    now.mockReturnValue(1_000_000 + LLAMA_TTL);
    await fetchLlamaPools(ETHEREUM);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('clears cached entries via clearLlamaCache', async () => {
    fetchMock.mockResolvedValue(response({ data: [rawPool()] }));

    await fetchLlamaPools(ETHEREUM);
    clearLlamaCache();
    await fetchLlamaPools(ETHEREUM);

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('returns an empty list and logs when a cold-cache request fails', async () => {
    fetchMock.mockResolvedValue(response({}, { ok: false, status: 503 }));

    await expect(fetchLlamaPools(ETHEREUM)).resolves.toEqual([]);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorMessage()).toBe('DeFi Llama API error: 503');
  });

  it('returns stale cached data when a refresh fails', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    fetchMock.mockResolvedValueOnce(response({ data: [rawPool({ pool: 'ethereum:0xaaa' })] }));

    const first = await fetchLlamaPools(ETHEREUM);
    now.mockReturnValue(1_000_000 + LLAMA_TTL);
    fetchMock.mockRejectedValueOnce(new Error('network down'));

    const stale = await fetchLlamaPools(ETHEREUM);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(stale).toBe(first);
    expect(stale.map((pool) => pool.address)).toEqual(['0xaaa']);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it('returns stale cached data when a refresh responds with an HTTP error', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    fetchMock.mockResolvedValueOnce(response({ data: [rawPool({ pool: 'ethereum:0xaaa' })] }));

    const first = await fetchLlamaPools(ETHEREUM);
    now.mockReturnValue(1_000_000 + LLAMA_TTL);
    fetchMock.mockResolvedValueOnce(response({}, { ok: false, status: 500 }));

    const stale = await fetchLlamaPools(ETHEREUM);

    expect(stale).toBe(first);
    expect(errorMessage()).toBe('DeFi Llama API error: 500');
  });

  it('treats a payload without a data array as empty', async () => {
    fetchMock.mockResolvedValue(response({}));

    await expect(fetchLlamaPools(ETHEREUM)).resolves.toEqual([]);
  });

  it('returns an empty list when the payload data is not an array', async () => {
    fetchMock.mockResolvedValue(response({ data: 'not-an-array' }));

    await expect(fetchLlamaPools(ETHEREUM)).resolves.toEqual([]);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it('returns an empty list when the response body cannot be parsed', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error('bad json');
      },
    });

    await expect(fetchLlamaPools(ETHEREUM)).resolves.toEqual([]);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });
});

describe('getLlamaPoolMetrics', () => {
  it('matches the pool address case-insensitively and maps metrics', async () => {
    fetchMock.mockResolvedValue(
      response({
        data: [
          rawPool({
            pool: 'ethereum:0xAbC',
            tvlUsd: 5000,
            volumeUsd1d: 300,
            apyBase: 4,
          }),
        ],
      }),
    );

    const metrics = await getLlamaPoolMetrics(ETHEREUM, '0xabc');

    expect(metrics).toEqual({
      tvlUSD: 5000,
      volumeUSD24h: 300,
      feesUSD24h: 0,
      apr: 0.04,
    });
  });

  it('defaults missing TVL, volume and APR to zero', async () => {
    fetchMock.mockResolvedValue(
      response({
        data: [
          rawPool({
            pool: 'ethereum:0xdef',
            tvlUsd: 0,
            volumeUsd1d: undefined,
            apyBase: undefined,
            apy: undefined,
          }),
        ],
      }),
    );

    const metrics = await getLlamaPoolMetrics(ETHEREUM, '0xdef');

    expect(metrics).toEqual({
      tvlUSD: 0,
      volumeUSD24h: 0,
      feesUSD24h: 0,
      apr: 0,
    });
  });

  it('returns null when no pool matches the address', async () => {
    fetchMock.mockResolvedValue(
      response({ data: [rawPool({ pool: 'ethereum:0xother' })] }),
    );

    await expect(getLlamaPoolMetrics(ETHEREUM, '0xabc')).resolves.toBeNull();
  });

  it('returns null when the upstream fetch fails on a cold cache', async () => {
    fetchMock.mockResolvedValue(response({}, { ok: false, status: 500 }));

    await expect(getLlamaPoolMetrics(ETHEREUM, '0xabc')).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('returns null for an unsupported chain without fetching', async () => {
    await expect(getLlamaPoolMetrics(UNSUPPORTED, '0xabc')).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('fee tier mapping', () => {
  // Regression: the percent annotation was converted with * 100, so "0.05%"
  // produced feeTier 5 (tick spacing 60) instead of 500 (tick spacing 10).
  it.each([
    ['WETH-USDC 0.01%', 100, 1],
    ['WETH-USDC 0.05%', 500, 10],
    ['WETH-USDC 0.3%', 3000, 60],
    ['WETH-USDC 1%', 10000, 200],
  ])('maps %s to fee tier %i and tick spacing %i', async (symbol, feeTier, tickSpacing) => {
    fetchMock.mockResolvedValue(response({ data: [rawPool({ symbol })] }));

    const pools = await fetchLlamaPools(ETHEREUM);

    expect(pools).toHaveLength(1);
    expect(pools[0].feeTier).toBe(feeTier);
    expect(pools[0].tickSpacing).toBe(tickSpacing);
  });

  it('defaults to the 0.30% tier when the symbol carries no fee annotation', async () => {
    fetchMock.mockResolvedValue(response({ data: [rawPool({ symbol: 'WETH-USDC' })] }));

    const pools = await fetchLlamaPools(ETHEREUM);

    expect(pools[0].feeTier).toBe(3000);
    expect(pools[0].tickSpacing).toBe(60);
  });
});
