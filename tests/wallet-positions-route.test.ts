/**
 * Regression tests for GET /api/wallet/positions.
 *
 * The route used to call getAmountsForLiquidity(liquidity, sqrtPriceX96,
 * sqrtLowerX96, sqrtUpperX96) while the helper's signature is
 * (sqrtPriceX96, sqrtPriceAX96, sqrtPriceBX96, liquidity). Every argument is a
 * bigint, so TypeScript accepted it and the endpoint returned nonsense token
 * amounts. These tests recompute the expected amounts from the documented
 * formulas instead of calling the helper, so they fail on the old order.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/data/rpc', () => ({
  fetchUserPositions: vi.fn(),
  fetchPoolState: vi.fn(),
}));

import { GET } from '../app/api/wallet/positions/route';
import { fetchPoolState, fetchUserPositions } from '@/lib/data/rpc';
import { tickToSqrtPriceX96 } from '@/lib/univ3/math';

const Q96 = 2n ** 96n;
const ADDRESS = '0x1111111111111111111111111111111111111111';

const fetchUserPositionsMock = fetchUserPositions as unknown as ReturnType<typeof vi.fn>;
const fetchPoolStateMock = fetchPoolState as unknown as ReturnType<typeof vi.fn>;

const TOKEN0_DECIMALS = 18;
const TOKEN1_DECIMALS = 6;

function makePosition(overrides: Record<string, unknown> = {}) {
  return {
    id: 'pos-1',
    tickLower: 46000,
    tickUpper: 48000,
    liquidity: 10n ** 18n,
    tokensOwed0: 2n * 10n ** 18n,
    tokensOwed1: 5n * 10n ** 6n,
    pool: {
      address: '0xpool1',
      token0: { decimals: TOKEN0_DECIMALS },
      token1: { decimals: TOKEN1_DECIMALS },
    },
    ...overrides,
  };
}

function buildRequest(query: Record<string, string>) {
  return { nextUrl: { searchParams: new URLSearchParams(query) } } as never;
}

/** Amounts for an in-range position, from the Uniswap V3 formulas. */
function expectedInRangeAmounts(liquidity: bigint, tick: number, lower: number, upper: number) {
  const sqrtP = tickToSqrtPriceX96(tick);
  const sqrtA = tickToSqrtPriceX96(lower);
  const sqrtB = tickToSqrtPriceX96(upper);
  const amount0 = (liquidity * Q96 * (sqrtB - sqrtP)) / (sqrtB * sqrtP);
  const amount1 = (liquidity * (sqrtP - sqrtA)) / Q96;
  return {
    token0: Number(amount0) / 10 ** TOKEN0_DECIMALS,
    token1: Number(amount1) / 10 ** TOKEN1_DECIMALS,
  };
}

beforeEach(() => {
  fetchUserPositionsMock.mockReset();
  fetchPoolStateMock.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('GET /api/wallet/positions', () => {
  it('values an in-range position in both tokens', async () => {
    const position = makePosition();
    fetchUserPositionsMock.mockResolvedValue([position]);
    fetchPoolStateMock.mockResolvedValue({ tick: 47000 });

    const res = await GET(buildRequest({ address: ADDRESS, chainId: '1' }));
    expect(res.status).toBe(200);
    const json = await res.json();

    const expected = expectedInRangeAmounts(position.liquidity, 47000, 46000, 48000);
    expect(json.positions[0].currentAmounts.token0).toBeCloseTo(expected.token0, 6);
    expect(json.positions[0].currentAmounts.token1).toBeCloseTo(expected.token1, 6);
    expect(json.positions[0].currentAmounts.token0).toBeGreaterThan(0);
    expect(json.positions[0].currentAmounts.token1).toBeGreaterThan(0);
    expect(json.positions[0].inRange).toBe(true);
    expect(json.positions[0].currentTick).toBe(47000);
  });

  it('scales unclaimed fees by token decimals', async () => {
    fetchUserPositionsMock.mockResolvedValue([makePosition()]);
    fetchPoolStateMock.mockResolvedValue({ tick: 47000 });

    const json = await (await GET(buildRequest({ address: ADDRESS }))).json();

    expect(json.positions[0].unclaimedFees).toEqual({ token0: 2, token1: 5 });
  });

  it('holds only token0 below the range', async () => {
    fetchUserPositionsMock.mockResolvedValue([makePosition()]);
    fetchPoolStateMock.mockResolvedValue({ tick: 40000 });

    const json = await (await GET(buildRequest({ address: ADDRESS }))).json();

    expect(json.positions[0].currentAmounts.token1).toBe(0);
    expect(json.positions[0].currentAmounts.token0).toBeGreaterThan(0);
    expect(json.positions[0].inRange).toBe(false);
  });

  it('holds only token1 above the range', async () => {
    fetchUserPositionsMock.mockResolvedValue([makePosition()]);
    fetchPoolStateMock.mockResolvedValue({ tick: 50000 });

    const json = await (await GET(buildRequest({ address: ADDRESS }))).json();

    expect(json.positions[0].currentAmounts.token0).toBe(0);
    expect(json.positions[0].currentAmounts.token1).toBeGreaterThan(0);
    expect(json.positions[0].inRange).toBe(false);
  });

  it('counts in-range and out-of-range positions in the summary', async () => {
    fetchUserPositionsMock.mockResolvedValue([
      makePosition({ id: 'a', pool: { address: '0xa', token0: { decimals: 18 }, token1: { decimals: 6 } } }),
      makePosition({ id: 'b', pool: { address: '0xb', token0: { decimals: 18 }, token1: { decimals: 6 } } }),
      makePosition({ id: 'c', pool: { address: '0xc', token0: { decimals: 18 }, token1: { decimals: 6 } } }),
    ]);
    fetchPoolStateMock.mockImplementation(async (_chainId: number, poolAddress: string) => ({
      tick: poolAddress === '0xc' ? 50000 : 47000,
    }));

    const json = await (await GET(buildRequest({ address: ADDRESS }))).json();

    expect(json.summary).toEqual({
      totalPositions: 3,
      positionsInRange: 2,
      positionsOutOfRange: 1,
    });
  });

  it('returns a position without values when its pool state fails', async () => {
    fetchUserPositionsMock.mockResolvedValue([
      makePosition({ id: 'ok', pool: { address: '0xok', token0: { decimals: 18 }, token1: { decimals: 6 } } }),
      makePosition({ id: 'bad', pool: { address: '0xbad', token0: { decimals: 18 }, token1: { decimals: 6 } } }),
    ]);
    fetchPoolStateMock.mockImplementation(async (_chainId: number, poolAddress: string) => {
      if (poolAddress === '0xbad') throw new Error('upstream unavailable');
      return { tick: 47000 };
    });

    const json = await (await GET(buildRequest({ address: ADDRESS }))).json();

    expect(json.positions[0].currentAmounts).not.toBeNull();
    expect(json.positions[1].currentAmounts).toBeNull();
    expect(json.positions[1].unclaimedFees).toBeNull();
    expect(json.positions[1].inRange).toBeNull();
    expect(json.positions[1].currentTick).toBeNull();
    expect(json.summary).toEqual({
      totalPositions: 2,
      positionsInRange: 1,
      positionsOutOfRange: 1,
    });
  });

  it('defaults the chain to mainnet', async () => {
    fetchUserPositionsMock.mockResolvedValue([]);

    const res = await GET(buildRequest({ address: ADDRESS }));

    expect(res.status).toBe(200);
    expect(fetchUserPositionsMock).toHaveBeenCalledWith(1, ADDRESS);
  });

  it('rejects a malformed address with 400', async () => {
    const res = await GET(buildRequest({ address: 'not-an-address' }));

    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toBe('Invalid parameters');
    expect(Array.isArray(json.details)).toBe(true);
    expect(fetchUserPositionsMock).not.toHaveBeenCalled();
  });

  it('returns 500 when the position fetch fails', async () => {
    fetchUserPositionsMock.mockRejectedValue(new Error('rpc down'));

    const res = await GET(buildRequest({ address: ADDRESS }));

    expect(res.status).toBe(500);
    const json = await res.json();
    expect(json.error).toBe('Failed to fetch positions');
    expect(json.message).toBe('rpc down');
    expect(typeof json.suggestion).toBe('string');
  });
});
