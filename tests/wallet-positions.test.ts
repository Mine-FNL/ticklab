/**
 * Unit tests for lib/wallet/positions — position import, pool lookup,
 * token metadata, status math, fee formatting and rebalance heuristics.
 *
 * @wagmi/core readContract and the wallet config are mocked; every test is
 * offline and deterministic.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Pool, Token } from '../types';

const readContractMock = vi.hoisted(() => vi.fn());
const mockConfig = vi.hoisted(() => ({ __mockConfig: true }));

vi.mock('@wagmi/core', () => ({ readContract: readContractMock }));
vi.mock('../lib/wallet/config', () => ({ config: mockConfig }));

import {
  UNISWAP_V3_ADDRESSES,
  importPositions,
  fetchTokenInfo,
  getPoolAddress,
  fetchPool,
  getPositionStatus,
  calculateUncollectedFees,
  formatPosition,
  needsRebalancing,
  type ImportedPosition,
} from '../lib/wallet/positions';

const OWNER = '0x00000000000000000000000000000000000000ff';
const T0 = '0x' + 'a'.repeat(40);
const T1 = '0x' + 'b'.repeat(40);
const T2 = '0x' + 'd'.repeat(40);
const POOL = '0x' + 'c'.repeat(40);
const ZERO = '0x' + '0'.repeat(40);
const Q96 = 1n << 96n;
const MIXED = '0x' + 'AbCd'.repeat(10);
const MIXED_LOWER = '0x' + 'abcd'.repeat(10);

function makeToken(overrides: Partial<Token> = {}): Token {
  return {
    chainId: 1,
    address: T0,
    symbol: 'WETH',
    name: 'Wrapped Ether',
    decimals: 18,
    ...overrides,
  };
}

function makePool(overrides: Partial<Pool> = {}): Pool {
  return {
    chainId: 1,
    address: POOL,
    token0: makeToken({ address: T0, symbol: 'WETH', name: 'Wrapped Ether', decimals: 18 }),
    token1: makeToken({ address: T1, symbol: 'USDC', name: 'USD Coin', decimals: 18 }),
    feeTier: 3000,
    tickSpacing: 60,
    currentTick: 0,
    currentSqrtPriceX96: Q96.toString(),
    currentLiquidity: '1000',
    ...overrides,
  };
}

function makePosition(overrides: Partial<ImportedPosition> = {}): ImportedPosition {
  return {
    id: '1-42',
    chainId: 1,
    tokenId: '42',
    pool: makePool(),
    tickLower: -100,
    tickUpper: 100,
    liquidity: '1000000',
    tokensOwed0: '0',
    tokensOwed1: '0',
    feeGrowthInside0LastX128: '0',
    feeGrowthInside1LastX128: '0',
    nonce: '0',
    operator: '0x' + '00'.repeat(20),
    ...overrides,
  };
}

interface PositionTupleValues {
  nonce: bigint;
  operator: string;
  token0: string;
  token1: string;
  fee: number;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  feeGrowth0: bigint;
  feeGrowth1: bigint;
  owed0: bigint;
  owed1: bigint;
}

function positionTuple(overrides: Partial<PositionTupleValues> = {}): unknown[] {
  const v: PositionTupleValues = {
    nonce: 3n,
    operator: '0x' + '11'.repeat(20),
    token0: T0,
    token1: T1,
    fee: 3000,
    tickLower: -600,
    tickUpper: 600,
    liquidity: 123456789n,
    feeGrowth0: 111n,
    feeGrowth1: 222n,
    owed0: 333n,
    owed1: 444n,
    ...overrides,
  };
  return [
    v.nonce,
    v.operator,
    v.token0,
    v.token1,
    v.fee,
    v.tickLower,
    v.tickUpper,
    v.liquidity,
    v.feeGrowth0,
    v.feeGrowth1,
    v.owed0,
    v.owed1,
  ];
}

function mockImportReads(config: {
  balance: bigint;
  tokenIds: bigint[];
  positions: Record<string, unknown[]>;
  pools?: Record<string, string>;
}): void {
  const pools = config.pools ?? { [T0]: POOL };
  readContractMock.mockImplementation(async (_cfg: unknown, opts: any) => {
    switch (opts.functionName) {
      case 'balanceOf':
        return config.balance;
      case 'tokenOfOwnerByIndex':
        return config.tokenIds[Number(opts.args[1])];
      case 'positions':
        return config.positions[String(opts.args[0])];
      case 'getPool':
        return pools[opts.args[0]] ?? ZERO;
      case 'name':
        return opts.address === T0 ? 'Token Zero' : 'Token One';
      case 'symbol':
        return opts.address === T0 ? 'T0' : 'T1';
      case 'decimals':
        return opts.address === T0 ? 18 : 6;
      case 'slot0':
        return [Q96, -200];
      case 'liquidity':
        return 777n;
      default:
        throw new Error('unexpected readContract: ' + opts.functionName);
    }
  });
}

beforeEach(() => {
  readContractMock.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('UNISWAP_V3_ADDRESSES', () => {
  it('lists deployments for the five chains, with Base-specific contracts', () => {
    const ids = Object.keys(UNISWAP_V3_ADDRESSES)
      .map(Number)
      .sort((a, b) => a - b);
    expect(ids).toEqual([1, 10, 137, 8453, 42161]);

    for (const id of ids) {
      const entry = UNISWAP_V3_ADDRESSES[id];
      expect(entry.positionManager).toMatch(/^0x[0-9a-fA-F]{40}$/);
      expect(entry.factory).toMatch(/^0x[0-9a-fA-F]{40}$/);
      expect(entry.quoter).toMatch(/^0x[0-9a-fA-F]{40}$/);
    }

    const mainnet = UNISWAP_V3_ADDRESSES[1];
    for (const id of [10, 137, 42161]) {
      expect(UNISWAP_V3_ADDRESSES[id]).toEqual(mainnet);
    }

    // Base uses its own deployment, distinct from the canonical mainnet set.
    expect(UNISWAP_V3_ADDRESSES[8453].positionManager).not.toBe(mainnet.positionManager);
    expect(UNISWAP_V3_ADDRESSES[8453].factory).not.toBe(mainnet.factory);
    expect(UNISWAP_V3_ADDRESSES[8453].quoter).not.toBe(mainnet.quoter);
    expect(UNISWAP_V3_ADDRESSES[8453].positionManager).toBe(
      '0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1',
    );
    expect(UNISWAP_V3_ADDRESSES[8453].factory).toBe(
      '0x33128a8fC17869897dcE68Ed026d694621f6FDfD',
    );
    expect(UNISWAP_V3_ADDRESSES[8453].quoter).toBe(
      '0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a',
    );
  });
});

describe('fetchTokenInfo', () => {
  it('reads name, symbol and decimals from the lowercased address', async () => {
    readContractMock.mockImplementation(async (_cfg: unknown, opts: any) => {
      switch (opts.functionName) {
        case 'name':
          return 'Wrapped Ether';
        case 'symbol':
          return 'WETH';
        case 'decimals':
          return 18;
        default:
          throw new Error('unexpected: ' + opts.functionName);
      }
    });

    const token = await fetchTokenInfo(1, MIXED);

    expect(token).toEqual({
      address: MIXED_LOWER,
      chainId: 1,
      decimals: 18,
      symbol: 'WETH',
      name: 'Wrapped Ether',
    });
    expect(readContractMock).toHaveBeenCalledTimes(3);
    const calls = readContractMock.mock.calls;
    for (const call of calls) {
      expect(call[0]).toBe(mockConfig);
      expect(call[1].chainId).toBe(1);
      expect(call[1].address).toBe(MIXED_LOWER);
      expect(Array.isArray(call[1].abi)).toBe(true);
    }
    expect(calls.map((c) => c[1].functionName).sort()).toEqual([
      'decimals',
      'name',
      'symbol',
    ]);
  });

  it('converts a bigint decimals response and preserves the input chain id', async () => {
    readContractMock.mockImplementation(async (_cfg: unknown, opts: any) => {
      if (opts.functionName === 'name') return 'USD Coin';
      if (opts.functionName === 'symbol') return 'USDC';
      if (opts.functionName === 'decimals') return 6n;
      throw new Error('unexpected');
    });

    const token = await fetchTokenInfo(42161, T1);
    expect(token).toEqual({
      address: T1,
      chainId: 42161,
      decimals: 6,
      symbol: 'USDC',
      name: 'USD Coin',
    });
    for (const call of readContractMock.mock.calls) {
      expect(call[1].chainId).toBe(42161);
    }
  });

  it('wraps RPC failures in a descriptive error and logs them', async () => {
    const error = new Error('rpc down');
    readContractMock.mockRejectedValue(error);
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(fetchTokenInfo(1, MIXED)).rejects.toThrow(
      'Failed to fetch token info for ' + MIXED,
    );
    expect(consoleSpy).toHaveBeenCalledWith('Failed to fetch token info:', error);
  });
});

describe('getPoolAddress', () => {
  it('queries the factory with lowercased token addresses and returns a lowercased pool address', async () => {
    readContractMock.mockResolvedValue(MIXED);

    const pool = await getPoolAddress(1, '0x' + 'A'.repeat(40), MIXED, 500);

    expect(pool).toBe(MIXED_LOWER);
    expect(readContractMock).toHaveBeenCalledTimes(1);
    const [cfg, opts] = readContractMock.mock.calls[0] as any[];
    expect(cfg).toBe(mockConfig);
    expect(opts.address).toBe(UNISWAP_V3_ADDRESSES[1].factory);
    expect(opts.functionName).toBe('getPool');
    expect(opts.args).toEqual(['0x' + 'a'.repeat(40), MIXED_LOWER, 500]);
    expect(opts.chainId).toBe(1);
  });

  it('returns null when the factory reports the zero address (pool does not exist)', async () => {
    readContractMock.mockResolvedValue(ZERO);
    await expect(getPoolAddress(1, T0, T1, 3000)).resolves.toBeNull();
  });

  it('uses the Base factory for chain 8453', async () => {
    readContractMock.mockResolvedValue(MIXED);
    await getPoolAddress(8453, T0, T1, 500);
    const opts = readContractMock.mock.calls[0][1] as any;
    expect(opts.address).toBe(UNISWAP_V3_ADDRESSES[8453].factory);
    expect(opts.chainId).toBe(8453);
  });

  it('throws for a chain without a factory before calling RPC', async () => {
    await expect(getPoolAddress(999, T0, T1, 3000)).rejects.toThrow(
      'No factory address for chain 999',
    );
    expect(readContractMock).not.toHaveBeenCalled();
  });

  it('rethrows RPC failures and logs them', async () => {
    const error = new Error('factory reverted');
    readContractMock.mockRejectedValue(error);
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(getPoolAddress(1, T0, T1, 3000)).rejects.toThrow('factory reverted');
    expect(consoleSpy).toHaveBeenCalledWith('Failed to get pool address:', error);
  });
});

describe('fetchPool', () => {
  function mockPoolReads(overrides: {
    poolAddress?: string;
    slot0?: unknown;
    liquidity?: bigint;
    token0?: { name: string; symbol: string; decimals: number };
    token1?: { name: string; symbol: string; decimals: number };
  } = {}) {
    const poolAddress = overrides.poolAddress ?? POOL;
    const slot0 = overrides.slot0 ?? [Q96, 100];
    const liquidity = overrides.liquidity ?? 1000n;
    const tokens: Record<string, { name: string; symbol: string; decimals: number }> = {
      [T0]: overrides.token0 ?? { name: 'Token Zero', symbol: 'T0', decimals: 18 },
      [T1]: overrides.token1 ?? { name: 'Token One', symbol: 'T1', decimals: 6 },
    };
    readContractMock.mockImplementation(async (_cfg: unknown, opts: any) => {
      switch (opts.functionName) {
        case 'getPool':
          return poolAddress;
        case 'name':
          return tokens[opts.address].name;
        case 'symbol':
          return tokens[opts.address].symbol;
        case 'decimals':
          return tokens[opts.address].decimals;
        case 'slot0':
          return slot0;
        case 'liquidity':
          return liquidity;
        default:
          throw new Error('unexpected readContract: ' + opts.functionName);
      }
    });
  }

  it('assembles pool metadata, tick, sqrtPrice and liquidity', async () => {
    mockPoolReads({ slot0: [Q96, -1234], liquidity: 999999n });

    const pool = await fetchPool(1, '0x' + 'A'.repeat(40), '0x' + 'B'.repeat(40), 3000);

    expect(pool).toEqual({
      address: POOL,
      chainId: 1,
      token0: { address: T0, chainId: 1, decimals: 18, symbol: 'T0', name: 'Token Zero' },
      token1: { address: T1, chainId: 1, decimals: 6, symbol: 'T1', name: 'Token One' },
      feeTier: 3000,
      tickSpacing: 60,
      currentSqrtPriceX96: Q96.toString(),
      currentTick: -1234,
      currentLiquidity: '999999',
    });

    const getPoolCall = readContractMock.mock.calls.find(
      (c) => (c[1] as any).functionName === 'getPool',
    )![1] as any;
    expect(getPoolCall.address).toBe(UNISWAP_V3_ADDRESSES[1].factory);
    expect(getPoolCall.args).toEqual([T0, T1, 3000]);
  });

  it('maps known fee tiers to tick spacing and defaults unknown fees to 60', async () => {
    const cases: Array<[number, number]> = [
      [100, 1],
      [500, 10],
      [3000, 60],
      [10000, 200],
      [2500, 60],
    ];
    for (const [fee, spacing] of cases) {
      mockPoolReads();
      const pool = await fetchPool(1, T0, T1, fee);
      expect(pool.feeTier).toBe(fee);
      expect(pool.tickSpacing).toBe(spacing);
    }
  });

  it('throws "Pool does not exist" when the factory returns the zero address', async () => {
    mockPoolReads({ poolAddress: ZERO });
    await expect(fetchPool(1, T0, T1, 3000)).rejects.toThrow('Pool does not exist');
    // Only the factory getPool read happened; no token or slot0 reads.
    expect(readContractMock).toHaveBeenCalledTimes(1);
    expect((readContractMock.mock.calls[0][1] as any).functionName).toBe('getPool');
  });

  it('propagates unsupported-chain errors from getPoolAddress', async () => {
    await expect(fetchPool(999, T0, T1, 3000)).rejects.toThrow(
      'No factory address for chain 999',
    );
    expect(readContractMock).not.toHaveBeenCalled();
  });
});

describe('importPositions', () => {
  it('rejects unsupported chains before any RPC call', async () => {
    await expect(importPositions(999, OWNER)).rejects.toThrow('Chain 999 not supported');
    expect(readContractMock).not.toHaveBeenCalled();
  });

  it('returns an empty list when balanceOf is zero', async () => {
    mockImportReads({ balance: 0n, tokenIds: [], positions: {} });

    const result = await importPositions(1, OWNER);

    expect(result).toEqual([]);
    expect(readContractMock).toHaveBeenCalledTimes(1);
    const [cfg, opts] = readContractMock.mock.calls[0] as any[];
    expect(cfg).toBe(mockConfig);
    expect(opts.address).toBe(UNISWAP_V3_ADDRESSES[1].positionManager);
    expect(opts.functionName).toBe('balanceOf');
    expect(opts.args).toEqual([OWNER]);
    expect(opts.chainId).toBe(1);
  });

  it('imports every owned position with stringified on-chain fields and pool data', async () => {
    mockImportReads({
      balance: 2n,
      tokenIds: [42n, 43n],
      positions: {
        '42': positionTuple(),
        '43': positionTuple({
          nonce: 9n,
          operator: '0x' + '22'.repeat(20),
          fee: 500,
          tickLower: -60,
          tickUpper: 60,
          liquidity: 55n,
          feeGrowth0: 0n,
          feeGrowth1: 8n,
          owed0: 0n,
          owed1: 7n,
        }),
      },
    });

    const result = await importPositions(1, OWNER);

    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({
      id: '1-42',
      chainId: 1,
      tokenId: '42',
      pool: {
        address: POOL,
        chainId: 1,
        token0: { address: T0, chainId: 1, decimals: 18, symbol: 'T0', name: 'Token Zero' },
        token1: { address: T1, chainId: 1, decimals: 6, symbol: 'T1', name: 'Token One' },
        feeTier: 3000,
        tickSpacing: 60,
        currentSqrtPriceX96: Q96.toString(),
        currentTick: -200,
        currentLiquidity: '777',
      },
      tickLower: -600,
      tickUpper: 600,
      liquidity: '123456789',
      tokensOwed0: '333',
      tokensOwed1: '444',
      feeGrowthInside0LastX128: '111',
      feeGrowthInside1LastX128: '222',
      nonce: '3',
      operator: '0x' + '11'.repeat(20),
    });
    expect(result[1].id).toBe('1-43');
    expect(result[1].tokenId).toBe('43');
    expect(result[1].tickLower).toBe(-60);
    expect(result[1].tickUpper).toBe(60);
    expect(result[1].liquidity).toBe('55');
    expect(result[1].feeGrowthInside0LastX128).toBe('0');
    expect(result[1].feeGrowthInside1LastX128).toBe('8');
    expect(result[1].tokensOwed0).toBe('0');
    expect(result[1].tokensOwed1).toBe('7');
    expect(result[1].nonce).toBe('9');
    expect(result[1].operator).toBe('0x' + '22'.repeat(20));
    expect(result[1].pool.feeTier).toBe(500);
    expect(result[1].pool.tickSpacing).toBe(10);

    const calls = readContractMock.mock.calls;
    for (const call of calls) {
      expect(call[0]).toBe(mockConfig);
      expect((call[1] as any).chainId).toBe(1);
    }
    const tokenIdCalls = calls
      .map((c) => c[1] as any)
      .filter((o) => o.functionName === 'tokenOfOwnerByIndex');
    expect(tokenIdCalls.map((o) => o.args)).toEqual([
      [OWNER, 0n],
      [OWNER, 1n],
    ]);
    const positionCalls = calls
      .map((c) => c[1] as any)
      .filter((o) => o.functionName === 'positions');
    expect(positionCalls.map((o) => o.args)).toEqual([[42n], [43n]]);
  });

  it('skips a position whose pool cannot be resolved and continues with the rest', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockImportReads({
      balance: 2n,
      tokenIds: [42n, 43n],
      positions: {
        '42': positionTuple({ token0: T2 }),
        '43': positionTuple(),
      },
      pools: { [T0]: POOL },
    });

    const result = await importPositions(1, OWNER);

    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('1-43');
    expect(result[0].tokenId).toBe('43');
    expect(consoleSpy).toHaveBeenCalledWith('Failed to fetch position 0:', expect.any(Error));
    expect(consoleSpy).toHaveBeenCalledTimes(1);
  });

  it('wraps a balanceOf RPC failure in "Failed to import positions"', async () => {
    const error = new Error('rpc down');
    readContractMock.mockRejectedValue(error);
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(importPositions(1, OWNER)).rejects.toThrow(
      'Failed to import positions: Error: rpc down',
    );
    expect(consoleSpy).toHaveBeenCalledWith('Failed to import positions:', error);
    expect(readContractMock).toHaveBeenCalledTimes(1);
  });
});

describe('getPositionStatus', () => {
  it('reports in-range status, price range, distances and utilization at the midpoint', () => {
    const status = getPositionStatus(makePosition());

    expect(status.isInRange).toBe(true);
    expect(status.currentTick).toBe(0);
    expect(status.priceRange.min).toBeCloseTo(1.0001 ** -100, 12);
    expect(status.priceRange.max).toBeCloseTo(1.0001 ** 100, 12);
    expect(status.currentPrice).toBeCloseTo(1, 12);
    expect(status.distanceToLower).toBe(100);
    expect(status.distanceToUpper).toBe(100);
    expect(status.utilization).toBe(50);
  });

  it('treats the lower and upper ticks as in range with 0% and 100% utilization', () => {
    const lower = getPositionStatus(
      makePosition({ pool: makePool({ currentTick: -100 }), tickLower: -100, tickUpper: 100 }),
    );
    expect(lower.isInRange).toBe(true);
    expect(lower.utilization).toBe(0);
    expect(lower.distanceToLower).toBe(0);
    expect(lower.distanceToUpper).toBe(200);

    const upper = getPositionStatus(
      makePosition({ pool: makePool({ currentTick: 100 }), tickLower: -100, tickUpper: 100 }),
    );
    expect(upper.isInRange).toBe(true);
    expect(upper.utilization).toBe(100);
    expect(upper.distanceToLower).toBe(200);
    expect(upper.distanceToUpper).toBe(0);
  });

  it('reports out-of-range status with absolute tick distances and zero utilization', () => {
    const below = getPositionStatus(
      makePosition({ pool: makePool({ currentTick: -150 }), tickLower: -100, tickUpper: 100 }),
    );
    expect(below.isInRange).toBe(false);
    expect(below.currentTick).toBe(-150);
    expect(below.distanceToLower).toBe(50);
    expect(below.distanceToUpper).toBe(250);
    expect(below.utilization).toBe(0);

    const above = getPositionStatus(
      makePosition({ pool: makePool({ currentTick: 250 }), tickLower: -100, tickUpper: 100 }),
    );
    expect(above.isInRange).toBe(false);
    expect(above.distanceToLower).toBe(350);
    expect(above.distanceToUpper).toBe(150);
    expect(above.utilization).toBe(0);
  });

  it('applies the token1-token0 decimal adjustment to range and price', () => {
    const status = getPositionStatus(
      makePosition({
        pool: makePool({
          token0: makeToken({ address: T0, symbol: 'WETH', decimals: 18 }),
          token1: makeToken({ address: T1, symbol: 'USDC', decimals: 6 }),
          currentTick: 50,
        }),
        tickLower: 0,
        tickUpper: 100,
      }),
    );

    // 10 ** (token1.decimals - token0.decimals) = 10 ** -12
    expect(status.priceRange.min).toBeCloseTo(1e-12, 24);
    expect(status.priceRange.max).toBeCloseTo((1.0001 ** 100) * 1e-12, 24);
    expect(status.currentPrice).toBeCloseTo(1e-12, 24);
  });

  it('derives current price from sqrtPriceX96 and defaults missing price/tick fields', () => {
    const doubled = getPositionStatus(
      makePosition({
        pool: makePool({ currentSqrtPriceX96: (2n * Q96).toString(), currentTick: 100 }),
      }),
    );
    // ((2 * 2^96) / 2^96)^2 = 4
    expect(doubled.currentPrice).toBe(4);

    const missing = getPositionStatus(
      makePosition({
        pool: makePool({ currentTick: undefined, currentSqrtPriceX96: undefined }),
      }),
    );
    expect(missing.currentTick).toBe(0);
    expect(missing.currentPrice).toBe(0);
    expect(missing.isInRange).toBe(true);
    expect(missing.utilization).toBe(50);
  });
});

describe('calculateUncollectedFees', () => {
  function positionWithDecimals(dec0: number, dec1: number): ImportedPosition {
    return makePosition({
      pool: makePool({
        token0: makeToken({ address: T0, decimals: dec0 }),
        token1: makeToken({ address: T1, decimals: dec1 }),
      }),
    });
  }

  it('scales owed amounts by each token decimal count with 6 fractional digits', () => {
    const pos = makePosition({
      pool: makePool({
        token0: makeToken({ address: T0, decimals: 18 }),
        token1: makeToken({ address: T1, decimals: 6 }),
      }),
      tokensOwed0: '2500000000000000000',
      tokensOwed1: '1500000',
    });
    expect(calculateUncollectedFees(pos)).toEqual({
      token0: '2.500000',
      token1: '1.500000',
    });
  });

  it('formats zero and sub-precision amounts as 0.000000', () => {
    expect(calculateUncollectedFees(positionWithDecimals(18, 6))).toEqual({
      token0: '0.000000',
      token1: '0.000000',
    });

    const dust = makePosition({
      ...positionWithDecimals(18, 6),
      tokensOwed0: '1',
      tokensOwed1: '123456789',
    });
    expect(calculateUncollectedFees(dust)).toEqual({
      token0: '0.000000',
      token1: '123.456789',
    });
  });
});

describe('formatPosition', () => {
  it('renders pair, fee tier, price range and in-range marker', () => {
    expect(formatPosition(makePosition())).toBe(
      'WETH/USDC 0.30% [0.9901-1.0100] ✓ In Range',
    );
  });

  it('renders the out-of-range marker when current tick is outside the range', () => {
    expect(formatPosition(makePosition({ pool: makePool({ currentTick: 200 }) }))).toBe(
      'WETH/USDC 0.30% [0.9901-1.0100] ✗ Out of Range',
    );
  });

  it('renders other fee tiers as percentages', () => {
    expect(formatPosition(makePosition({ pool: makePool({ feeTier: 500 }) }))).toBe(
      'WETH/USDC 0.05% [0.9901-1.0100] ✓ In Range',
    );
    expect(formatPosition(makePosition({ pool: makePool({ feeTier: 10000 }) }))).toBe(
      'WETH/USDC 1.00% [0.9901-1.0100] ✓ In Range',
    );
  });
});

describe('needsRebalancing', () => {
  function positionAt(currentTick: number, tickLower: number, tickUpper: number): ImportedPosition {
    return makePosition({
      pool: makePool({ currentTick }),
      tickLower,
      tickUpper,
    });
  }

  it('always recommends rebalancing when out of range', () => {
    expect(needsRebalancing(positionAt(-10, 0, 500))).toBe(true);
    expect(needsRebalancing(positionAt(600, 0, 500))).toBe(true);
    expect(needsRebalancing(positionAt(-10, 0, 500), 0)).toBe(true);
  });

  it('recommends rebalancing when within the default 100-tick threshold of a boundary', () => {
    expect(needsRebalancing(positionAt(50, 0, 500))).toBe(true);
    expect(needsRebalancing(positionAt(450, 0, 500))).toBe(true);
    // Exactly at the threshold is not "closer than threshold".
    expect(needsRebalancing(positionAt(100, 0, 500))).toBe(false);
  });

  it('returns false in the middle of a wide range', () => {
    expect(needsRebalancing(positionAt(250, 0, 500))).toBe(false);
  });

  it('respects a custom threshold and its strict inequality', () => {
    expect(needsRebalancing(positionAt(250, 0, 500), 300)).toBe(true);
    expect(needsRebalancing(positionAt(250, 0, 500), 251)).toBe(true);
    expect(needsRebalancing(positionAt(250, 0, 500), 250)).toBe(false);
    // At the range edge with threshold 0: distance 0 is not < 0.
    expect(needsRebalancing(positionAt(0, 0, 500), 0)).toBe(false);
  });
});
