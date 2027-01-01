import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  fetchLiquidityDistribution,
  fetchPoolLiquidity,
  formatLiquidity,
  type PoolLiquidity,
} from '../lib/data/liquidity';

const UNSUPPORTED = 999999;

const response = (body: unknown, init: { ok?: boolean; status?: number } = {}) => ({
  ok: init.ok ?? true,
  status: init.status ?? 200,
  json: async () => body,
});

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('fetchPoolLiquidity', () => {
  it('returns an empty array for an unsupported chain without fetching', async () => {
    await expect(fetchPoolLiquidity(UNSUPPORTED)).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('maps the llama chain slug in the request URL', async () => {
    fetchMock.mockResolvedValue(response([]));
    await fetchPoolLiquidity(42161);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.llama.fi/pools/arbitrum');
    expect(init).toEqual({ next: { revalidate: 60 } });
  });

  it('accepts uniswap protocols (case-insensitive) or v3 poolMeta and sorts by TVL desc', async () => {
    fetchMock.mockResolvedValue(
      response([
        {
          protocol: 'uniswap-v3',
          address: '0xa',
          symbol: 'USDC/WETH',
          tvlUsd: 1000,
          utilization: 0.25,
          fee: 500,
          volumeUsd: 250,
          feesUsd: 10,
        },
        {
          protocol: 'Uniswap',
          tvlUsd: 1500,
        },
        {
          protocol: 'curve',
          poolMeta: 'V3',
          tvlUsd: 2000,
          utilization: 0.5,
          fee: 3000,
          volumeUsd: 10,
          feesUsd: 1,
        },
        // Filtered out: neither uniswap protocol nor a v3 poolMeta.
        { protocol: 'curve', tvlUsd: 99999 },
        // Filtered out: missing protocol and poolMeta must not throw.
        { tvlUsd: 88888 },
      ]),
    );

    const pools = await fetchPoolLiquidity(1);

    expect(fetchMock.mock.calls[0][0]).toBe('https://api.llama.fi/pools/ethereum');
    expect(pools).toEqual<PoolLiquidity[]>([
      {
        address: '',
        symbol: '—',
        totalLiquidityUSD: 2000,
        activeLiquidityUSD: 1000,
        inactiveLiquidityUSD: 1000,
        numPositions: 0,
        feeTier: 3000,
        volume24h: 10,
        fees24h: 1,
        utilization: 0.5,
      },
      {
        address: '',
        symbol: '—',
        totalLiquidityUSD: 1500,
        activeLiquidityUSD: 750,
        inactiveLiquidityUSD: 750,
        numPositions: 0,
        feeTier: 3000,
        volume24h: 0,
        fees24h: 0,
        utilization: 0,
      },
      {
        address: '0xa',
        symbol: 'USDC/WETH',
        totalLiquidityUSD: 1000,
        activeLiquidityUSD: 250,
        inactiveLiquidityUSD: 750,
        numPositions: 0,
        feeTier: 500,
        volume24h: 250,
        fees24h: 10,
        utilization: 0.25,
      },
    ]);
  });

  it('takes only the first 50 matching pools before sorting', async () => {
    const pools = Array.from({ length: 60 }, (_, i) => ({
      protocol: 'uniswap-v3',
      address: `0x${i}`,
      symbol: 'WETH/USDC',
      tvlUsd: i + 1,
    }));
    fetchMock.mockResolvedValue(response(pools));

    const result = await fetchPoolLiquidity(8453);

    expect(fetchMock.mock.calls[0][0]).toBe('https://api.llama.fi/pools/base');
    expect(result).toHaveLength(50);
    expect(result[0]).toMatchObject({ address: '0x49', totalLiquidityUSD: 50 });
    expect(result[49]).toMatchObject({ address: '0x0', totalLiquidityUSD: 1 });
  });

  it('returns [] and logs on a non-ok response', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockResolvedValue(response([], { ok: false, status: 503 }));

    await expect(fetchPoolLiquidity(1)).resolves.toEqual([]);
    expect(errorSpy).toHaveBeenCalledWith('Liquidity fetch error:', new Error('Pools fetch failed'));
  });

  it('returns [] and logs when fetch rejects', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockRejectedValue(new Error('offline'));

    await expect(fetchPoolLiquidity(1)).resolves.toEqual([]);
    expect(errorSpy).toHaveBeenCalledWith('Liquidity fetch error:', new Error('offline'));
  });

  it('returns [] and logs on a malformed payload', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockResolvedValue(response(null));

    await expect(fetchPoolLiquidity(1)).resolves.toEqual([]);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });
});

describe('fetchLiquidityDistribution', () => {
  it('returns [] and notes that tick data needs an indexer', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(fetchLiquidityDistribution(1, '0xpool')).resolves.toEqual([]);
    await expect(fetchLiquidityDistribution(999)).resolves.toEqual([]);

    expect(logSpy).toHaveBeenCalledTimes(2);
    expect(logSpy).toHaveBeenCalledWith(
      'fetchLiquidityDistribution: Granular tick data requires subgraph/indexer - returning empty',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('formatLiquidity', () => {
  it('formats billions, millions and thousands with two decimals', () => {
    expect(formatLiquidity(1e9)).toBe('$1.00B');
    expect(formatLiquidity(2_500_000_000)).toBe('$2.50B');
    expect(formatLiquidity(1e6)).toBe('$1.00M');
    expect(formatLiquidity(1_234_567)).toBe('$1.23M');
    expect(formatLiquidity(1e3)).toBe('$1.00K');
    expect(formatLiquidity(1234.5)).toBe('$1.23K');
  });

  it('formats sub-thousand values as whole dollars', () => {
    expect(formatLiquidity(0)).toBe('$0');
    expect(formatLiquidity(999)).toBe('$999');
    expect(formatLiquidity(12.6)).toBe('$13');
  });
});
