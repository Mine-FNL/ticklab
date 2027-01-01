import { describe, it, expect, vi, beforeEach } from 'vitest';

import {
  calculateIL,
  estimateILForRange,
  calculateILForRange,
  calculatePositionILAtPrice,
} from '../lib/il';

// lib/lp-math.ts currently has a known defect in getTokenAmountsFromLiquidity
// (missing 2^96 scale factors). The range-IL formulas in lib/il.ts are tested
// against controlled amounts by mocking those two lp-math boundaries, while
// calculateIL / estimateILForRange run against the real module.
const { tickToSqrtPriceMock, getTokenAmountsFromLiquidityMock } = vi.hoisted(() => ({
  tickToSqrtPriceMock: vi.fn(),
  getTokenAmountsFromLiquidityMock: vi.fn(),
}));

vi.mock('../lib/lp-math', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/lp-math')>();
  return {
    ...actual,
    tickToSqrtPrice: (...args: unknown[]) => tickToSqrtPriceMock(...args),
    getTokenAmountsFromLiquidity: (...args: unknown[]) =>
      getTokenAmountsFromLiquidityMock(...args),
  };
});

beforeEach(() => {
  tickToSqrtPriceMock.mockReset();
  getTokenAmountsFromLiquidityMock.mockReset();
  // Distinct, deterministic sqrt prices per tick: 1_000_000 + tick.
  tickToSqrtPriceMock.mockImplementation((tick: number) => BigInt(1_000_000 + tick));
});

describe('calculateIL (full-range, V2-equivalent)', () => {
  it('shows no divergence when the price has not moved', () => {
    const out = calculateIL(100, 100, 0, 0);
    expect(out.ilAbsolute).toBeCloseTo(0, 10);
    expect(out.ilPercent).toBeCloseTo(0, 10);
    expect(out.divergenceLoss).toBeCloseTo(0, 10);
    expect(out.lpValue).toBeCloseTo(out.hodlValue, 10);
    expect(out.excessReturn).toBeCloseTo(0, 10);
  });

  it('reports a loss against HODL when the price moves', () => {
    const out = calculateIL(100, 121, 0, 0);
    expect(out.hodlValue).toBeGreaterThan(out.lpValue);
    expect(out.ilAbsolute).toBeGreaterThan(0);
    expect(out.ilPercent).toBeGreaterThan(0);
  });

  it('is symmetric for reciprocal price moves', () => {
    const up = calculateIL(100, 121, 0, 0);
    const down = calculateIL(100, 100 / 1.21, 0, 0);
    expect(down.ilPercent).toBeCloseTo(up.ilPercent, 10);
  });

  it('grows with the size of the price move', () => {
    const small = calculateIL(100, 105, 0, 0);
    const large = calculateIL(100, 150, 0, 0);
    expect(large.ilPercent).toBeGreaterThan(small.ilPercent);
  });

  it('lets fees raise and gas lower the excess return', () => {
    const base = calculateIL(100, 121, 0, 0);
    const withFees = calculateIL(100, 121, 10, 0);
    const withGas = calculateIL(100, 121, 0, 5);
    expect(withFees.excessReturn).toBeGreaterThan(base.excessReturn);
    expect(withGas.excessReturn).toBeLessThan(base.excessReturn);
  });
});

// ---- extended: calculateIL exact formulas and guards -----------------------

describe('calculateIL — exact formulas and validation', () => {
  it('matches the documented V2 formula for r = 1.21', () => {
    const out = calculateIL(100, 121, 0, 0);
    const r = 1.21;
    expect(out.hodlValue).toBeCloseTo((r + 1) / 2, 12);
    expect(out.lpValue).toBeCloseTo(Math.sqrt(r), 12);
    expect(out.ilAbsolute).toBeCloseTo((r + 1) / 2 - Math.sqrt(r), 12);
    expect(out.ilPercent).toBeCloseTo(out.ilAbsolute / out.hodlValue, 12);
    expect(out.divergenceLoss).toBe(out.ilPercent);
  });

  it('computes excessReturn = feeReward - max(0, ilAbsolute) - gasCosts', () => {
    const withFees = calculateIL(100, 121, 10, 3);
    expect(withFees.excessReturn).toBeCloseTo(10 - withFees.ilAbsolute - 3, 12);

    // Fees smaller than IL: excess return is negative.
    const smallFees = calculateIL(100, 150, 0.001, 0);
    expect(smallFees.excessReturn).toBeCloseTo(0.001 - smallFees.ilAbsolute, 12);
    expect(smallFees.excessReturn).toBeLessThan(0);
  });

  it('is independent of the absolute price level (depends only on the ratio)', () => {
    const low = calculateIL(100, 121, 0, 0);
    const high = calculateIL(2000, 2420, 0, 0);
    expect(high.ilPercent).toBeCloseTo(low.ilPercent, 12);
    expect(high.hodlValue).toBeCloseTo(low.hodlValue, 12);
    expect(high.lpValue).toBeCloseTo(low.lpValue, 12);
  });

  it('rejects non-positive prices with a clear error', () => {
    expect(() => calculateIL(0, 100, 0, 0)).toThrow('Prices must be positive');
    expect(() => calculateIL(-1, 100, 0, 0)).toThrow('Prices must be positive');
    expect(() => calculateIL(100, 0, 0, 0)).toThrow('Prices must be positive');
    expect(() => calculateIL(100, -5, 0, 0)).toThrow('Prices must be positive');
    expect(() => calculateIL(NaN, 100, 0, 0)).not.toThrow();
  });

  it('defaults gasCosts to zero', () => {
    const omitted = calculateIL(100, 121, 5);
    const explicit = calculateIL(100, 121, 5, 0);
    expect(omitted).toEqual(explicit);
    expect(omitted.excessReturn).toBeCloseTo(5 - omitted.ilAbsolute, 12);
  });
});

// ---- extended: estimateILForRange branches ---------------------------------

describe('estimateILForRange — branches and caps', () => {
  it('uses the within-range quadratic formula and boundary equality', () => {
    // rangeHalf = 0.1, move = 0.05 => (0.05^2) / (2 * 0.1) = 0.0125
    expect(estimateILForRange(10, 5)).toBeCloseTo(0.0125, 12);
    // |move| === rangeHalf stays on the within-range branch: 0.1 / 2 = 0.05
    expect(estimateILForRange(10, 10)).toBeCloseTo(0.05, 12);
    // negative moves behave like positive moves (squared in-range).
    expect(estimateILForRange(10, -5)).toBeCloseTo(estimateILForRange(10, 5), 12);
  });

  it('switches to the linear overshoot branch beyond the range', () => {
    // rangeHalf = 0.1, move = 0.2 => overshoot 0.1 => 0.1 * 0.5 = 0.05
    expect(estimateILForRange(10, 20)).toBeCloseTo(0.05, 12);
    // negative overshoot is symmetric.
    expect(estimateILForRange(10, -20)).toBeCloseTo(estimateILForRange(10, 20), 12);
    // larger overshoot increases linearly until the cap.
    expect(estimateILForRange(10, 30)).toBeGreaterThan(estimateILForRange(10, 20));
  });

  it('caps overshoot IL at 0.99 and within-range IL at 0.5', () => {
    // rangeHalf = 0.1, move = 5 => overshoot 4.9 => 2.45 -> capped to 0.99
    expect(estimateILForRange(10, 500)).toBe(0.99);
    // rangeHalf = 4 (400% range), move = 4 => within-range 16 / 8 = 2 -> capped 0.5
    expect(estimateILForRange(400, 400)).toBe(0.5);
  });
});

// ---- extended: calculateILForRange with mocked lp-math boundaries ----------

describe('calculateILForRange', () => {
  const runRange = (overrides: {
    priceInitial?: number;
    priceExit?: number;
    feeReward?: number;
    gasCosts?: number;
  } = {}) => {
    const {
      priceInitial = 1,
      priceExit = 2,
      feeReward = 5,
      gasCosts = 1,
    } = overrides;
    return calculateILForRange(
      priceInitial,
      priceExit,
      -1000,
      1000,
      5n,
      feeReward,
      0,
      0,
      gasCosts,
    );
  };

  it('rejects non-positive prices before touching lp-math', () => {
    expect(() => calculateILForRange(0, 2, -1000, 1000, 1n, 0)).toThrow(
      'Prices must be positive',
    );
    expect(() => calculateILForRange(1, 0, -1000, 1000, 1n, 0)).toThrow(
      'Prices must be positive',
    );
    expect(() => calculateILForRange(-1, 2, -1000, 1000, 1n, 0)).toThrow(
      'Prices must be positive',
    );
    expect(tickToSqrtPriceMock).not.toHaveBeenCalled();
    expect(getTokenAmountsFromLiquidityMock).not.toHaveBeenCalled();
  });

  it('values HODL and LP from the entry and current token amounts', () => {
    // Entry: 10 token0 + 5 token1. Exit price 2 => HODL = 10*2 + 5 = 25.
    // Current: 4 token0 + 10 token1 at price 2 => LP = 4*2 + 10 = 18.
    getTokenAmountsFromLiquidityMock
      .mockReturnValueOnce({ amount0: 10n, amount1: 5n })
      .mockReturnValueOnce({ amount0: 4n, amount1: 10n });

    const out = runRange({ feeReward: 5, gasCosts: 1 });

    expect(out.hodlValue).toBeCloseTo(25, 12);
    expect(out.lpValue).toBeCloseTo(18, 12);
    expect(out.ilAbsolute).toBeCloseTo(7, 12);
    expect(out.ilPercent).toBeCloseTo(7 / 25, 12);
    expect(out.divergenceLoss).toBeCloseTo(7 / 25, 12);
    expect(out.excessReturn).toBeCloseTo(5 - 7 - 1, 12);
  });

  it('rounds entry/exit prices to ticks and forwards the position liquidity', () => {
    getTokenAmountsFromLiquidityMock
      .mockReturnValueOnce({ amount0: 10n, amount1: 5n })
      .mockReturnValueOnce({ amount0: 4n, amount1: 10n });

    runRange();

    // log(1)/log(1.0001) = 0; log(2)/log(1.0001) ≈ 6931.8 -> 6932.
    expect(tickToSqrtPriceMock.mock.calls.map((c) => c[0])).toEqual([-1000, 1000, 0, 6932]);
    expect(getTokenAmountsFromLiquidityMock).toHaveBeenCalledTimes(2);
    expect(getTokenAmountsFromLiquidityMock.mock.calls[0]).toEqual([
      1_000_000n,
      999_000n,
      1_001_000n,
      5n,
      false,
    ]);
    expect(getTokenAmountsFromLiquidityMock.mock.calls[1]).toEqual([
      1_006_932n,
      999_000n,
      1_001_000n,
      5n,
      false,
    ]);
  });

  it('does not subtract a negative ilAbsolute from fees (uses max(0, il))', () => {
    // Current amounts are worth more than HODL at exit: LP = 10*2 + 10 = 30 > 25.
    getTokenAmountsFromLiquidityMock
      .mockReturnValueOnce({ amount0: 10n, amount1: 5n })
      .mockReturnValueOnce({ amount0: 10n, amount1: 10n });

    const out = runRange({ feeReward: 4, gasCosts: 1 });

    expect(out.hodlValue).toBeCloseTo(25, 12);
    expect(out.lpValue).toBeCloseTo(30, 12);
    expect(out.ilAbsolute).toBeCloseTo(-5, 12);
    expect(out.ilPercent).toBeCloseTo(-0.2, 12);
    expect(out.excessReturn).toBeCloseTo(4 - 1, 12);
  });

  it('returns zero ilPercent when the HODL value is zero', () => {
    getTokenAmountsFromLiquidityMock
      .mockReturnValueOnce({ amount0: 0n, amount1: 0n })
      .mockReturnValueOnce({ amount0: 0n, amount1: 5n });

    const out = runRange({ feeReward: 2, gasCosts: 0.5 });

    expect(out.hodlValue).toBe(0);
    expect(out.lpValue).toBe(5);
    expect(out.ilAbsolute).toBe(-5);
    expect(out.ilPercent).toBe(0);
    expect(out.divergenceLoss).toBe(0);
    // feeReward - max(0, -5) - gasCosts
    expect(out.excessReturn).toBeCloseTo(1.5, 12);
  });
});

// ---- extended: calculatePositionILAtPrice ----------------------------------

describe('calculatePositionILAtPrice', () => {
  it('computes HODL/LP values, IL and returns for an in-range price move', () => {
    getTokenAmountsFromLiquidityMock.mockReturnValueOnce({ amount0: 2n, amount1: 5n });

    const out = calculatePositionILAtPrice(
      1, // entryPrice
      2, // currentPrice
      -1000,
      1000,
      4n, // initialToken0
      10n, // initialToken1
      7n, // liquidity
      0, // decimals0
      0, // decimals1
      3, // unclaimedFees
    );

    // Current tick for price 2 ≈ 6932, sqrt price = 1_006_932.
    expect(tickToSqrtPriceMock.mock.calls.map((c) => c[0])).toEqual([-1000, 1000, 6932]);
    expect(getTokenAmountsFromLiquidityMock).toHaveBeenCalledWith(
      1_006_932n,
      999_000n,
      1_001_000n,
      7n,
      false,
    );

    // HODL at price 2: 4*2 + 10 = 18.
    // LP at price 2: (2*2 + 5) + unclaimedFees 3 = 12.
    expect(out.hodlValue).toBeCloseTo(18, 12);
    expect(out.lpValue).toBeCloseTo(12, 12);
    expect(out.ilAbsolute).toBeCloseTo(6, 12);
    expect(out.ilPercent).toBeCloseTo(6 / 18, 12);
    expect(out.divergenceLoss).toBeCloseTo(6 / 18, 12);

    // Entry value at price 1: 4*1 + 10 = 14.
    // lpReturn = (12 - 14)/14; hodlReturn = (18 - 14)/14.
    expect(out.excessReturn).toBeCloseTo((12 - 14) / 14 - (18 - 14) / 14, 12);
  });

  it('defaults unclaimedFees to zero', () => {
    getTokenAmountsFromLiquidityMock.mockReturnValueOnce({ amount0: 2n, amount1: 5n });

    const out = calculatePositionILAtPrice(1, 2, -1000, 1000, 4n, 10n, 7n, 0, 0);

    // LP at price 2 without fees: 2*2 + 5 = 9.
    expect(out.lpValue).toBeCloseTo(9, 12);
    expect(out.ilAbsolute).toBeCloseTo(18 - 9, 12);
    expect(out.ilPercent).toBeCloseTo(9 / 18, 12);
    expect(out.excessReturn).toBeCloseTo((9 - 14) / 14 - (18 - 14) / 14, 12);
  });

  it('adds unclaimed fees linearly to lpValue and reduces IL accordingly', () => {
    getTokenAmountsFromLiquidityMock.mockReturnValue({ amount0: 2n, amount1: 5n });

    const withoutFees = calculatePositionILAtPrice(1, 2, -1000, 1000, 4n, 10n, 7n, 0, 0, 0);
    const withFees = calculatePositionILAtPrice(1, 2, -1000, 1000, 4n, 10n, 7n, 0, 0, 4);

    expect(withFees.lpValue - withoutFees.lpValue).toBeCloseTo(4, 12);
    expect(withoutFees.ilAbsolute - withFees.ilAbsolute).toBeCloseTo(4, 12);
    expect(withFees.excessReturn - withoutFees.excessReturn).toBeCloseTo(4 / 14, 12);
  });

  it('returns zero percent IL and zero returns when there are no entry tokens', () => {
    getTokenAmountsFromLiquidityMock.mockReturnValueOnce({ amount0: 0n, amount1: 0n });

    const out = calculatePositionILAtPrice(1, 2, -1000, 1000, 0n, 0n, 0n, 0, 0, 2);

    expect(out.hodlValue).toBe(0);
    expect(out.lpValue).toBe(2);
    expect(out.ilAbsolute).toBe(-2);
    expect(out.ilPercent).toBe(0);
    expect(out.divergenceLoss).toBe(0);
    expect(out.excessReturn).toBe(0);
  });
});
