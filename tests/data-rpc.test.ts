import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  createPublicClient: vi.fn(),
  http: vi.fn(),
  readContract: vi.fn(),
}));

vi.mock('viem', async (importOriginal) => {
  const actual = await importOriginal<typeof import('viem')>();
  return {
    ...actual,
    createPublicClient: hoisted.createPublicClient,
    http: hoisted.http,
  };
});

import {
  ERC20_ABI,
  FACTORY_ABI,
  POOL_ABI,
  POSITION_MANAGER_ABI,
  PUBLIC_RPC_URLS,
  UNISWAP_V3_ADDRESSES,
} from '../lib/constants';

const Q96 = 1n << 96n;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const OWNER = '0x00000000000000000000000000000000000000AA';
const USDC_ADDRESS = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const WETH_ADDRESS = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';
const POOL_ADDRESS = '0x88E6A0C2DDD26FEEB64F039A2C4122FCB7F78A72';
const FACTORY = UNISWAP_V3_ADDRESSES[1].factory;
const POSITION_MANAGER = UNISWAP_V3_ADDRESSES[1].positionManager;

interface RpcCall {
  address?: string;
  abi?: unknown;
  functionName: string;
  args?: unknown[];
}

interface TransportInfo {
  __url: string;
  __options: { timeout: number; retryCount: number };
}

async function loadRpc() {
  vi.resetModules();
  return import('../lib/data/rpc');
}

function urlOf(client: unknown): string {
  return (client as { transport: TransportInfo }).transport.__url;
}

function mockPoolReads(options: {
  fee?: number;
  slot0?: [bigint, number] | 'fail';
  liquidity?: bigint | 'fail';
  token0?: string;
  token1?: string;
  failToken0Read?: boolean;
  failMetadataSymbol?: boolean;
} = {}) {
  const {
    fee = 500,
    slot0 = [Q96, 777],
    liquidity = 12345n,
    token0 = USDC_ADDRESS,
    token1 = WETH_ADDRESS,
    failToken0Read = false,
    failMetadataSymbol = false,
  } = options;

  hoisted.readContract.mockImplementation(async (call: RpcCall) => {
    const address = String(call.address).toLowerCase();
    if (address === POOL_ADDRESS.toLowerCase()) {
      if (call.functionName === 'token0') {
        if (failToken0Read) throw new Error('token0 read failed');
        return token0;
      }
      if (call.functionName === 'token1') return token1;
      if (call.functionName === 'fee') return fee;
      if (call.functionName === 'slot0') {
        if (slot0 === 'fail') throw new Error('slot0 reverted');
        return slot0;
      }
      if (call.functionName === 'liquidity') {
        if (liquidity === 'fail') throw new Error('liquidity reverted');
        return liquidity;
      }
    }
    if (address === token0.toLowerCase()) {
      if (call.functionName === 'symbol') {
        if (failMetadataSymbol) throw new Error('symbol reverted');
        return 'USDC';
      }
      if (call.functionName === 'name') return 'USD Coin';
      if (call.functionName === 'decimals') return 6;
    }
    if (address === token1.toLowerCase()) {
      if (call.functionName === 'symbol') return 'WETH';
      if (call.functionName === 'name') return 'Wrapped Ether';
      if (call.functionName === 'decimals') return 18;
    }
    throw new Error(`unexpected call ${address}:${call.functionName}`);
  });
}

function mockPositionReads(options: {
  poolAddress?: string;
  positionTuple?: unknown[];
  failPositions?: boolean;
  failMetadataSymbol?: boolean;
  balance?: bigint;
  ids?: bigint[];
} = {}) {
  const poolAddress = options.poolAddress ?? POOL_ADDRESS.toLowerCase();
  const balance = options.balance ?? 1n;
  const ids = options.ids ?? [42n];
  const positionTuple = options.positionTuple ?? [
    0n,
    '0x0000000000000000000000000000000000000001',
    USDC_ADDRESS,
    WETH_ADDRESS,
    3000,
    -100,
    200,
    555n,
    0n,
    0n,
    7n,
    8n,
  ];

  hoisted.readContract.mockImplementation(async (call: RpcCall) => {
    const address = String(call.address).toLowerCase();
    if (address === POSITION_MANAGER.toLowerCase()) {
      if (call.functionName === 'positions') {
        if (options.failPositions) throw new Error('positions reverted');
        return positionTuple;
      }
      if (call.functionName === 'balanceOf') return balance;
      if (call.functionName === 'tokenOfOwnerByIndex') {
        const index = Number((call.args as bigint[])[1]);
        return ids[index] ?? 42n;
      }
    }
    if (address === FACTORY.toLowerCase() && call.functionName === 'getPool') {
      return poolAddress;
    }
    if (address === USDC_ADDRESS.toLowerCase()) {
      if (call.functionName === 'symbol') {
        if (options.failMetadataSymbol) throw new Error('metadata reverted');
        return 'USDC';
      }
      if (call.functionName === 'name') return 'USD Coin';
      if (call.functionName === 'decimals') return 6;
    }
    if (address === WETH_ADDRESS.toLowerCase()) {
      if (call.functionName === 'symbol') return 'WETH';
      if (call.functionName === 'name') return 'Wrapped Ether';
      if (call.functionName === 'decimals') return 18;
    }
    throw new Error(`unexpected call ${address}:${call.functionName}`);
  });
}

beforeEach(() => {
  hoisted.createPublicClient.mockReset();
  hoisted.http.mockReset();
  hoisted.readContract.mockReset();
  hoisted.http.mockImplementation((url: string, options?: unknown) => ({
    __url: url,
    __options: options,
  }));
  hoisted.createPublicClient.mockImplementation(({ transport }: { transport: TransportInfo }) => ({
    transport,
    readContract: (args: RpcCall) => hoisted.readContract(args, transport.__url),
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('getPublicClients', () => {
  it('throws for unsupported chain IDs without creating any client', async () => {
    const rpc = await loadRpc();

    expect(() => rpc.getPublicClients(999)).toThrow('Unsupported chain ID: 999');
    expect(hoisted.createPublicClient).not.toHaveBeenCalled();
    expect(hoisted.http).not.toHaveBeenCalled();
  });

  it.each([1, 42161, 8453, 10, 137])(
    'creates one client per configured endpoint for chain %i',
    async (chainId) => {
      const rpc = await loadRpc();
      const clients = rpc.getPublicClients(chainId);
      const urls = PUBLIC_RPC_URLS[chainId];

      expect(clients).toHaveLength(urls.length);
      expect(hoisted.createPublicClient).toHaveBeenCalledTimes(urls.length);
      expect(hoisted.http.mock.calls.map(([url]) => url)).toEqual(urls);
      for (const [, options] of hoisted.http.mock.calls) {
        expect(options).toEqual({ timeout: 10000, retryCount: 2 });
      }
    },
  );

  it('caches the client array across calls', async () => {
    const rpc = await loadRpc();

    const first = rpc.getPublicClients(1);
    const second = rpc.getPublicClients(1);

    expect(second).toBe(first);
    expect(hoisted.createPublicClient).toHaveBeenCalledTimes(PUBLIC_RPC_URLS[1].length);
  });
});

describe('getPublicClient', () => {
  it('picks a client by Math.random index', async () => {
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);
    const rpc = await loadRpc();
    const clients = rpc.getPublicClients(42161);

    expect(rpc.getPublicClient(42161)).toBe(clients[0]);

    randomSpy.mockReturnValue(0.999999);
    expect(rpc.getPublicClient(42161)).toBe(clients[clients.length - 1]);
    expect(hoisted.createPublicClient).toHaveBeenCalledTimes(clients.length);
  });
});

describe('executeWithFailover', () => {
  it('returns the first successful result and stops trying endpoints', async () => {
    const rpc = await loadRpc();
    const tried: string[] = [];

    const result = await rpc.executeWithFailover(42161, async (client) => {
      tried.push(urlOf(client));
      return 'ok';
    });

    expect(result).toBe('ok');
    expect(tried).toEqual([PUBLIC_RPC_URLS[42161][0]]);
  });

  it('fails over to the next endpoint in order', async () => {
    const rpc = await loadRpc();
    const tried: string[] = [];

    const result = await rpc.executeWithFailover(42161, async (client) => {
      const url = urlOf(client);
      tried.push(url);
      if (url === PUBLIC_RPC_URLS[42161][0]) throw new Error('node down');
      return url;
    });

    expect(result).toBe(PUBLIC_RPC_URLS[42161][1]);
    expect(tried).toEqual(PUBLIC_RPC_URLS[42161].slice(0, 2));
  });

  it('throws an aggregate error listing every endpoint failure', async () => {
    const rpc = await loadRpc();

    await expect(
      rpc.executeWithFailover(42161, async (client) => {
        throw new Error(`down:${urlOf(client)}`);
      }),
    ).rejects.toThrow(
      `All RPC endpoints failed: ${PUBLIC_RPC_URLS[42161]
        .map((url) => `down:${url}`)
        .join(', ')}`,
    );
  });
});

describe('fetchTokenMetadata', () => {
  it('reads symbol, name and decimals and normalises the address', async () => {
    hoisted.readContract.mockImplementation(async ({ functionName }: RpcCall) => {
      if (functionName === 'symbol') return 'USDC';
      if (functionName === 'name') return 'USD Coin';
      if (functionName === 'decimals') return 6;
      throw new Error(`unexpected ${functionName}`);
    });
    const rpc = await loadRpc();

    await expect(rpc.fetchTokenMetadata(1, USDC_ADDRESS)).resolves.toEqual({
      chainId: 1,
      address: USDC_ADDRESS.toLowerCase(),
      symbol: 'USDC',
      name: 'USD Coin',
      decimals: 6,
      verified: true,
    });

    const calls = hoisted.readContract.mock.calls.map(([call]) => call as RpcCall);
    expect(calls.map((call) => call.functionName).sort()).toEqual(['decimals', 'name', 'symbol']);
    for (const call of calls) {
      expect(call.address).toBe(USDC_ADDRESS);
      expect(call.abi).toEqual(ERC20_ABI);
    }
  });

  it('wraps failures after exhausting every endpoint for each field', async () => {
    hoisted.readContract.mockRejectedValue(new Error('rpc broke'));
    const rpc = await loadRpc();

    await expect(rpc.fetchTokenMetadata(1, USDC_ADDRESS)).rejects.toThrow(
      /Failed to fetch token metadata: .*All RPC endpoints failed: rpc broke/,
    );
    expect(hoisted.readContract).toHaveBeenCalledTimes(PUBLIC_RPC_URLS[1].length * 3);
  });
});

describe('fetchPoolState', () => {
  it('computes prices from sqrtPriceX96 and returns liquidity', async () => {
    hoisted.readContract.mockImplementation(async ({ functionName }: RpcCall) => {
      if (functionName === 'slot0') return [2n * Q96, 1234];
      if (functionName === 'liquidity') return 987654n;
      throw new Error(`unexpected ${functionName}`);
    });
    const rpc = await loadRpc();

    const state = await rpc.fetchPoolState(1, POOL_ADDRESS);

    expect(state).toEqual({
      tick: 1234,
      sqrtPriceX96: 2n * Q96,
      liquidity: 987654n,
      token0Price: 0.25,
      token1Price: 4,
    });
    for (const [call] of hoisted.readContract.mock.calls) {
      const rpcCall = call as RpcCall;
      expect(rpcCall.address).toBe(POOL_ADDRESS);
      expect(rpcCall.abi).toEqual(POOL_ABI);
      expect(['slot0', 'liquidity']).toContain(rpcCall.functionName);
    }
  });

  it('wraps failures', async () => {
    hoisted.readContract.mockRejectedValue(new Error('execution reverted'));
    const rpc = await loadRpc();

    await expect(rpc.fetchPoolState(1, POOL_ADDRESS)).rejects.toThrow(
      /Failed to fetch pool state: .*All RPC endpoints failed: execution reverted/,
    );
  });
});

describe('getPoolFromFactory', () => {
  it('throws when the chain has no configured factory', async () => {
    const rpc = await loadRpc();

    await expect(rpc.getPoolFromFactory(999, USDC_ADDRESS, WETH_ADDRESS, 3000)).rejects.toThrow(
      'No factory for chain 999',
    );
    expect(hoisted.createPublicClient).not.toHaveBeenCalled();
  });

  it('queries the factory and returns a non-zero pool address', async () => {
    const foundPool = '0x8ad599c3a0ff1de082011efdd2bce8a3c8763363';
    hoisted.readContract.mockResolvedValue(foundPool);
    const rpc = await loadRpc();

    await expect(rpc.getPoolFromFactory(1, USDC_ADDRESS, WETH_ADDRESS, 500)).resolves.toBe(
      foundPool,
    );

    expect(hoisted.readContract).toHaveBeenCalledTimes(1);
    const [call] = hoisted.readContract.mock.calls[0] as [RpcCall];
    expect(call.address).toBe(FACTORY);
    expect(call.abi).toEqual(FACTORY_ABI);
    expect(call.functionName).toBe('getPool');
    expect(call.args).toEqual([USDC_ADDRESS, WETH_ADDRESS, 500]);
  });

  it('returns null for the zero address without logging', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    hoisted.readContract.mockResolvedValue(ZERO_ADDRESS);
    const rpc = await loadRpc();

    await expect(rpc.getPoolFromFactory(1, USDC_ADDRESS, WETH_ADDRESS, 3000)).resolves.toBeNull();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('returns null and logs when every RPC endpoint fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    hoisted.readContract.mockRejectedValue(new Error('factory down'));
    const rpc = await loadRpc();

    await expect(rpc.getPoolFromFactory(1, USDC_ADDRESS, WETH_ADDRESS, 3000)).resolves.toBeNull();

    expect(errorSpy).toHaveBeenCalledWith('Failed to get pool from factory:', expect.any(Error));
    expect(hoisted.readContract).toHaveBeenCalledTimes(PUBLIC_RPC_URLS[1].length);
  });
});

describe('fetchPoolData', () => {
  it('assembles full pool data from on-chain reads and token metadata', async () => {
    mockPoolReads({ fee: 500 });
    const rpc = await loadRpc();

    const pool = await rpc.fetchPoolData(1, POOL_ADDRESS);

    expect(pool).toEqual({
      chainId: 1,
      address: POOL_ADDRESS.toLowerCase(),
      token0: {
        chainId: 1,
        address: USDC_ADDRESS.toLowerCase(),
        symbol: 'USDC',
        name: 'USD Coin',
        decimals: 6,
        verified: true,
      },
      token1: {
        chainId: 1,
        address: WETH_ADDRESS.toLowerCase(),
        symbol: 'WETH',
        name: 'Wrapped Ether',
        decimals: 18,
        verified: true,
      },
      feeTier: 500,
      tickSpacing: 10,
      currentTick: 777,
      currentSqrtPriceX96: Q96.toString(),
      currentLiquidity: '12345',
    });
  });

  it.each([
    [100, 1],
    [3000, 60],
    [10000, 200],
  ])('maps fee tier %i to tick spacing %i', async (fee, tickSpacing) => {
    mockPoolReads({ fee });
    const rpc = await loadRpc();

    const pool = await rpc.fetchPoolData(1, POOL_ADDRESS);

    expect(pool?.feeTier).toBe(fee);
    expect(pool?.tickSpacing).toBe(tickSpacing);
  });

  it('still returns the pool when live state reads fail', async () => {
    mockPoolReads({ fee: 3000, slot0: 'fail', liquidity: 'fail' });
    const rpc = await loadRpc();

    const pool = await rpc.fetchPoolData(1, POOL_ADDRESS);

    expect(pool).not.toBeNull();
    expect(pool?.feeTier).toBe(3000);
    expect(pool?.tickSpacing).toBe(60);
    expect(pool?.currentTick).toBeUndefined();
    expect(pool?.currentSqrtPriceX96).toBeUndefined();
    expect(pool?.currentLiquidity).toBeUndefined();
  });

  it('returns null and logs when a pool token read fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockPoolReads({ failToken0Read: true });
    const rpc = await loadRpc();

    const pool = await rpc.fetchPoolData(1, POOL_ADDRESS);

    expect(pool).toBeNull();
    expect(errorSpy).toHaveBeenCalledWith('Failed to fetch pool data:', expect.any(Error));
  });

  it('returns null and logs when token metadata cannot be read', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockPoolReads({ failMetadataSymbol: true });
    const rpc = await loadRpc();

    const pool = await rpc.fetchPoolData(1, POOL_ADDRESS);

    expect(pool).toBeNull();
    expect(errorSpy).toHaveBeenCalledWith('Failed to fetch pool data:', expect.any(Error));
  });
});

describe('fetchPosition', () => {
  it('throws when the chain has no position manager', async () => {
    const rpc = await loadRpc();

    await expect(rpc.fetchPosition(999, '1')).rejects.toThrow('No position manager for chain 999');
    expect(hoisted.createPublicClient).not.toHaveBeenCalled();
  });

  it('reads position data, resolves the pool and fetches token metadata', async () => {
    mockPositionReads();
    const rpc = await loadRpc();

    const position = await rpc.fetchPosition(1, '42');

    expect(position).toEqual({
      id: '42',
      chainId: 1,
      pool: {
        chainId: 1,
        address: POOL_ADDRESS.toLowerCase(),
        token0: {
          chainId: 1,
          address: USDC_ADDRESS.toLowerCase(),
          symbol: 'USDC',
          name: 'USD Coin',
          decimals: 6,
          verified: true,
        },
        token1: {
          chainId: 1,
          address: WETH_ADDRESS.toLowerCase(),
          symbol: 'WETH',
          name: 'Wrapped Ether',
          decimals: 18,
          verified: true,
        },
        feeTier: 3000,
        tickSpacing: 60,
      },
      tickLower: -100,
      tickUpper: 200,
      liquidity: 555n,
      tokensOwed0: 7n,
      tokensOwed1: 8n,
    });

    const calls = hoisted.readContract.mock.calls.map(([call]) => call as RpcCall);
    const positionsCall = calls.find((call) => call.functionName === 'positions');
    expect(positionsCall?.address).toBe(POSITION_MANAGER);
    expect(positionsCall?.args).toEqual([42n]);
    expect(positionsCall?.abi).toEqual(POSITION_MANAGER_ABI);
    const factoryCall = calls.find((call) => call.functionName === 'getPool');
    expect(factoryCall?.address).toBe(FACTORY);
    expect(factoryCall?.args).toEqual([USDC_ADDRESS, WETH_ADDRESS, 3000]);
  });

  it('leaves the pool address empty when the factory returns the zero address', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockPositionReads({ poolAddress: ZERO_ADDRESS });
    const rpc = await loadRpc();

    const position = await rpc.fetchPosition(1, '42');

    expect(position.pool?.address).toBe('');
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('wraps failures and stops before querying the factory', async () => {
    mockPositionReads({ failPositions: true });
    const rpc = await loadRpc();

    await expect(rpc.fetchPosition(1, '42')).rejects.toThrow(
      /Failed to fetch position: .*All RPC endpoints failed: positions reverted/,
    );
    const calls = hoisted.readContract.mock.calls.map(([call]) => call as RpcCall);
    expect(calls).toHaveLength(PUBLIC_RPC_URLS[1].length);
    expect(calls.every((call) => call.address === POSITION_MANAGER)).toBe(true);
  });
});

describe('fetchUserPositionIds', () => {
  it('throws when the chain has no position manager', async () => {
    const rpc = await loadRpc();

    await expect(rpc.fetchUserPositionIds(999, OWNER)).rejects.toThrow(
      'No position manager for chain 999',
    );
  });

  it('enumerates token ids up to the owner balance', async () => {
    mockPositionReads({ balance: 2n, ids: [10n, 11n] });
    const rpc = await loadRpc();

    await expect(rpc.fetchUserPositionIds(1, OWNER)).resolves.toEqual(['10', '11']);

    const calls = hoisted.readContract.mock.calls.map(([call]) => call as RpcCall);
    const balanceCall = calls.find((call) => call.functionName === 'balanceOf');
    expect(balanceCall?.address).toBe(POSITION_MANAGER);
    expect(balanceCall?.args).toEqual([OWNER]);
    expect(balanceCall?.abi).toEqual(POSITION_MANAGER_ABI);
    const indexCalls = calls
      .filter((call) => call.functionName === 'tokenOfOwnerByIndex')
      .map((call) => call.args);
    expect(indexCalls).toEqual([
      [OWNER, 0n],
      [OWNER, 1n],
    ]);
  });

  it('returns an empty list when the owner has no positions', async () => {
    mockPositionReads({ balance: 0n });
    const rpc = await loadRpc();

    await expect(rpc.fetchUserPositionIds(1, OWNER)).resolves.toEqual([]);
    const functionNames = hoisted.readContract.mock.calls.map(
      ([call]) => (call as RpcCall).functionName,
    );
    expect(functionNames).toEqual(['balanceOf']);
  });

  it('wraps failures', async () => {
    hoisted.readContract.mockRejectedValue(new Error('balance failed'));
    const rpc = await loadRpc();

    await expect(rpc.fetchUserPositionIds(1, OWNER)).rejects.toThrow(
      /Failed to fetch user positions: .*All RPC endpoints failed: balance failed/,
    );
    expect(hoisted.readContract).toHaveBeenCalledTimes(PUBLIC_RPC_URLS[1].length);
  });
});

describe('fetchUserPositions', () => {
  it('combines position id enumeration with position loading', async () => {
    mockPositionReads({ balance: 1n, ids: [42n] });
    const rpc = await loadRpc();

    const positions = await rpc.fetchUserPositions(1, OWNER);

    expect(positions).toHaveLength(1);
    expect(positions[0]).toMatchObject({
      id: '42',
      chainId: 1,
      tickLower: -100,
      tickUpper: 200,
      liquidity: 555n,
      tokensOwed0: 7n,
      tokensOwed1: 8n,
    });
    expect(positions[0].pool?.address).toBe(POOL_ADDRESS.toLowerCase());
    expect(positions[0].pool?.token0.symbol).toBe('USDC');
  });

  it('returns an empty list when the owner has no positions', async () => {
    mockPositionReads({ balance: 0n });
    const rpc = await loadRpc();

    await expect(rpc.fetchUserPositions(1, OWNER)).resolves.toEqual([]);
    const functionNames = hoisted.readContract.mock.calls.map(
      ([call]) => (call as RpcCall).functionName,
    );
    expect(functionNames).toEqual(['balanceOf']);
  });

  it('propagates position id enumeration failures', async () => {
    hoisted.readContract.mockRejectedValue(new Error('balance failed'));
    const rpc = await loadRpc();

    await expect(rpc.fetchUserPositions(1, OWNER)).rejects.toThrow(
      /Failed to fetch user positions/,
    );
  });
});

describe('isValidERC20', () => {
  it('returns true when decimals can be read', async () => {
    hoisted.readContract.mockResolvedValue(18);
    const rpc = await loadRpc();

    await expect(rpc.isValidERC20(1, USDC_ADDRESS)).resolves.toBe(true);

    expect(hoisted.readContract).toHaveBeenCalledTimes(1);
    const [call] = hoisted.readContract.mock.calls[0] as [RpcCall];
    expect(call.address).toBe(USDC_ADDRESS);
    expect(call.abi).toEqual(ERC20_ABI);
    expect(call.functionName).toBe('decimals');
  });

  it('returns false when every endpoint fails', async () => {
    hoisted.readContract.mockRejectedValue(new Error('no code'));
    const rpc = await loadRpc();

    await expect(rpc.isValidERC20(1, USDC_ADDRESS)).resolves.toBe(false);
    expect(hoisted.readContract).toHaveBeenCalledTimes(PUBLIC_RPC_URLS[1].length);
  });
});

describe('fetchTokenBalance', () => {
  it('returns the raw balance', async () => {
    hoisted.readContract.mockResolvedValue(123456789n);
    const rpc = await loadRpc();

    await expect(rpc.fetchTokenBalance(1, USDC_ADDRESS, OWNER)).resolves.toBe(123456789n);

    expect(hoisted.readContract).toHaveBeenCalledTimes(1);
    const [call] = hoisted.readContract.mock.calls[0] as [RpcCall];
    expect(call.address).toBe(USDC_ADDRESS);
    expect(call.abi).toEqual(ERC20_ABI);
    expect(call.functionName).toBe('balanceOf');
    expect(call.args).toEqual([OWNER]);
  });

  it('wraps failures', async () => {
    hoisted.readContract.mockRejectedValue(new Error('balance failed'));
    const rpc = await loadRpc();

    await expect(rpc.fetchTokenBalance(1, USDC_ADDRESS, OWNER)).rejects.toThrow(
      /Failed to fetch token balance: .*All RPC endpoints failed: balance failed/,
    );
  });
});

describe('fetchTokenBalances', () => {
  const TOKEN_A = '0x' + 'AB'.repeat(20);
  const TOKEN_B = '0x' + 'CD'.repeat(20);

  it('lowercases keys and isolates per-token failures', async () => {
    hoisted.readContract.mockImplementation(async (call: RpcCall) => {
      if (call.functionName !== 'balanceOf') {
        throw new Error(`unexpected ${call.functionName}`);
      }
      const address = String(call.address).toLowerCase();
      if (address === TOKEN_A.toLowerCase()) return 5n;
      if (address === TOKEN_B.toLowerCase()) throw new Error('token B down');
      throw new Error('unknown token');
    });
    const rpc = await loadRpc();

    const balances = await rpc.fetchTokenBalances(1, [TOKEN_A, TOKEN_B], OWNER);

    expect(balances).toEqual({
      [TOKEN_A.toLowerCase()]: 5n,
      [TOKEN_B.toLowerCase()]: 0n,
    });

    const calls = hoisted.readContract.mock.calls.map(([call]) => call as RpcCall);
    const callsFor = (token: string) =>
      calls.filter((call) => String(call.address).toLowerCase() === token.toLowerCase());
    expect(callsFor(TOKEN_A)).toHaveLength(1);
    expect(callsFor(TOKEN_B)).toHaveLength(PUBLIC_RPC_URLS[1].length);
  });

  it('returns an empty record for an empty token list', async () => {
    const rpc = await loadRpc();

    await expect(rpc.fetchTokenBalances(1, [], OWNER)).resolves.toEqual({});
    expect(hoisted.readContract).not.toHaveBeenCalled();
  });
});
