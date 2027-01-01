import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  COINGECKO_IDS,
  addTokenMapping,
  getCoinGeckoId,
  getCoinGeckoIdAuto,
} from '../lib/data/coingecko';

const ORIGINAL_KEYS = new Set(Object.keys(COINGECKO_IDS));

const jsonResponse = (body: unknown, init: { ok?: boolean; status?: number } = {}) => ({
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
  for (const key of Object.keys(COINGECKO_IDS)) {
    if (!ORIGINAL_KEYS.has(key)) delete COINGECKO_IDS[key];
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('getCoinGeckoId', () => {
  it('resolves the static mapping for the matching chain', () => {
    expect(getCoinGeckoId('0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', 1)).toBe('weth');
    expect(getCoinGeckoId('0x82af49447d8a07e3bd95bd0d56f35241523fbab1', 42161)).toBe('weth');
    expect(getCoinGeckoId('0x4200000000000000000000000000000000000042', 10)).toBe('weth');
    expect(getCoinGeckoId('0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270', 137)).toBe('matic-network');
    expect(getCoinGeckoId('0x0000000000000000000000000000000000001010', 137)).toBe('matic-network');
    expect(getCoinGeckoId('0xf97f4df75117a78c1a5a0dbb814af92458539fb4', 42161)).toBe('chainlink');
    expect(getCoinGeckoId('0x350a791bfc2c21f9ed5d10980dad2e2638ffa7f6', 10)).toBe('chainlink');
    expect(getCoinGeckoId('0x7fc66500c84a76ad7e9c93437bfc5ac33e2ddae9', 1)).toBe('aave');
    expect(getCoinGeckoId('0xba5deed8c5c7eb66077afbef7fc956a3441b50e8', 42161)).toBe('aave');
    expect(getCoinGeckoId('0xd533a949740bb3306d119cc777fa900ba034cd52', 1)).toBe('curve-dao-token');
    expect(getCoinGeckoId('0x9f8f72aa9304c8b593d555f12ef6589cc3a579a2', 1)).toBe('maker');
    expect(getCoinGeckoId('0x6b3595068778dd592e39a122f4e5d2460e84dabe', 1)).toBe('sushi');
    expect(getCoinGeckoId('0x4d224452801ac8e21301190b4c1299bbab159e6c', 1)).toBe('apecoin');
    expect(getCoinGeckoId('0xba27ae9b9d90489ef476e5cd14a5d9b8640c8cb3', 1)).toBe('dogecoin');
    expect(getCoinGeckoId('0x95ad61b0a150d79219dcf64e1e6cc01f0b64c4ce', 1)).toBe('shiba-inu');
    expect(getCoinGeckoId('0x4200000000000000000000000000000000000058', 10)).toBe('optimism');
  });

  it('lowercases checksummed token addresses before lookup', () => {
    expect(getCoinGeckoId('0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', 1)).toBe('usd-coin');
    expect(getCoinGeckoId('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', 8453)).toBe('usd-coin');
  });

  it('returns null for unknown tokens, wrong chains or non-hex keys', () => {
    expect(getCoinGeckoId('0x0000000000000000000000000000000000000001', 1)).toBeNull();
    expect(getCoinGeckoId('0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', 42161)).toBeNull();
    expect(getCoinGeckoId('0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', 999)).toBeNull();
    expect(getCoinGeckoId('', 1)).toBeNull();
  });
});

describe('addTokenMapping', () => {
  const ADDRESS = '0xABCDEF0000000000000000000000000000000001';

  it('registers a new token under its lowercased address', () => {
    addTokenMapping(ADDRESS, 1, 'my-token');

    expect(COINGECKO_IDS[ADDRESS.toLowerCase()]).toEqual({ 1: 'my-token' });
    expect(getCoinGeckoId(ADDRESS, 1)).toBe('my-token');
    expect(getCoinGeckoId(ADDRESS.toLowerCase(), 1)).toBe('my-token');
  });

  it('overwrites an existing chain entry and adds mappings for other chains', () => {
    addTokenMapping(ADDRESS, 1, 'first');
    addTokenMapping(ADDRESS, 1, 'second');
    addTokenMapping(ADDRESS, 42161, 'third');

    expect(getCoinGeckoId(ADDRESS, 1)).toBe('second');
    expect(getCoinGeckoId(ADDRESS, 42161)).toBe('third');
    expect(getCoinGeckoId(ADDRESS, 8453)).toBeNull();
  });
});

describe('getCoinGeckoIdAuto', () => {
  const UNKNOWN_ADDRESS = '0x1234567890abcdef1234567890abcdef12345678';

  it('returns a manual mapping without touching the network', async () => {
    await expect(getCoinGeckoIdAuto('0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', 1)).resolves.toBe('weth');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns null for chains without a CoinGecko platform mapping', async () => {
    await expect(getCoinGeckoIdAuto(UNKNOWN_ADDRESS, 999)).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [1, 'ethereum'],
    [42161, 'arbitrum-one'],
    [8453, 'base'],
    [137, 'polygon-pos'],
  ])('matches a coin by lowercased contract address on chain %i platform %s', async (chainId, platform) => {
    fetchMock.mockResolvedValue(
      jsonResponse([
        { id: 'other', platforms: { ethereum: '0x0000000000000000000000000000000000000001' } },
        { id: 'resolved-coin', platforms: { [platform]: UNKNOWN_ADDRESS } },
      ]),
    );

    const checksummed = '0x' + UNKNOWN_ADDRESS.slice(2).toUpperCase();
    await expect(getCoinGeckoIdAuto(checksummed, chainId)).resolves.toBe('resolved-coin');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.coingecko.com/api/v3/coins/list?include_platform=true',
    );
  });

  it('returns null when no coin matches the requested platform and address', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse([
        { id: 'no-platforms' },
        { id: 'other-chain', platforms: { ethereum: UNKNOWN_ADDRESS } },
        { id: 'other-address', platforms: { base: '0x0000000000000000000000000000000000000002' } },
      ]),
    );

    await expect(getCoinGeckoIdAuto(UNKNOWN_ADDRESS, 8453)).resolves.toBeNull();
  });

  it('returns null on a non-ok response without parsing the body', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: 'rate limited' }, { ok: false, status: 429 }));

    await expect(getCoinGeckoIdAuto(UNKNOWN_ADDRESS, 1)).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('returns null when fetch rejects or the response JSON cannot be parsed', async () => {
    fetchMock.mockRejectedValueOnce(new Error('network down'));
    await expect(getCoinGeckoIdAuto(UNKNOWN_ADDRESS, 1)).resolves.toBeNull();

    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error('invalid json');
      },
    });
    await expect(getCoinGeckoIdAuto(UNKNOWN_ADDRESS, 1)).resolves.toBeNull();
  });
});
