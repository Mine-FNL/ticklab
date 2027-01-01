import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fetchSwapStats, formatSwapVolume, type SwapStats } from '../lib/data/swap';

const UNSUPPORTED = 999999;

const DEFAULT_STATS: SwapStats = {
  totalSwaps: 0,
  totalVolumeUSD: 0,
  avgSwapSizeUSD: 0,
  uniqueTokens: 0,
  topPairs: [],
};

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

describe('fetchSwapStats', () => {
  it('returns default stats for an unsupported chain without fetching', async () => {
    await expect(fetchSwapStats(UNSUPPORTED)).resolves.toEqual(DEFAULT_STATS);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('requests the llama chain pools endpoint with a 60s revalidate', async () => {
    fetchMock.mockResolvedValue(response([]));
    await fetchSwapStats(42161);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.llama.fi/pools/arbitrum');
    expect(init).toEqual({ next: { revalidate: 60 } });
  });

  it('aggregates volume, swaps, unique tokens and sorted top pairs', async () => {
    fetchMock.mockResolvedValue(
      response([
        {
          token0: { symbol: 'USDC' },
          token1: { symbol: 'WETH' },
          volumeUSD: '1000',
          swaps: '5',
        },
        {
          token0: { symbol: 'USDC' },
          token1: { symbol: 'WETH' },
          volumeUSD: 500,
          swaps: 3,
        },
        {
          token0: { symbol: 'WETH' },
          token1: { symbol: 'USDT' },
          volumeUSD: '2000',
          swapVolume: '2',
          swaps: '9', // swapVolume takes precedence
        },
        {
          // No token symbols -> '?/?'; tokens not counted as unique.
          volumeUSD: '100',
          swaps: '1',
        },
        {
          token0: { symbol: 'DAI' },
          volumeUSD: '50',
        },
        {
          // Missing numeric fields fall back to 0.
          token0: { symbol: 'USDT' },
          token1: { symbol: 'USDC' },
        },
      ]),
    );

    const stats = await fetchSwapStats(1);

    expect(fetchMock.mock.calls[0][0]).toBe('https://api.llama.fi/pools/ethereum');
    // 1000 + 500 + 2000 + 100 + 50 + 0 = 3650
    expect(stats.totalVolumeUSD).toBe(3650);
    // 5 + 3 + 2 + 1 + 0 + 0 = 11
    expect(stats.totalSwaps).toBe(11);
    expect(stats.avgSwapSizeUSD).toBeCloseTo(3650 / 11, 10);
    // USDC, WETH, USDT, DAI
    expect(stats.uniqueTokens).toBe(4);
    expect(stats.topPairs).toEqual([
      { pair: 'WETH/USDT', volume: 2000, swaps: 2 },
      { pair: 'USDC/WETH', volume: 1500, swaps: 8 },
      { pair: '?/?', volume: 100, swaps: 1 },
      { pair: 'DAI/?', volume: 50, swaps: 0 },
      { pair: 'USDT/USDC', volume: 0, swaps: 0 },
    ]);
  });

  it('reports a zero average swap size when there are no swaps', async () => {
    fetchMock.mockResolvedValue(
      response([{ token0: { symbol: 'A' }, token1: { symbol: 'B' }, volumeUSD: '100' }]),
    );

    const stats = await fetchSwapStats(1);

    expect(stats.totalVolumeUSD).toBe(100);
    expect(stats.totalSwaps).toBe(0);
    expect(stats.avgSwapSizeUSD).toBe(0);
  });

  it('only considers the first 50 pools and keeps at most 10 top pairs', async () => {
    const pools = Array.from({ length: 55 }, (_, i) => ({
      token0: { symbol: `T${i}` },
      token1: { symbol: 'X' },
      volumeUSD: String(i + 1),
      swaps: '1',
    }));
    fetchMock.mockResolvedValue(response(pools));

    const stats = await fetchSwapStats(1);

    // Sum of 1..50
    expect(stats.totalVolumeUSD).toBe(1275);
    expect(stats.totalSwaps).toBe(50);
    // 50 distinct T{i} symbols plus the shared 'X'
    expect(stats.uniqueTokens).toBe(51);
    expect(stats.topPairs).toHaveLength(10);
    expect(stats.topPairs.map((p) => p.pair)).toEqual([
      'T49/X',
      'T48/X',
      'T47/X',
      'T46/X',
      'T45/X',
      'T44/X',
      'T43/X',
      'T42/X',
      'T41/X',
      'T40/X',
    ]);
    expect(stats.topPairs[0]).toEqual({ pair: 'T49/X', volume: 50, swaps: 1 });
    expect(stats.topPairs[9]).toEqual({ pair: 'T40/X', volume: 41, swaps: 1 });
  });

  it('falls back to defaults and logs on a non-ok response', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockResolvedValue(response([], { ok: false, status: 500 }));

    await expect(fetchSwapStats(1)).resolves.toEqual(DEFAULT_STATS);
    expect(errorSpy).toHaveBeenCalledWith(
      'Swap stats fetch error:',
      new Error('LLama pools fetch failed'),
    );
  });

  it('falls back to defaults and logs when fetch rejects', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockRejectedValue(new Error('network down'));

    await expect(fetchSwapStats(1)).resolves.toEqual(DEFAULT_STATS);
    expect(errorSpy).toHaveBeenCalledWith('Swap stats fetch error:', new Error('network down'));
  });

  it('falls back to defaults and logs on a malformed payload', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockResolvedValue(response(null));

    await expect(fetchSwapStats(1)).resolves.toEqual(DEFAULT_STATS);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });
});

describe('formatSwapVolume', () => {
  it('formats billions, millions and thousands with two decimals', () => {
    expect(formatSwapVolume(1e9)).toBe('$1.00B');
    expect(formatSwapVolume(2_500_000_000)).toBe('$2.50B');
    expect(formatSwapVolume(1e6)).toBe('$1.00M');
    expect(formatSwapVolume(1_234_567)).toBe('$1.23M');
    expect(formatSwapVolume(1e3)).toBe('$1.00K');
    expect(formatSwapVolume(1234.5)).toBe('$1.23K');
  });

  it('formats sub-thousand values with cents', () => {
    expect(formatSwapVolume(0)).toBe('$0.00');
    expect(formatSwapVolume(12.345)).toBe('$12.35');
    expect(formatSwapVolume(999.5)).toBe('$999.50');
  });
});
