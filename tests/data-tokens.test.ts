/**
 * Unit tests for lib/data/tokens.ts — ERC20 metadata resolution, CoinGecko
 * price lookup, cache TTL handling and pool-derived price fallback.
 *
 * viem's createPublicClient/http are replaced with fakes, the rpc helpers used
 * by calculateTokenPriceFromPool are stubbed, and fetch is a fake.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('viem', async (importOriginal) => {
  const actual = await importOriginal<typeof import('viem')>();
  return { ...actual, createPublicClient: vi.fn(), http: vi.fn() };
});

vi.mock('../lib/data/rpc', () => ({
  getPoolFromFactory: vi.fn(),
  fetchPoolState: vi.fn(),
}));

import { createPublicClient, http } from 'viem';
import { getPoolFromFactory, fetchPoolState } from '../lib/data/rpc';
import { CACHE_TTL, ERC20_ABI } from '../lib/constants';
import {
  calculateTokenPriceFromPool,
  clearTokenCache,
  getTokenLogoUrl,
  isLikelyToken,
  isValidAddress,
  resolveToken,
  resolveTokens,
} from '../lib/data/tokens';

const ADDRESS = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const CHECKSUMMED = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const OTHER = '0x2222222222222222222222222222222222222222';
const UNSUPPORTED_CHAIN = 999999;
const TOKEN_TTL = CACHE_TTL.TOKEN_METADATA;

const response = (body: unknown, init: { ok?: boolean; status?: number } = {}) => ({
  ok: init.ok ?? true,
  status: init.status ?? 200,
  json: async () => body,
});

const readContractMock = vi.fn();
let fetchMock: ReturnType<typeof vi.fn>;

function setClient() {
  vi.mocked(createPublicClient).mockReturnValue({
    readContract: readContractMock,
  } as unknown as ReturnType<typeof createPublicClient>);
}

type MetadataField = string | number | Error;

function mockMetadata(
  overrides: { name?: MetadataField; symbol?: MetadataField; decimals?: MetadataField } = {},
) {
  const values = { name: 'USD Coin', symbol: 'USDC', decimals: 6, ...overrides };
  readContractMock.mockImplementation(async ({ functionName }: { functionName: string }) => {
    const value = values[functionName as keyof typeof values];
    if (value instanceof Error) throw value;
    return value;
  });
}

const clientOptions = (callIndex = 0) =>
  vi.mocked(createPublicClient).mock.calls[callIndex][0] as {
    chain: { id: number };
    transport: unknown;
  };

beforeEach(() => {
  clearTokenCache();
  readContractMock.mockReset();
  vi.mocked(createPublicClient).mockReset();
  vi.mocked(http).mockReset();
  vi.mocked(http).mockReturnValue({} as unknown as ReturnType<typeof http>);
  vi.mocked(getPoolFromFactory).mockReset();
  vi.mocked(fetchPoolState).mockReset();
  setClient();
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('address validation helpers', () => {
  it('accepts valid lowercase and checksummed addresses', () => {
    expect(isValidAddress(ADDRESS)).toBe(true);
    expect(isValidAddress(CHECKSUMMED)).toBe(true);
    expect(isLikelyToken(ADDRESS)).toBe(true);
  });

  it('rejects malformed addresses', () => {
    expect(isValidAddress('0x1234')).toBe(false);
    expect(isValidAddress('not-an-address')).toBe(false);
    expect(isLikelyToken('0xzzzz')).toBe(false);
  });
});

describe('getTokenLogoUrl', () => {
  it.each([
    [1, 'ethereum'],
    [42161, 'arbitrum'],
    [8453, 'base'],
    [10, 'optimism'],
    [137, 'polygon'],
  ])('builds the Trust Wallet asset URL for chain %i', (chainId, chainName) => {
    expect(getTokenLogoUrl(chainId, CHECKSUMMED)).toBe(
      `https://raw.githubusercontent.com/trustwallet/assets/master/blockchains/${chainName}/assets/${ADDRESS}/logo.png`,
    );
  });

  it('returns undefined for an unsupported chain', () => {
    expect(getTokenLogoUrl(UNSUPPORTED_CHAIN, ADDRESS)).toBeUndefined();
  });
});

describe('resolveToken', () => {
  it('rejects malformed addresses before touching any client or network', async () => {
    await expect(resolveToken(1, '0x1234')).rejects.toThrow('Invalid Ethereum address: 0x1234');
    expect(createPublicClient).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects unsupported chains', async () => {
    await expect(resolveToken(UNSUPPORTED_CHAIN, ADDRESS)).rejects.toThrow(
      `Unsupported chain ID: ${UNSUPPORTED_CHAIN}`,
    );
    expect(createPublicClient).not.toHaveBeenCalled();
  });

  it('reads name, symbol and decimals from the contract and attaches the CoinGecko price', async () => {
    mockMetadata();
    fetchMock.mockResolvedValue(response({ [ADDRESS]: { usd: 1.01 } }));

    const token = await resolveToken(1, CHECKSUMMED);

    expect(token).toEqual({
      address: ADDRESS,
      chainId: 1,
      name: 'USD Coin',
      symbol: 'USDC',
      decimals: 6,
      priceUSD: 1.01,
      verified: true,
    });
    expect(createPublicClient).toHaveBeenCalledTimes(1);
    expect(clientOptions().chain.id).toBe(1);
    expect(readContractMock.mock.calls.map((call) => call[0].functionName)).toEqual([
      'name',
      'symbol',
      'decimals',
    ]);
    for (const call of readContractMock.mock.calls) {
      expect(call[0].address).toBe(ADDRESS);
      expect(call[0].abi).toBe(ERC20_ABI);
    }
    expect(vi.mocked(http)).toHaveBeenCalledWith('https://ethereum.publicnode.com', {
      timeout: 10000,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      `https://api.coingecko.com/api/v3/simple/token_price/ethereum?contract_addresses=${ADDRESS}&vs_currencies=usd`,
      { headers: { Accept: 'application/json' } },
    );
  });

  it.each([
    [1, 'ethereum', 'https://ethereum.publicnode.com'],
    [42161, 'arbitrum-one', 'https://arb1.arbitrum.io/rpc'],
    [8453, 'base', 'https://mainnet.base.org'],
    [10, 'optimistic-ethereum', 'https://mainnet.optimism.io'],
    [137, 'polygon-pos', 'https://polygon-rpc.com'],
  ])(
    'maps chain %i to its RPC endpoint, CoinGecko platform and chain config',
    async (chainId, platform, rpcUrl) => {
      mockMetadata();
      fetchMock.mockResolvedValue(response({ [ADDRESS]: { usd: 2 } }));

      const token = await resolveToken(chainId, ADDRESS);

      expect(token.chainId).toBe(chainId);
      expect(token.priceUSD).toBe(2);
      expect(clientOptions().chain.id).toBe(chainId);
      expect(vi.mocked(http)).toHaveBeenCalledWith(rpcUrl, { timeout: 10000 });
      expect(fetchMock).toHaveBeenCalledWith(
        `https://api.coingecko.com/api/v3/simple/token_price/${platform}?contract_addresses=${ADDRESS}&vs_currencies=usd`,
        { headers: { Accept: 'application/json' } },
      );
    },
  );

  it('falls back to defaults when name and symbol calls fail', async () => {
    mockMetadata({
      name: new Error('name reverted'),
      symbol: new Error('symbol reverted'),
      decimals: 8,
    });
    fetchMock.mockResolvedValue(response({}));

    const token = await resolveToken(1, ADDRESS);

    expect(token.name).toBe('Unknown Token');
    expect(token.symbol).toBe('???');
    expect(token.decimals).toBe(8);
    expect(token.priceUSD).toBeUndefined();
    expect(token.verified).toBe(true);
  });

  it('defaults decimals to 18 when the decimals call fails', async () => {
    mockMetadata({ decimals: new Error('no decimals') });
    fetchMock.mockResolvedValue(response({}));

    const token = await resolveToken(1, ADDRESS);

    expect(token.decimals).toBe(18);
    expect(token.symbol).toBe('USDC');
  });

  it('preserves a zero decimals value', async () => {
    mockMetadata({ decimals: 0 });
    fetchMock.mockResolvedValue(response({}));

    const token = await resolveToken(1, ADDRESS);

    expect(token.decimals).toBe(0);
  });

  it('throws when neither symbol nor decimals can be read', async () => {
    mockMetadata({
      name: new Error('no name'),
      symbol: new Error('no symbol'),
      decimals: new Error('no decimals'),
    });

    await expect(resolveToken(1, CHECKSUMMED)).rejects.toThrow(
      `Address ${CHECKSUMMED} is not a valid ERC20 token`,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps the token when CoinGecko responds with an error', async () => {
    mockMetadata();
    fetchMock.mockResolvedValue(response({}, { ok: false, status: 429 }));

    const token = await resolveToken(1, ADDRESS);

    expect(token.symbol).toBe('USDC');
    expect(token.priceUSD).toBeUndefined();
  });

  it('keeps the token when the CoinGecko request rejects', async () => {
    mockMetadata();
    fetchMock.mockRejectedValue(new Error('rate limited'));

    const token = await resolveToken(1, ADDRESS);

    expect(token.address).toBe(ADDRESS);
    expect(token.priceUSD).toBeUndefined();
  });

  it('leaves the price undefined when CoinGecko has no entry for the token', async () => {
    mockMetadata();
    fetchMock.mockResolvedValue(response({ [OTHER]: { usd: 5 } }));

    const token = await resolveToken(1, ADDRESS);

    expect(token.priceUSD).toBeUndefined();
  });
});

describe('resolveToken caching', () => {
  it('serves repeat resolutions from cache regardless of address casing', async () => {
    mockMetadata();
    fetchMock.mockResolvedValue(response({ [ADDRESS]: { usd: 1 } }));

    const first = await resolveToken(1, CHECKSUMMED);
    const second = await resolveToken(1, ADDRESS);

    expect(second).toBe(first);
    expect(readContractMock).toHaveBeenCalledTimes(3);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(createPublicClient).toHaveBeenCalledTimes(1);
  });

  it('refetches once the metadata cache expires', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    mockMetadata();
    fetchMock.mockResolvedValue(response({ [ADDRESS]: { usd: 1 } }));

    await resolveToken(1, ADDRESS);
    now.mockReturnValue(1_000_000 + TOKEN_TTL - 1);
    await resolveToken(1, ADDRESS);
    expect(readContractMock).toHaveBeenCalledTimes(3);

    now.mockReturnValue(1_000_000 + TOKEN_TTL);
    await resolveToken(1, ADDRESS);
    expect(readContractMock).toHaveBeenCalledTimes(6);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(createPublicClient).toHaveBeenCalledTimes(2);
  });

  it('clears cached tokens on clearTokenCache', async () => {
    mockMetadata();
    fetchMock.mockResolvedValue(response({ [ADDRESS]: { usd: 1 } }));

    await resolveToken(1, ADDRESS);
    clearTokenCache();
    await resolveToken(1, ADDRESS);

    expect(readContractMock).toHaveBeenCalledTimes(6);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('resolveTokens', () => {
  it('resolves multiple addresses in input order', async () => {
    readContractMock.mockImplementation(
      async ({ address, functionName }: { address: string; functionName: string }) => {
        const isOther = address === OTHER;
        if (functionName === 'name') return isOther ? 'Other Token' : 'USD Coin';
        if (functionName === 'symbol') return isOther ? 'OTH' : 'USDC';
        return isOther ? 8 : 6;
      },
    );
    fetchMock.mockImplementation(async (url: string) => {
      const addr = url.includes(OTHER) ? OTHER : ADDRESS;
      return response({ [addr]: { usd: addr === OTHER ? 3 : 1 } });
    });

    const tokens = await resolveTokens(1, [ADDRESS, OTHER]);

    expect(tokens.map((token) => token.symbol)).toEqual(['USDC', 'OTH']);
    expect(tokens.map((token) => token.decimals)).toEqual([6, 8]);
    expect(tokens.map((token) => token.priceUSD)).toEqual([1, 3]);
    expect(tokens.map((token) => token.address)).toEqual([ADDRESS, OTHER]);
    expect(readContractMock).toHaveBeenCalledTimes(6);
  });

  it('rejects if any address is invalid', async () => {
    mockMetadata();
    fetchMock.mockResolvedValue(response({ [ADDRESS]: { usd: 1 } }));

    await expect(resolveTokens(1, [ADDRESS, '0xbad'])).rejects.toThrow(
      'Invalid Ethereum address: 0xbad',
    );
  });
});

describe('calculateTokenPriceFromPool', () => {
  const Q96 = 2n ** 96n;
  const QUOTE = OTHER;
  const stateWithSqrt = (sqrtPriceX96: bigint) =>
    ({ sqrtPriceX96 } as unknown as Awaited<ReturnType<typeof fetchPoolState>>);

  it('returns undefined and tries every fee tier when no pool exists', async () => {
    vi.mocked(getPoolFromFactory).mockResolvedValue(null);

    const result = await calculateTokenPriceFromPool(1, ADDRESS, QUOTE);

    expect(result).toBeUndefined();
    expect(vi.mocked(getPoolFromFactory).mock.calls.map((call) => call[3])).toEqual([
      3000, 500, 10000, 100,
    ]);
    expect(
      vi.mocked(getPoolFromFactory).mock.calls.every(
        (call) => call[0] === 1 && call[1] === ADDRESS && call[2] === QUOTE,
      ),
    ).toBe(true);
    expect(fetchPoolState).not.toHaveBeenCalled();
  });

  it('stops at the first existing pool and derives price from sqrtPriceX96', async () => {
    vi.mocked(getPoolFromFactory)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce('0xpool500');
    vi.mocked(fetchPoolState).mockResolvedValue(stateWithSqrt(2n * Q96));

    const result = await calculateTokenPriceFromPool(1, ADDRESS, QUOTE);

    expect(result).toBe(4);
    expect(vi.mocked(getPoolFromFactory).mock.calls.map((call) => call[3])).toEqual([
      3000, 500,
    ]);
    expect(fetchPoolState).toHaveBeenCalledWith(1, '0xpool500');
  });

  it('continues to the next fee tier when reading pool state fails', async () => {
    vi.mocked(getPoolFromFactory)
      .mockResolvedValueOnce('0xpool3000')
      .mockResolvedValueOnce('0xpool500');
    vi.mocked(fetchPoolState)
      .mockRejectedValueOnce(new Error('rpc down'))
      .mockResolvedValueOnce(stateWithSqrt(Q96));

    const result = await calculateTokenPriceFromPool(1, ADDRESS, QUOTE);

    expect(result).toBe(1);
    expect(vi.mocked(fetchPoolState).mock.calls.map((call) => call[1])).toEqual([
      '0xpool3000',
      '0xpool500',
    ]);
  });

  it('continues past factory errors and returns undefined if every tier throws', async () => {
    vi.mocked(getPoolFromFactory).mockRejectedValue(new Error('factory failure'));

    const result = await calculateTokenPriceFromPool(1, ADDRESS, QUOTE);

    expect(result).toBeUndefined();
    expect(vi.mocked(getPoolFromFactory)).toHaveBeenCalledTimes(4);
  });
});
