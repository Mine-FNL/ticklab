import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  fetchChainTVL,
  fetchGlobalTVL,
  fetchPoolTVLs,
  formatTVL,
  type PoolTVL,
} from '../lib/data/tvl';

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

describe('fetchGlobalTVL', () => {
  it('returns a numeric body as the total and a 0% change', async () => {
    fetchMock.mockResolvedValue(response(123_456_789));

    await expect(fetchGlobalTVL()).resolves.toEqual({ total: 123_456_789, change24h: 0 });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.llama.fi/tvl');
    expect(init).toEqual({ next: { revalidate: 60 } });
  });

  it('reads total from an object body and defaults it to 0 when absent', async () => {
    fetchMock.mockResolvedValueOnce(response({ total: 42 }));
    await expect(fetchGlobalTVL()).resolves.toEqual({ total: 42, change24h: 0 });

    fetchMock.mockResolvedValueOnce(response({}));
    await expect(fetchGlobalTVL()).resolves.toEqual({ total: 0, change24h: 0 });
  });

  it('returns zeros on a non-ok response, a rejected fetch or malformed json', async () => {
    fetchMock.mockResolvedValueOnce(response({}, { ok: false, status: 500 }));
    await expect(fetchGlobalTVL()).resolves.toEqual({ total: 0, change24h: 0 });

    fetchMock.mockRejectedValueOnce(new Error('offline'));
    await expect(fetchGlobalTVL()).resolves.toEqual({ total: 0, change24h: 0 });

    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected token');
      },
    });
    await expect(fetchGlobalTVL()).resolves.toEqual({ total: 0, change24h: 0 });
  });
});

describe('fetchChainTVL', () => {
  it('returns zeros for an unsupported chain without fetching', async () => {
    await expect(fetchChainTVL(UNSUPPORTED)).resolves.toEqual({ tvl: 0, change24h: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('takes the latest snapshot and computes the 24h change from the closest prior day', async () => {
    const now = 1_700_000_000;
    const dayAgo = now - 86_400;
    fetchMock.mockResolvedValue(
      response({
        [dayAgo]: 800,
        [now]: 1000,
      }),
    );

    const result = await fetchChainTVL(42161);

    expect(result).toEqual({ tvl: 1000, change24h: 25 });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.llama.fi/v2/historicalChainTvl/arbitrum');
    expect(init).toEqual({ next: { revalidate: 60 } });
  });

  it('sorts timestamp keys numerically rather than lexicographically', async () => {
    // 9-digit vs 10-digit keys: string sort would order '1000000000' first.
    fetchMock.mockResolvedValue(
      response({
        '999999900': 500,
        '1000000000': 1000,
      }),
    );

    const result = await fetchChainTVL(1);

    // latest = 1000000000 (tvl 1000); dayAgo = 999913600, closest is 999999900 (500)
    expect(result).toEqual({ tvl: 1000, change24h: 100 });
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://api.llama.fi/v2/historicalChainTvl/ethereum',
    );
  });

  it('picks the timestamp closest to 24h before the latest snapshot', async () => {
    const now = 1_700_086_400;
    fetchMock.mockResolvedValue(
      response({
        [now - 86_400]: 900, // exact dayAgo
        [now - 2 * 86_400]: 700,
        [now]: 1000,
      }),
    );

    const result = await fetchChainTVL(8453);

    expect(result.tvl).toBe(1000);
    expect(result.change24h).toBeCloseTo(((1000 - 900) / 900) * 100, 10);
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.llama.fi/v2/historicalChainTvl/base');
  });

  it('returns zeros when there are fewer than two snapshots', async () => {
    fetchMock.mockResolvedValueOnce(response({ '1700000000': 1000 }));
    await expect(fetchChainTVL(1)).resolves.toEqual({ tvl: 0, change24h: 0 });

    fetchMock.mockResolvedValueOnce(response({}));
    await expect(fetchChainTVL(1)).resolves.toEqual({ tvl: 0, change24h: 0 });
  });

  it('reports a 0% change when the prior snapshot has zero TVL', async () => {
    fetchMock.mockResolvedValue(
      response({
        '1700000000': 0,
        '1700086400': 100,
      }),
    );

    await expect(fetchChainTVL(1)).resolves.toEqual({ tvl: 100, change24h: 0 });
  });

  it('returns zeros and logs on a non-ok response or a rejected fetch', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    fetchMock.mockResolvedValueOnce(response({}, { ok: false, status: 502 }));
    await expect(fetchChainTVL(1)).resolves.toEqual({ tvl: 0, change24h: 0 });
    expect(errorSpy).toHaveBeenCalledWith('Chain TVL fetch error:', new Error('Chain TVL fetch failed'));

    fetchMock.mockRejectedValueOnce(new Error('offline'));
    await expect(fetchChainTVL(1)).resolves.toEqual({ tvl: 0, change24h: 0 });
    expect(errorSpy).toHaveBeenLastCalledWith('Chain TVL fetch error:', new Error('offline'));
  });

  it('returns zeros when the response json is malformed', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected token');
      },
    });

    await expect(fetchChainTVL(1)).resolves.toEqual({ tvl: 0, change24h: 0 });
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });
});

describe('fetchPoolTVLs', () => {
  it('returns [] for an unsupported chain without fetching', async () => {
    await expect(fetchPoolTVLs(UNSUPPORTED)).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('filters uniswap/v3 pools, parses fee tiers and defaults missing fields', async () => {
    fetchMock.mockResolvedValue(
      response([
        {
          protocol: 'uniswap-v3',
          address: '0xa',
          symbol: 'WETH/USDC',
          tvlUsd: 1000,
          change1d: 1.5,
          change7d: 10,
          volumeUsd: 100,
          feesUsd: 5,
          apy: 12.5,
          poolMeta: '0.3%',
        },
        {
          protocol: 'Uniswap-V3',
          tvlUsd: 3000,
          poolMeta: '0.05%',
        },
        {
          protocol: 'curve',
          poolMeta: '1% v3',
          tvlUsd: 2000,
        },
        {
          // included via uniswap protocol but poolMeta has no percentage
          protocol: 'uniswap-v2',
          poolMeta: 'no fee info',
          tvlUsd: 500,
        },
        // excluded: not uniswap and no v3 poolMeta
        { protocol: 'curve', tvlUsd: 99999 },
        // excluded: missing protocol and poolMeta must not throw
        { tvlUsd: 88888 },
      ]),
    );

    const pools = await fetchPoolTVLs(10);

    expect(fetchMock.mock.calls[0][0]).toBe('https://api.llama.fi/pools/optimism');
    expect(fetchMock.mock.calls[0][1]).toEqual({ next: { revalidate: 60 } });
    expect(pools).toEqual<PoolTVL[]>([
      {
        address: '',
        symbol: '—',
        feeTier: 500,
        tvlUSD: 3000,
        change1d: 0,
        change7d: 0,
        volume24h: 0,
        fees24h: 0,
        apy: 0,
      },
      {
        address: '',
        symbol: '—',
        feeTier: 10000,
        tvlUSD: 2000,
        change1d: 0,
        change7d: 0,
        volume24h: 0,
        fees24h: 0,
        apy: 0,
      },
      {
        address: '0xa',
        symbol: 'WETH/USDC',
        feeTier: 3000,
        tvlUSD: 1000,
        change1d: 1.5,
        change7d: 10,
        volume24h: 100,
        fees24h: 5,
        apy: 12.5,
      },
      {
        address: '',
        symbol: '—',
        feeTier: 0,
        tvlUSD: 500,
        change1d: 0,
        change7d: 0,
        volume24h: 0,
        fees24h: 0,
        apy: 0,
      },
    ]);
  });

  it('returns a fee tier of 0 when poolMeta is missing', async () => {
    fetchMock.mockResolvedValue(
      response([{ protocol: 'uniswap-v3', tvlUsd: 10 }]),
    );

    const pools = await fetchPoolTVLs(137);

    expect(fetchMock.mock.calls[0][0]).toBe('https://api.llama.fi/pools/polygon');
    expect(pools[0].feeTier).toBe(0);
  });

  it('takes only the first 50 matching pools before sorting', async () => {
    const pools = Array.from({ length: 55 }, (_, i) => ({
      protocol: 'uniswap-v3',
      address: `0x${i}`,
      symbol: 'WETH/USDC',
      tvlUsd: i + 1,
    }));
    fetchMock.mockResolvedValue(response(pools));

    const result = await fetchPoolTVLs(1);

    expect(result).toHaveLength(50);
    expect(result[0]).toMatchObject({ address: '0x49', tvlUSD: 50 });
    expect(result[49]).toMatchObject({ address: '0x0', tvlUSD: 1 });
  });

  it('returns [] and logs on a non-ok response', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockResolvedValue(response([], { ok: false, status: 500 }));

    await expect(fetchPoolTVLs(1)).resolves.toEqual([]);
    expect(errorSpy).toHaveBeenCalledWith('Pool TVLs fetch error:', new Error('Pools fetch failed'));
  });

  it('returns [] and logs when fetch rejects', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockRejectedValue(new Error('offline'));

    await expect(fetchPoolTVLs(1)).resolves.toEqual([]);
    expect(errorSpy).toHaveBeenCalledWith('Pool TVLs fetch error:', new Error('offline'));
  });

  it('returns [] and logs on a malformed payload', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockResolvedValue(response(null));

    await expect(fetchPoolTVLs(1)).resolves.toEqual([]);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });
});

describe('formatTVL', () => {
  it('formats trillion, billion, million and thousand ranges', () => {
    expect(formatTVL(1e12)).toBe('$1.00T');
    expect(formatTVL(1_250_000_000_000)).toBe('$1.25T');
    expect(formatTVL(1e9)).toBe('$1.00B');
    expect(formatTVL(2_500_000_000)).toBe('$2.50B');
    expect(formatTVL(1e6)).toBe('$1.00M');
    expect(formatTVL(1_500_000)).toBe('$1.50M');
    expect(formatTVL(1e3)).toBe('$1.00K');
    expect(formatTVL(1500)).toBe('$1.50K');
  });

  it('formats sub-thousand values with two decimals', () => {
    expect(formatTVL(0)).toBe('$0.00');
    expect(formatTVL(1.5)).toBe('$1.50');
    expect(formatTVL(999.99)).toBe('$999.99');
  });

  it('parses numeric strings', () => {
    expect(formatTVL('1500000')).toBe('$1.50M');
    expect(formatTVL('0')).toBe('$0.00');
    expect(formatTVL('not-a-number')).toBe('$0');
    expect(formatTVL('')).toBe('$0');
  });

  it('coerces null, undefined, non-finite and negative values to $0', () => {
    expect(formatTVL(null)).toBe('$0');
    expect(formatTVL(undefined)).toBe('$0');
    expect(formatTVL(Number.NaN)).toBe('$0');
    expect(formatTVL(Number.POSITIVE_INFINITY)).toBe('$0');
    expect(formatTVL(-1)).toBe('$0');
    expect(formatTVL('-100')).toBe('$0');
  });
});
