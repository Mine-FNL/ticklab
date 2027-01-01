/**
 * Unit tests for lib/wallet — chain routing, position fetching via a mocked
 * viem public client, and the pure display helpers.
 *
 * No network or browser APIs are touched: viem and the chain objects are
 * mocked at module boundaries.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => {
  const readContract = vi.fn();
  const createPublicClient = vi.fn(() => ({ readContract }));
  const http = vi.fn(() => 'mock-transport');
  return { readContract, createPublicClient, http };
});

vi.mock('viem', () => ({
  createPublicClient: mocks.createPublicClient,
  http: mocks.http,
  getAddress: (address: string) => address,
}));

vi.mock('viem/chains', () => ({
  mainnet: { id: 1, name: 'mainnet' },
  arbitrum: { id: 42161, name: 'arbitrum' },
  base: { id: 8453, name: 'base' },
  optimism: { id: 10, name: 'optimism' },
  polygon: { id: 137, name: 'polygon' },
}));

import {
  POSITION_MANAGER_ADDRESSES,
  fetchUserPositions,
  isPositionInRange,
  formatTokenAmount,
  formatUnclaimedFees,
  type LPPosition,
} from '../lib/wallet';

const OWNER = '0x00000000000000000000000000000000000000ff' as const;
const TOKEN_A = '0x00000000000000000000000000000000000000a0';
const TOKEN_B = '0x00000000000000000000000000000000000000b0';

const TOKEN_META: Record<string, { symbol: string; decimals: number }> = {
  [TOKEN_A]: { symbol: 'WETH', decimals: 18 },
  [TOKEN_B]: { symbol: 'USDC', decimals: 6 },
};

interface RawPosition {
  token0: string;
  token1: string;
  fee: number;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  tokensOwed0: bigint;
  tokensOwed1: bigint;
}

function mockPositionReads(
  balance: bigint,
  tokenIds: bigint[],
  positions: Record<string, RawPosition>,
): void {
  mocks.readContract.mockImplementation(async (call: any) => {
    switch (call.functionName) {
      case 'balanceOf':
        return balance;
      case 'tokenOfOwnerByIndex':
        return tokenIds[Number(call.args[1])];
      case 'positions':
        return positions[String(call.args[0])];
      case 'symbol':
        return TOKEN_META[String(call.address).toLowerCase()].symbol;
      case 'decimals':
        return TOKEN_META[String(call.address).toLowerCase()].decimals;
      default:
        throw new Error('unexpected readContract: ' + call.functionName);
    }
  });
}

function positionFixture(overrides: Partial<LPPosition> = {}): LPPosition {
  return {
    tokenId: 1n,
    token0: TOKEN_A,
    token1: TOKEN_B,
    feeTier: 3000,
    tickLower: -60000,
    tickUpper: 60000,
    liquidity: 0n,
    tokensOwed0: 0n,
    tokensOwed1: 0n,
    ...overrides,
  };
}

beforeEach(() => {
  mocks.readContract.mockReset();
  mocks.createPublicClient.mockClear();
  mocks.http.mockClear();
});

describe('POSITION_MANAGER_ADDRESSES', () => {
  it('covers the five supported chains with 20-byte addresses', () => {
    const ids = Object.keys(POSITION_MANAGER_ADDRESSES)
      .map(Number)
      .sort((a, b) => a - b);
    expect(ids).toEqual([1, 10, 137, 8453, 42161]);
    for (const id of ids) {
      expect(POSITION_MANAGER_ADDRESSES[id]).toMatch(/^0x[0-9a-fA-F]{40}$/);
    }
  });
});

describe('fetchUserPositions', () => {
  it('maps each chain id to its viem chain and position manager', async () => {
    const chainIds = [1, 42161, 8453, 10, 137] as const;
    mocks.readContract.mockImplementation(async (call: any) => {
      if (call.functionName === 'balanceOf') return 0n;
      throw new Error('unexpected readContract: ' + call.functionName);
    });

    for (const chainId of chainIds) {
      const result = await fetchUserPositions(OWNER, chainId);
      expect(result).toEqual([]);

      const clientArg = mocks.createPublicClient.mock.calls[
        mocks.createPublicClient.mock.calls.length - 1
      ][0] as any;
      expect(clientArg.chain.id).toBe(chainId);
      expect(clientArg.transport).toBe('mock-transport');

      const rpcArg = mocks.readContract.mock.calls[
        mocks.readContract.mock.calls.length - 1
      ][0] as any;
      expect(rpcArg.functionName).toBe('balanceOf');
      expect(rpcArg.address).toBe(POSITION_MANAGER_ADDRESSES[chainId]);
      expect(rpcArg.args).toEqual([OWNER]);
    }
    expect(mocks.http).toHaveBeenCalledTimes(chainIds.length);
  });

  it('falls back to mainnet in getChain for an unknown chain, then rejects as unsupported', async () => {
    mocks.readContract.mockResolvedValue(0n);

    await expect(fetchUserPositions(OWNER, 999)).rejects.toThrow('Unsupported chain: 999');

    expect(mocks.createPublicClient).toHaveBeenCalledTimes(1);
    const clientArg = mocks.createPublicClient.mock.calls[0][0] as any;
    expect(clientArg.chain.id).toBe(1);
    // The unsupported-chain guard fires before any RPC read.
    expect(mocks.readContract).not.toHaveBeenCalled();
  });

  it('returns an empty list and stops after balanceOf when the wallet owns no positions', async () => {
    mockPositionReads(0n, [], {});

    const result = await fetchUserPositions(OWNER, 1);
    expect(result).toEqual([]);
    expect(mocks.readContract).toHaveBeenCalledTimes(1);
    const only = mocks.readContract.mock.calls[0][0] as any;
    expect(only.functionName).toBe('balanceOf');
    expect(only.address).toBe(POSITION_MANAGER_ADDRESSES[1]);
    expect(mocks.createPublicClient).toHaveBeenCalledTimes(1);
  });

  it('fetches each NFT position with its token metadata in ownership order', async () => {
    mockPositionReads(2n, [7n, 9n], {
      '7': {
        token0: TOKEN_A,
        token1: TOKEN_B,
        fee: 500,
        tickLower: -100,
        tickUpper: 100,
        liquidity: 1234n,
        tokensOwed0: 11n,
        tokensOwed1: 22n,
      },
      '9': {
        token0: TOKEN_B,
        token1: TOKEN_A,
        fee: 3000,
        tickLower: -600,
        tickUpper: 600,
        liquidity: 5678n,
        tokensOwed0: 0n,
        tokensOwed1: 5n,
      },
    });

    const result = await fetchUserPositions(OWNER, 1);

    expect(result).toEqual([
      {
        tokenId: 7n,
        token0: TOKEN_A,
        token1: TOKEN_B,
        feeTier: 500,
        tickLower: -100,
        tickUpper: 100,
        liquidity: 1234n,
        tokensOwed0: 11n,
        tokensOwed1: 22n,
        symbol0: 'WETH',
        symbol1: 'USDC',
        decimals0: 18,
        decimals1: 6,
      },
      {
        tokenId: 9n,
        token0: TOKEN_B,
        token1: TOKEN_A,
        feeTier: 3000,
        tickLower: -600,
        tickUpper: 600,
        liquidity: 5678n,
        tokensOwed0: 0n,
        tokensOwed1: 5n,
        symbol0: 'USDC',
        symbol1: 'WETH',
        decimals0: 6,
        decimals1: 18,
      },
    ]);

    const calls = mocks.readContract.mock.calls.map((c) => c[0] as any);
    const tokenIdCalls = calls.filter((c) => c.functionName === 'tokenOfOwnerByIndex');
    expect(tokenIdCalls.map((c) => c.args)).toEqual([
      [OWNER, 0n],
      [OWNER, 1n],
    ]);

    const positionCalls = calls.filter((c) => c.functionName === 'positions');
    expect(positionCalls.map((c) => c.args)).toEqual([[7n], [9n]]);

    // Each position reads symbol/decimals for token0 then token1 (metadata
    // follows the position's own token order, which differs between the two).
    const symbolCalls = calls.filter((c) => c.functionName === 'symbol');
    expect(symbolCalls.map((c) => String(c.address).toLowerCase())).toEqual([
      TOKEN_A,
      TOKEN_B,
      TOKEN_B,
      TOKEN_A,
    ]);
    const decimalsCalls = calls.filter((c) => c.functionName === 'decimals');
    expect(decimalsCalls.map((c) => String(c.address).toLowerCase())).toEqual([
      TOKEN_A,
      TOKEN_B,
      TOKEN_B,
      TOKEN_A,
    ]);
  });
});

describe('isPositionInRange', () => {
  it('treats both range boundaries as inclusive', () => {
    expect(isPositionInRange(0, 0, 100)).toBe(true);
    expect(isPositionInRange(100, 0, 100)).toBe(true);
    expect(isPositionInRange(-100, -100, 100)).toBe(true);
  });

  it('returns false outside the range', () => {
    expect(isPositionInRange(-1, 0, 100)).toBe(false);
    expect(isPositionInRange(101, 0, 100)).toBe(false);
    expect(isPositionInRange(-101, -100, 100)).toBe(false);
  });
});

describe('formatTokenAmount', () => {
  it('scales by decimals and defaults to 4 fractional digits', () => {
    expect(formatTokenAmount(1234567890000000000n, 18, 'ETH')).toBe('1.2346 ETH');
    expect(formatTokenAmount(0n, 18, 'ETH')).toBe('0.0000 ETH');
  });

  it('respects a custom decimalsToShow', () => {
    expect(formatTokenAmount(500000n, 6, 'USDC', 2)).toBe('0.50 USDC');
    expect(formatTokenAmount(1_500_000n, 6, 'USDC', 6)).toBe('1.500000 USDC');
    expect(formatTokenAmount(42n, 0, 'NFT', 0)).toBe('42 NFT');
  });
});

describe('formatUnclaimedFees', () => {
  it('joins both owed token amounts with " + "', () => {
    const pos = positionFixture({
      tokensOwed0: 1_500_000_000_000_000_000n,
      tokensOwed1: 250_000_000n,
      symbol0: 'WETH',
      symbol1: 'USDC',
      decimals0: 18,
      decimals1: 6,
    });
    expect(formatUnclaimedFees(pos)).toBe('1.5000 WETH + 250.0000 USDC');
  });

  it('shows only the owed token when the other is zero', () => {
    const only0 = positionFixture({
      tokensOwed0: 2_000_000_000_000_000_000n,
      tokensOwed1: 0n,
      symbol0: 'WETH',
      symbol1: 'USDC',
      decimals0: 18,
      decimals1: 6,
    });
    expect(formatUnclaimedFees(only0)).toBe('2.0000 WETH');

    const only1 = positionFixture({
      tokensOwed0: 0n,
      tokensOwed1: 1_000_000n,
      symbol0: 'WETH',
      symbol1: 'USDC',
      decimals0: 18,
      decimals1: 6,
    });
    expect(formatUnclaimedFees(only1)).toBe('1.0000 USDC');
  });

  it('returns "None" when nothing is owed', () => {
    expect(formatUnclaimedFees(positionFixture())).toBe('None');
  });

  it('skips tokens that are owed but lack resolved symbol or decimals', () => {
    const missingSymbol = positionFixture({
      tokensOwed0: 1_000_000_000_000_000_000n,
      tokensOwed1: 500_000n,
      decimals0: 18,
      decimals1: 6,
      symbol1: 'USDC',
    });
    expect(formatUnclaimedFees(missingSymbol)).toBe('0.5000 USDC');

    const missingDecimals = positionFixture({
      tokensOwed0: 1_000_000_000_000_000_000n,
      symbol0: 'WETH',
    });
    expect(formatUnclaimedFees(missingDecimals)).toBe('None');
  });
});

describe('POSITION_MANAGER_ADDRESSES canonical values', () => {
  // Regression: the Base entry held a garbled address, so Base wallet reads
  // targeted the wrong contract. Canonical value per Uniswap's Base deployments
  // page: https://developers.uniswap.org/docs/protocols/v3/deployments/v3-base-deployments
  it('uses the canonical Uniswap V3 position manager on Base', () => {
    expect(POSITION_MANAGER_ADDRESSES[8453].toLowerCase()).toBe(
      '0x03a520b32c04bf3beef7beb72e919cf822ed34f1',
    );
  });

  it('uses the shared canonical position manager on the other chains', () => {
    const shared = '0xc36442b4a4522e871399cd717abdd847ab11fe88';
    for (const chainId of [1, 42161, 10, 137]) {
      expect(POSITION_MANAGER_ADDRESSES[chainId].toLowerCase()).toBe(shared);
    }
  });
});
