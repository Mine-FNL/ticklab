/**
 * Unit tests for lib/univ4/pool.ts — V4 pool key hashing/sorting plus the
 * async pool-state discovery pipeline.
 *
 * All RPC access is mocked: viem's createPublicClient is replaced with a fake
 * client whose readContract handler is driven per test, and the token
 * metadata helpers in '@/lib/data/rpc' are stubbed. No network is touched.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('viem', async (importOriginal) => {
  const actual = await importOriginal<typeof import('viem')>();
  return { ...actual, createPublicClient: vi.fn() };
});

vi.mock('@/lib/data/rpc', () => ({
  fetchTokenMetadata: vi.fn(),
  executeWithFailover: vi.fn(),
  getPublicClients: vi.fn(),
}));

import { createPublicClient } from 'viem';
import { fetchTokenMetadata } from '@/lib/data/rpc';

import {
  hashPoolKey,
  sortCurrencies,
  fetchV4PoolState,
  v4PoolExists,
  discoverV4Pools,
  discoverV4PoolsByToken,
  getV4Pool,
  type V4PoolKey,
  type V4PoolState,
} from '../lib/univ4/pool';
import {
  V4_NO_HOOKS_ADDRESS,
  V4_POOL_MANAGER_ADDRESSES,
  V4_SUPPORTED_FEE_TIERS,
} from '../lib/univ4/constants';

const Q96 = 1n << 96n;

// Addresses chosen so TOKEN_B < TOKEN_A after lowercasing.
const TOKEN_A = '0x4444444444444444444444444444444444444444';
const TOKEN_B = '0x2222222222222222222222222222222222222222';
const HOOK = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd';
const POOL_ID = '0x' + 'ab'.repeat(32);

const readContractMock = vi.fn();

function setClient() {
  vi.mocked(createPublicClient).mockReturnValue({
    readContract: readContractMock,
  } as unknown as ReturnType<typeof createPublicClient>);
}

type Slot0 = [bigint, number, number, number];
interface MockPool {
  slot0: Slot0;
  liquidity: bigint;
}

/**
 * Route readContract calls to a poolId → state map; any other poolId rejects
 * the same way a missing pool does on-chain (so v4PoolExists reports false).
 */
function mockPools(pools: Record<string, MockPool>) {
  readContractMock.mockImplementation(
    async ({
      functionName,
      args,
    }: {
      functionName: string;
      args: [string];
    }) => {
      const entry = pools[args[0]];
      if (!entry) throw new Error('pool not found');
      return functionName === 'getSlot0' ? entry.slot0 : entry.liquidity;
    }
  );
}

function metadataFor(chainId: number, address: string) {
  return {
    chainId,
    address: address.toLowerCase(),
    symbol: 'TKN',
    name: 'Test Token',
    decimals: 18,
    verified: true,
  };
}

beforeEach(() => {
  readContractMock.mockReset();
  vi.mocked(createPublicClient).mockReset();
  vi.mocked(fetchTokenMetadata).mockReset();
  setClient();
  vi.mocked(fetchTokenMetadata).mockImplementation(async (chainId, address) =>
    metadataFor(chainId, address)
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('sortCurrencies', () => {
  it('lowercases both addresses and orders them ascending', () => {
    const aUpper = '0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    const bUpper = '0xBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
    expect(sortCurrencies(aUpper, bUpper)).toEqual([aUpper.toLowerCase(), bUpper.toLowerCase()]);
    expect(sortCurrencies(bUpper, aUpper)).toEqual([aUpper.toLowerCase(), bUpper.toLowerCase()]);
  });

  it('returns the same lowercase address twice for equal inputs', () => {
    expect(sortCurrencies('0xAbC', '0xabc')).toEqual(['0xabc', '0xabc']);
  });
});

describe('hashPoolKey', () => {
  const key: V4PoolKey = {
    currency0: TOKEN_B,
    currency1: TOKEN_A,
    fee: 3000,
    tickSpacing: 60,
    hooks: V4_NO_HOOKS_ADDRESS,
  };

  it('is deterministic for the same pool key', () => {
    expect(hashPoolKey(key)).toBe(hashPoolKey({ ...key }));
    expect(hashPoolKey(key)).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it('changes when either currency changes', () => {
    const other = '0x5555555555555555555555555555555555555555';
    expect(hashPoolKey({ ...key, currency0: other })).not.toBe(hashPoolKey(key));
    expect(hashPoolKey({ ...key, currency1: other })).not.toBe(hashPoolKey(key));
  });
});

describe('fetchV4PoolState', () => {
  it('rejects chains without a V4 PoolManager (Polygon intentionally omitted)', async () => {
    await expect(fetchV4PoolState(137, POOL_ID)).rejects.toThrow(
      'No V4 PoolManager for chain 137'
    );
    await expect(fetchV4PoolState(999_999, POOL_ID)).rejects.toThrow(
      'No V4 PoolManager for chain 999999'
    );
    expect(createPublicClient).not.toHaveBeenCalled();
  });

  it('rejects a chain that has a manager address but no client config', async () => {
    // Sepolia (11155111) has a PoolManager entry in constants, but pool.ts
    // has no chainConfigs entry for it.
    const sepoliaId = 11155111;
    expect(V4_POOL_MANAGER_ADDRESSES[sepoliaId]).toBeDefined();
    await expect(fetchV4PoolState(sepoliaId, POOL_ID)).rejects.toThrow(
      `Unsupported chain ID: ${sepoliaId}`
    );
  });

  it('reads slot0 and liquidity from the PoolManager and returns the state', async () => {
    const slot0: Slot0 = [Q96, 1234, 100, 3000];
    mockPools({ [POOL_ID]: { slot0, liquidity: 9_876_543_210n } });

    const state = await fetchV4PoolState(1, POOL_ID);
    expect(state).toEqual({
      sqrtPriceX96: Q96,
      tick: 1234,
      protocolFee: 100,
      lpFee: 3000,
      liquidity: 9_876_543_210n,
    });

    expect(createPublicClient).toHaveBeenCalledTimes(1);
    expect(readContractMock).toHaveBeenCalledTimes(2);
    const calls = readContractMock.mock.calls.map(([call]) => call);
    expect(calls).toContainEqual(
      expect.objectContaining({
        address: V4_POOL_MANAGER_ADDRESSES[1],
        functionName: 'getSlot0',
        args: [POOL_ID],
      })
    );
    expect(calls).toContainEqual(
      expect.objectContaining({
        address: V4_POOL_MANAGER_ADDRESSES[1],
        functionName: 'getLiquidity',
        args: [POOL_ID],
      })
    );
  });

  it('defaults liquidity to 0n when only the liquidity read fails', async () => {
    readContractMock.mockImplementation(async ({ functionName }: { functionName: string }) => {
      if (functionName === 'getSlot0') return [Q96, 5, 0, 500];
      throw new Error('rpc failed');
    });

    const state = await fetchV4PoolState(1, POOL_ID);
    expect(state.liquidity).toBe(0n);
    expect(state.tick).toBe(5);
    expect(state.lpFee).toBe(500);
  });

  it('throws a clear error when slot0 cannot be read', async () => {
    readContractMock.mockRejectedValue(new Error('execution reverted'));
    await expect(fetchV4PoolState(1, POOL_ID)).rejects.toThrow(
      `Pool ${POOL_ID} not found on V4 PoolManager`
    );
  });
});

describe('v4PoolExists', () => {
  const key: V4PoolKey = {
    currency0: TOKEN_B,
    currency1: TOKEN_A,
    fee: 3000,
    tickSpacing: 60,
    hooks: V4_NO_HOOKS_ADDRESS,
  };

  it('returns exists: true with the poolId and decoded state', async () => {
    mockPools({ [hashPoolKey(key)]: { slot0: [Q96, 42, 0, 3000], liquidity: 777n } });

    const res = await v4PoolExists(1, key);
    expect(res.exists).toBe(true);
    expect(res.poolId).toBe(hashPoolKey(key));
    expect(res.state).toEqual({
      sqrtPriceX96: Q96,
      tick: 42,
      protocolFee: 0,
      lpFee: 3000,
      liquidity: 777n,
    });
  });

  it('returns exists: false when the pool read fails', async () => {
    readContractMock.mockRejectedValue(new Error('missing'));
    expect(await v4PoolExists(1, key)).toEqual({ exists: false });
  });

  it('returns exists: false for chains without a PoolManager, without touching RPC', async () => {
    const res = await v4PoolExists(137, key);
    expect(res.exists).toBe(false);
    expect(res.poolId).toBeUndefined();
    expect(readContractMock).not.toHaveBeenCalled();
  });
});

describe('discoverV4Pools', () => {
  const noHookKey = (fee: number, tickSpacing: number): V4PoolKey => ({
    currency0: TOKEN_B,
    currency1: TOKEN_A,
    fee,
    tickSpacing,
    hooks: V4_NO_HOOKS_ADDRESS,
  });
  const hookKey = (fee: number, tickSpacing: number): V4PoolKey => ({
    currency0: TOKEN_B,
    currency1: TOKEN_A,
    fee,
    tickSpacing,
    hooks: HOOK,
  });

  it('finds no-hook and hook pools, sorts currencies, and maps state + metadata', async () => {
    const idNoHook = hashPoolKey(noHookKey(3000, 60));
    const idHook = hashPoolKey(hookKey(500, 10));
    mockPools({
      [idNoHook]: { slot0: [Q96, 100, 0, 3000], liquidity: 555n },
      [idHook]: { slot0: [4n * Q96, 200, 0, 500], liquidity: 999n },
    });

    // Pass token addresses unsorted and the hook in uppercase to exercise
    // sorting and hook lowercasing.
    const pools = await discoverV4Pools(1, TOKEN_A, TOKEN_B, [HOOK.toUpperCase().replace('0X', '0x')]);

    // fee 500 (hook) comes before fee 3000 (no-hook) per V4_SUPPORTED_FEE_TIERS
    expect(pools.map((p) => p.poolId)).toEqual([idHook, idNoHook]);
    expect(pools).toHaveLength(2);

    const hookPool = pools[0];
    expect(hookPool).toMatchObject({
      chainId: 1,
      address: idHook,
      poolId: idHook,
      feeTier: 500,
      tickSpacing: 10,
      currentTick: 200,
      currentSqrtPriceX96: (4n * Q96).toString(),
      currentLiquidity: '999',
      hookAddress: HOOK,
      isV4: true,
      poolKey: { currency0: TOKEN_B, currency1: TOKEN_A, fee: 500, tickSpacing: 10, hooks: HOOK },
    });
    expect(hookPool.token0).toMatchObject({ address: TOKEN_B, decimals: 18 });
    expect(hookPool.token1).toMatchObject({ address: TOKEN_A, decimals: 18 });

    const noHookPool = pools[1];
    expect(noHookPool).toMatchObject({
      feeTier: 3000,
      tickSpacing: 60,
      currentTick: 100,
      currentSqrtPriceX96: Q96.toString(),
      currentLiquidity: '555',
      isV4: true,
      poolId: idNoHook,
    });
    expect(noHookPool.hookAddress).toBeUndefined();

    // 4 fee tiers × 2 hook options
    expect(createPublicClient).toHaveBeenCalledTimes(8);
    expect(readContractMock).toHaveBeenCalledTimes(16);
    expect(fetchTokenMetadata).toHaveBeenCalledTimes(4);
    expect(fetchTokenMetadata).toHaveBeenCalledWith(1, TOKEN_B);
    expect(fetchTokenMetadata).toHaveBeenCalledWith(1, TOKEN_A);
  });

  it('deduplicates hook addresses case-insensitively and ignores the no-hooks duplicate', async () => {
    readContractMock.mockRejectedValue(new Error('no pools'));

    const pools = await discoverV4Pools(1, TOKEN_A, TOKEN_B, [
      V4_NO_HOOKS_ADDRESS,
      HOOK,
      `0x${HOOK.slice(2).toUpperCase()}`,
    ]);

    expect(pools).toEqual([]);
    // 4 fee tiers × 2 unique hook options (none + HOOK)
    expect(createPublicClient).toHaveBeenCalledTimes(8);
    expect(fetchTokenMetadata).not.toHaveBeenCalled();
  });

  it('tries each supported fee tier with no hooks when no hook list is given', async () => {
    readContractMock.mockRejectedValue(new Error('no pools'));

    const pools = await discoverV4Pools(1, TOKEN_A, TOKEN_B);
    expect(pools).toEqual([]);
    expect(createPublicClient).toHaveBeenCalledTimes(V4_SUPPORTED_FEE_TIERS.length);
    expect(fetchTokenMetadata).not.toHaveBeenCalled();
  });

  it('skips pools whose token metadata lookup fails', async () => {
    const id = hashPoolKey(noHookKey(3000, 60));
    mockPools({ [id]: { slot0: [Q96, 10, 0, 3000], liquidity: 1n } });
    vi.mocked(fetchTokenMetadata).mockRejectedValue(new Error('metadata unavailable'));

    const pools = await discoverV4Pools(1, TOKEN_A, TOKEN_B);
    expect(pools).toEqual([]);
    expect(fetchTokenMetadata).toHaveBeenCalled();
  });
});

describe('discoverV4PoolsByToken', () => {
  const MAINNET_QUOTES = [
    '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
    '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
    '0xdac17f958d2ee523a2206206994597c13d831ec7',
  ];
  const TOKEN = '0x1111111111111111111111111111111111111111';

  it('skips the token itself when it is one of the common quote tokens', async () => {
    readContractMock.mockRejectedValue(new Error('no pools'));

    const pools = await discoverV4PoolsByToken(1, MAINNET_QUOTES[0]);
    expect(pools).toEqual([]);
    // 2 remaining quotes × 4 fee tiers (the WETH quote is skipped)
    expect(createPublicClient).toHaveBeenCalledTimes(8);
  });

  it('combines discovered pools across all common quotes without duplicates', async () => {
    const usdc = MAINNET_QUOTES[1];
    // TOKEN (0x1111...) < every quote, so it sorts as currency0.
    const targetKey: V4PoolKey = {
      currency0: TOKEN,
      currency1: usdc,
      fee: 500,
      tickSpacing: 10,
      hooks: V4_NO_HOOKS_ADDRESS,
    };
    const targetId = hashPoolKey(targetKey);
    mockPools({ [targetId]: { slot0: [Q96, 777, 0, 500], liquidity: 1234n } });

    const pools = await discoverV4PoolsByToken(1, TOKEN);

    expect(pools).toHaveLength(1);
    expect(pools[0]).toMatchObject({
      chainId: 1,
      address: targetId,
      poolId: targetId,
      feeTier: 500,
      tickSpacing: 10,
      currentTick: 777,
      currentLiquidity: '1234',
      isV4: true,
      poolKey: targetKey,
    });
    expect(pools[0].hookAddress).toBeUndefined();
    // 3 quotes × 4 fee tiers
    expect(createPublicClient).toHaveBeenCalledTimes(12);
    expect(fetchTokenMetadata).toHaveBeenCalledTimes(2);
  });

  it('returns an empty list for chains without a common-quote list', async () => {
    const pools = await discoverV4PoolsByToken(10, TOKEN);
    expect(pools).toEqual([]);
    expect(createPublicClient).not.toHaveBeenCalled();
    expect(readContractMock).not.toHaveBeenCalled();
  });
});

describe('getV4Pool', () => {
  const baseKey: V4PoolKey = {
    currency0: TOKEN_B,
    currency1: TOKEN_A,
    fee: 3000,
    tickSpacing: 60,
    hooks: V4_NO_HOOKS_ADDRESS,
  };

  it('returns a hydrated V4 pool for an existing key', async () => {
    const id = hashPoolKey(baseKey);
    mockPools({ [id]: { slot0: [Q96, 55, 0, 3000], liquidity: 42n } });

    const pool = await getV4Pool(1, baseKey);
    expect(pool).not.toBeNull();
    expect(pool).toMatchObject({
      chainId: 1,
      address: id,
      poolId: id,
      feeTier: 3000,
      tickSpacing: 60,
      currentTick: 55,
      currentSqrtPriceX96: Q96.toString(),
      currentLiquidity: '42',
      isV4: true,
      poolKey: baseKey,
    });
    expect(pool!.hookAddress).toBeUndefined();
    expect(pool!.token0).toMatchObject({ chainId: 1, address: TOKEN_B });
    expect(pool!.token1).toMatchObject({ chainId: 1, address: TOKEN_A });
  });

  it('surfaces the hook address when the pool key uses a hook', async () => {
    const hookKey: V4PoolKey = { ...baseKey, fee: 500, tickSpacing: 10, hooks: HOOK };
    const id = hashPoolKey(hookKey);
    mockPools({ [id]: { slot0: [Q96, 9, 0, 500], liquidity: 1n } });

    const pool = await getV4Pool(1, hookKey);
    expect(pool).not.toBeNull();
    expect(pool!.hookAddress).toBe(HOOK);
    expect(pool!.poolId).toBe(id);
  });

  it('returns null when the pool does not exist and does not fetch metadata', async () => {
    readContractMock.mockRejectedValue(new Error('revert'));

    const pool = await getV4Pool(1, baseKey);
    expect(pool).toBeNull();
    expect(fetchTokenMetadata).not.toHaveBeenCalled();
  });

  it('propagates token metadata failures', async () => {
    const id = hashPoolKey(baseKey);
    mockPools({ [id]: { slot0: [Q96, 55, 0, 3000], liquidity: 42n } });
    vi.mocked(fetchTokenMetadata).mockRejectedValue(new Error('metadata down'));

    await expect(getV4Pool(1, baseKey)).rejects.toThrow('metadata down');
  });
});
