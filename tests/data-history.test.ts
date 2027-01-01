import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  calculatePriceRatioHistory,
  clearHistoryCache,
  getCurrentTokenPrice,
  getPoolPriceHistory,
  getTokenPriceHistory,
  type PricePoint,
} from '../lib/data/history';

const BASE_URL = 'https://api.coingecko.com/api/v3';
const TTL = 5 * 60 * 1000; // CACHE_TTL.COINGECKO_DATA
const CURRENT_PRICE_TTL = 5 * 60 * 1000;

// Known addresses from the module's mapping (checksummed to exercise lowercasing).
const WETH = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';
const USDT = '0xdAC17F958D2ee523a2206206994597C13D831ec7';
const UNKNOWN_TOKEN = '0x000000000000000000000000000000000000dEaD';

const response = (body: unknown, init: { ok?: boolean; status?: number } = {}) => ({
  ok: init.ok ?? true,
  status: init.status ?? 200,
  json: async () => body,
});

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  clearHistoryCache();
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  clearHistoryCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('getTokenPriceHistory', () => {
  it('requests the CoinGecko market_chart endpoint and maps prices', async () => {
    fetchMock.mockResolvedValue(
      response({
        prices: [
          [1_700_000_000_000, 2_000.5],
          [1_700_086_400_000, 2_100],
        ],
      }),
    );

    const history = await getTokenPriceHistory(WETH);

    expect(history).toEqual<PricePoint[]>([
      { timestamp: 1_700_000_000_000, price: 2_000.5 },
      { timestamp: 1_700_086_400_000, price: 2_100 },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${BASE_URL}/coins/weth/market_chart?vs_currency=usd&days=30`);
    expect(init.headers).toEqual({ Accept: 'application/json' });
  });

  it('uses the requested days in both the URL and the cache key', async () => {
    fetchMock.mockResolvedValue(response({ prices: [[1_000, 1]] }));

    await getTokenPriceHistory(WETH, 7);
    expect(fetchMock.mock.calls[0][0]).toBe(
      `${BASE_URL}/coins/weth/market_chart?vs_currency=usd&days=7`,
    );

    await getTokenPriceHistory(WETH, 7);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await getTokenPriceHistory(WETH, 30);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('normalises the address case so checksummed and lowercase share a cache entry', async () => {
    fetchMock.mockResolvedValue(response({ prices: [[1_000, 1]] }));

    await getTokenPriceHistory(WETH);
    await getTokenPriceHistory(WETH.toLowerCase());

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('serves cached history until COINGECKO_DATA expires', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    fetchMock.mockResolvedValue(response({ prices: [[1_000, 1]] }));

    await getTokenPriceHistory(WETH);
    now.mockReturnValue(1_000_000 + TTL - 1);
    await getTokenPriceHistory(WETH);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    now.mockReturnValue(1_000_000 + TTL);
    await getTokenPriceHistory(WETH);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('throws for an unmapped token without calling the network', async () => {
    await expect(getTokenPriceHistory(UNKNOWN_TOKEN)).rejects.toThrow(
      `Unknown token address: ${UNKNOWN_TOKEN}. ` +
        'This token is not in the CoinGecko mapping. ' +
        'Please use a supported token (WETH, USDC, USDT, WBTC, etc.)',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('maps 429 to a rate-limit message and other non-ok statuses to a generic API error', async () => {
    fetchMock.mockResolvedValueOnce(response({}, { ok: false, status: 429 }));
    await expect(getTokenPriceHistory(WETH)).rejects.toThrow(
      'CoinGecko API rate limit exceeded. Please wait a moment and try again.',
    );

    fetchMock.mockResolvedValueOnce(response({}, { ok: false, status: 503 }));
    await expect(getTokenPriceHistory(WETH)).rejects.toThrow('CoinGecko API error: 503');
  });

  it('rejects malformed payloads and empty price arrays', async () => {
    fetchMock.mockResolvedValueOnce(response({ prices: 'not-an-array' }));
    await expect(getTokenPriceHistory(WETH)).rejects.toThrow(
      'Invalid response from CoinGecko API',
    );

    fetchMock.mockResolvedValueOnce(response({}));
    await expect(getTokenPriceHistory(WETH)).rejects.toThrow(
      'Invalid response from CoinGecko API',
    );

    fetchMock.mockResolvedValueOnce(response({ prices: [] }));
    await expect(getTokenPriceHistory(WETH)).rejects.toThrow(
      'No price data available from CoinGecko',
    );
  });

  it('rethrows Error rejections and wraps non-Error rejections', async () => {
    fetchMock.mockRejectedValueOnce(new Error('network down'));
    await expect(getTokenPriceHistory(WETH)).rejects.toThrow('network down');

    fetchMock.mockRejectedValueOnce('boom');
    await expect(getTokenPriceHistory(WETH)).rejects.toThrow(
      'Failed to fetch price history: boom',
    );
  });

  it('does not cache failed responses', async () => {
    fetchMock
      .mockResolvedValueOnce(response({}, { ok: false, status: 500 }))
      .mockResolvedValueOnce(response({ prices: [[1_000, 1]] }));

    await expect(getTokenPriceHistory(WETH)).rejects.toThrow('CoinGecko API error: 500');
    await expect(getTokenPriceHistory(WETH)).resolves.toEqual([{ timestamp: 1_000, price: 1 }]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('getCurrentTokenPrice', () => {
  it('requests simple/price for the mapped coin id and returns the usd price', async () => {
    fetchMock.mockResolvedValue(response({ tether: { usd: 1 } }));

    const price = await getCurrentTokenPrice(USDT);

    expect(price).toBe(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${BASE_URL}/simple/price?ids=tether&vs_currencies=usd`);
    expect(init.headers).toEqual({ Accept: 'application/json' });
  });

  it('caches the current price for five minutes', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(500_000);
    fetchMock.mockResolvedValue(response({ weth: { usd: 2500 } }));

    expect(await getCurrentTokenPrice(WETH)).toBe(2500);
    now.mockReturnValue(500_000 + CURRENT_PRICE_TTL - 1);
    expect(await getCurrentTokenPrice(WETH)).toBe(2500);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    now.mockReturnValue(500_000 + CURRENT_PRICE_TTL);
    expect(await getCurrentTokenPrice(WETH)).toBe(2500);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('throws for an unmapped token without calling the network', async () => {
    await expect(getCurrentTokenPrice(UNKNOWN_TOKEN)).rejects.toThrow(
      `Unknown token address: ${UNKNOWN_TOKEN}`,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws on a failed response', async () => {
    fetchMock.mockResolvedValue(response({}, { ok: false, status: 500 }));
    await expect(getCurrentTokenPrice(WETH)).rejects.toThrow('CoinGecko API error: 500');
  });

  it('rejects payloads without a positive usd price', async () => {
    fetchMock.mockResolvedValueOnce(response({}));
    await expect(getCurrentTokenPrice(WETH)).rejects.toThrow(
      'Price not available from CoinGecko',
    );

    fetchMock.mockResolvedValueOnce(response({ weth: {} }));
    await expect(getCurrentTokenPrice(WETH)).rejects.toThrow(
      'Price not available from CoinGecko',
    );

    fetchMock.mockResolvedValueOnce(response({ weth: { usd: 0 } }));
    await expect(getCurrentTokenPrice(WETH)).rejects.toThrow(
      'Price not available from CoinGecko',
    );
  });

  it('rethrows Error rejections and wraps non-Error rejections', async () => {
    fetchMock.mockRejectedValueOnce(new Error('socket hang up'));
    await expect(getCurrentTokenPrice(WETH)).rejects.toThrow('socket hang up');

    fetchMock.mockRejectedValueOnce({ code: 'ECONNRESET' });
    await expect(getCurrentTokenPrice(WETH)).rejects.toThrow(
      'Failed to fetch current price: [object Object]',
    );
  });
});

describe('getPoolPriceHistory', () => {
  it('fetches both tokens in parallel through their own coin ids', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes('/coins/weth/')) {
        return response({ prices: [[100, 2000]] });
      }
      if (url.includes('/coins/tether/')) {
        return response({ prices: [[100, 1]] });
      }
      throw new Error(`unexpected url ${url}`);
    });

    const result = await getPoolPriceHistory(WETH, USDT, 7);

    expect(result).toEqual({
      token0Prices: [{ timestamp: 100, price: 2000 }],
      token1Prices: [{ timestamp: 100, price: 1 }],
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      `${BASE_URL}/coins/weth/market_chart?vs_currency=usd&days=7`,
      `${BASE_URL}/coins/tether/market_chart?vs_currency=usd&days=7`,
    ]);
  });

  it('rejects when either token is unknown', async () => {
    fetchMock.mockResolvedValue(response({ prices: [[100, 1]] }));
    await expect(getPoolPriceHistory(WETH, UNKNOWN_TOKEN, 7)).rejects.toThrow(
      `Unknown token address: ${UNKNOWN_TOKEN}`,
    );
  });
});

describe('calculatePriceRatioHistory', () => {
  const p = (timestamp: number, price: number): PricePoint => ({ timestamp, price });

  it('aligns each token0 point with the closest token1 point and divides p1/p0', () => {
    const token0 = [p(100, 10), p(200, 20), p(300, 4)];
    const token1 = [p(110, 5), p(190, 10), p(310, 8)];

    expect(calculatePriceRatioHistory(token0, token1)).toEqual([
      { timestamp: 100, price: 0.5 }, // 5 / 10 via t=110 (distance 10)
      { timestamp: 200, price: 0.5 }, // 10 / 20 via t=190 (distance 10; t=110 is 90 away)
      { timestamp: 300, price: 2 }, // 8 / 4 via t=310 (distance 10)
    ]);
  });

  it('keeps the earlier token1 point on an exact timestamp tie', () => {
    const token0 = [p(100, 10)];
    const token1 = [p(90, 2), p(110, 4)];

    expect(calculatePriceRatioHistory(token0, token1)).toEqual([{ timestamp: 100, price: 0.2 }]);
  });

  it('skips points whose token0 price or matched token1 price is not positive', () => {
    const token0 = [p(100, 10), p(200, 0), p(300, -5)];
    const token1 = [p(100, 0), p(200, 5), p(300, 5)];

    expect(calculatePriceRatioHistory(token0, token1)).toEqual([]);
  });

  it('returns an empty array when there are no token0 points', () => {
    expect(calculatePriceRatioHistory([], [])).toEqual([]);
    expect(calculatePriceRatioHistory([], [p(100, 1)])).toEqual([]);
  });
});

describe('clearHistoryCache', () => {
  it('forces the next call to hit the network again', async () => {
    fetchMock.mockResolvedValue(response({ prices: [[1, 2]] }));

    await getTokenPriceHistory(WETH);
    clearHistoryCache();
    await getTokenPriceHistory(WETH);

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('mainnet USDC mapping', () => {
  // Regression: the map used to hold a garbled address, so canonical mainnet
  // USDC threw "Unknown token address" instead of resolving to usd-coin.
  const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';

  it('resolves canonical mainnet USDC to the usd-coin coin id', async () => {
    fetchMock.mockResolvedValue(response({ prices: [[1_000, 1]] }));

    await getTokenPriceHistory(USDC);

    expect(fetchMock.mock.calls[0][0]).toBe(
      `${BASE_URL}/coins/usd-coin/market_chart?vs_currency=usd&days=30`,
    );
  });

  it('resolves canonical mainnet USDC for the current price', async () => {
    fetchMock.mockResolvedValue(response({ 'usd-coin': { usd: 1 } }));

    expect(await getCurrentTokenPrice(USDC)).toBe(1);
    expect(fetchMock.mock.calls[0][0]).toBe(
      `${BASE_URL}/simple/price?ids=usd-coin&vs_currencies=usd`,
    );
  });
});
