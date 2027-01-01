import { describe, it, expect } from 'vitest';

import {
  compareToHODL,
  findCrossoverPrices,
  getVerdict,
  simulateLPvsHODL,
  type ComparisonResult,
  type HODLPosition,
  type LPStrategy,
} from '../lib/lp-vs-hodl';
import {
  getTokenAmountsFromLiquidity,
  tickToSqrtPrice,
} from '../lib/lp-math';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

// Position range: ±600 ticks ≈ ±6% around tick 0 (price 1).
const LOWER_TICK = -600;
const UPPER_TICK = 600;
const LIQUIDITY = 10n ** 42n;
// Decimals chosen so both raw bigint amounts land at a comparable human scale.
const DECIMALS0 = 6;
const DECIMALS1 = 63;

const initialAmounts = getTokenAmountsFromLiquidity(
  tickToSqrtPrice(0),
  tickToSqrtPrice(LOWER_TICK),
  tickToSqrtPrice(UPPER_TICK),
  LIQUIDITY,
  false,
);
const token0Amount = Number(initialAmounts.amount0) / 10 ** DECIMALS0;
const token1Amount = Number(initialAmounts.amount1) / 10 ** DECIMALS1;

const strategy: LPStrategy = {
  token0Amount,
  token1Amount,
  liquidity: LIQUIDITY,
  entryPrice: 1,
  lowerTick: LOWER_TICK,
  upperTick: UPPER_TICK,
  decimals0: DECIMALS0,
  decimals1: DECIMALS1,
};

const hodl: HODLPosition = {
  token0Amount,
  token1Amount,
  decimals0: DECIMALS0,
  decimals1: DECIMALS1,
};

const entryValue = token0Amount * strategy.entryPrice + token1Amount;

const baseResult: ComparisonResult = {
  entryValue: 100,
  lpValue: 100,
  hodlValue: 100,
  lpReturn: 0,
  hodlReturn: 0,
  excessReturn: 0,
  feesEarned: 0,
  ilLoss: 0,
  netResult: 0,
  breakEvenFees: 0,
  inRange: true,
  token0Percent: 50,
  token1Percent: 50,
};

function result(overrides: Partial<ComparisonResult>): ComparisonResult {
  return { ...baseResult, ...overrides };
}

// ---------------------------------------------------------------------------
// compareToHODL
// ---------------------------------------------------------------------------

describe('compareToHODL', () => {
  it('reports no IL and no excess return when price sits at entry', () => {
    const out = compareToHODL(strategy, hodl, 1, 0, 0);

    expect(out.entryValue).toBeCloseTo(entryValue, 8);
    expect(out.hodlValue).toBeCloseTo(entryValue, 8);
    expect(out.lpValue).toBeCloseTo(entryValue, 8);
    expect(out.lpReturn).toBeCloseTo(0, 10);
    expect(out.hodlReturn).toBeCloseTo(0, 10);
    expect(out.excessReturn).toBeCloseTo(0, 10);
    expect(out.ilLoss).toBeCloseTo(0, 10);
    expect(out.netResult).toBeCloseTo(0, 10);
    expect(out.breakEvenFees).toBeCloseTo(0, 10);
    expect(out.inRange).toBe(true);
    // In-range position holds both tokens and compositions sum to 100%.
    expect(out.token0Percent).toBeGreaterThan(0);
    expect(out.token1Percent).toBeGreaterThan(0);
    expect(out.token0Percent + out.token1Percent).toBeCloseTo(100, 8);
  });

  it('credits unclaimed fees and deducts gas from netResult', () => {
    const out = compareToHODL(strategy, hodl, 1, 100, 10);

    expect(out.feesEarned).toBe(100);
    expect(out.lpValue).toBeCloseTo(entryValue + 100, 8);
    expect(out.lpReturn).toBeCloseTo(100 / entryValue, 10);
    expect(out.excessReturn).toBeCloseTo(100 / entryValue, 10);
    expect(out.ilLoss).toBeCloseTo(0, 10);
    expect(out.breakEvenFees).toBeCloseTo(0, 10);
    expect(out.netResult).toBeCloseTo(100 - 10, 10);
  });

  it('derives returns, IL and break-even fees on a below-range price drop', () => {
    const fees = 100;
    const gas = 10;
    const out = compareToHODL(strategy, hodl, 0.5, fees, gas);

    expect(out.entryValue).toBeCloseTo(token0Amount * 1 + token1Amount, 8);
    expect(out.hodlValue).toBeCloseTo(token0Amount * 0.5 + token1Amount, 8);
    expect(out.lpReturn).toBeCloseTo((out.lpValue - out.entryValue) / out.entryValue, 10);
    expect(out.hodlReturn).toBeCloseTo((out.hodlValue - out.entryValue) / out.entryValue, 10);
    expect(out.excessReturn).toBeCloseTo(out.lpReturn - out.hodlReturn, 10);
    // IL excludes fees: compare HODL to the LP value before fees are added.
    const lpValueRaw = out.lpValue - fees;
    expect(out.ilLoss).toBeCloseTo(Math.max(0, out.hodlValue - lpValueRaw), 8);
    expect(out.ilLoss).toBeGreaterThan(0);
    expect(out.breakEvenFees).toBe(out.ilLoss);
    expect(out.netResult).toBeCloseTo(fees - out.ilLoss - gas, 8);
    expect(out.lpReturn).toBeLessThan(out.hodlReturn);
    expect(out.excessReturn).toBeLessThan(0);
    expect(out.inRange).toBe(false);
    // Below range the position is 100% token0.
    expect(out.token0Percent).toBe(100);
    expect(out.token1Percent).toBe(0);
  });

  it('flags an above-range position as 100% token1 with positive IL', () => {
    const out = compareToHODL(strategy, hodl, 1.1, 100, 0);

    expect(out.inRange).toBe(false);
    expect(out.token0Percent).toBe(0);
    expect(out.token1Percent).toBe(100);
    expect(out.ilLoss).toBeGreaterThan(0);
    expect(out.breakEvenFees).toBe(out.ilLoss);
    expect(out.netResult).toBeCloseTo(100 - out.ilLoss, 8);
  });

  it('floors IL at zero when the LP is worth more than the HODL basket', () => {
    const tinyHodl: HODLPosition = {
      token0Amount: 0.001,
      token1Amount: 0.001,
      decimals0: DECIMALS0,
      decimals1: DECIMALS1,
    };
    const out = compareToHODL(strategy, tinyHodl, 1, 5, 2);

    expect(out.entryValue).toBeCloseTo(0.002, 12);
    expect(out.hodlValue).toBeCloseTo(0.002, 12);
    expect(out.lpValue).toBeGreaterThan(out.hodlValue);
    expect(out.ilLoss).toBe(0);
    expect(out.breakEvenFees).toBe(0);
    expect(out.netResult).toBeCloseTo(5 - 2, 10);
  });

  it('returns zero returns and zero composition when entry value and liquidity are zero', () => {
    const emptyStrategy: LPStrategy = {
      ...strategy,
      liquidity: 0n,
      entryPrice: 2,
      token0Amount: 10,
      token1Amount: 5,
    };
    const priceMove = compareToHODL(
      emptyStrategy,
      { token0Amount: 10, token1Amount: 5, decimals0: 0, decimals1: 0 },
      3,
      2,
      1,
    );

    expect(priceMove.entryValue).toBeCloseTo(25, 12);
    expect(priceMove.hodlValue).toBeCloseTo(35, 12);
    expect(priceMove.lpValue).toBeCloseTo(2, 12);
    expect(priceMove.ilLoss).toBeCloseTo(35, 12);
    expect(priceMove.breakEvenFees).toBeCloseTo(35, 12);
    expect(priceMove.lpReturn).toBeCloseTo((2 - 25) / 25, 12);
    expect(priceMove.hodlReturn).toBeCloseTo((35 - 25) / 25, 12);
    expect(priceMove.excessReturn).toBeCloseTo(-0.92 - 0.4, 12);
    expect(priceMove.netResult).toBeCloseTo(2 - 35 - 1, 12);
    expect(priceMove.token0Percent).toBe(0);
    expect(priceMove.token1Percent).toBe(0);

    const zeroHodl = compareToHODL(
      emptyStrategy,
      { token0Amount: 0, token1Amount: 0, decimals0: 0, decimals1: 0 },
      3,
      4,
      0,
    );
    expect(zeroHodl.entryValue).toBe(0);
    expect(zeroHodl.hodlValue).toBe(0);
    expect(zeroHodl.lpReturn).toBe(0);
    expect(zeroHodl.hodlReturn).toBe(0);
    expect(zeroHodl.excessReturn).toBe(0);
    expect(zeroHodl.ilLoss).toBe(0);
    expect(zeroHodl.netResult).toBe(4);
  });
});

// ---------------------------------------------------------------------------
// findCrossoverPrices
// ---------------------------------------------------------------------------

describe('findCrossoverPrices', () => {
  it('places the up crossover above entry and the down crossover below entry', () => {
    for (const [rate, days] of [
      [0.001, 30], // total fees 3% of position value
      [0.01, 30], // total fees 30%
    ] as const) {
      const out = findCrossoverPrices(1, LOWER_TICK, UPPER_TICK, rate, days);

      expect(Number.isFinite(out.upCrossover)).toBe(true);
      expect(Number.isFinite(out.downCrossover)).toBe(true);
      expect(out.upCrossover).toBeGreaterThan(1);
      expect(out.upCrossover).toBeLessThanOrEqual(10); // upper search bound
      expect(out.downCrossover).toBeLessThan(1);
      expect(out.downCrossover).toBeGreaterThanOrEqual(0.001); // lower search bound
    }
  });

  it('accumulates fees linearly across daily rate and horizon', () => {
    const monthAtOnePercent = findCrossoverPrices(1, LOWER_TICK, UPPER_TICK, 0.01, 30);
    const oneDayAtThirtyPercent = findCrossoverPrices(1, LOWER_TICK, UPPER_TICK, 0.3, 1);
    const tenDaysAtThreePercent = findCrossoverPrices(1, LOWER_TICK, UPPER_TICK, 0.03, 10);

    // All three carry the same 30% total fee load.
    expect(oneDayAtThirtyPercent).toEqual(monthAtOnePercent);
    expect(tenDaysAtThreePercent).toEqual(monthAtOnePercent);
  });

  it('scales crossover prices proportionally with entryPrice', () => {
    const unit = findCrossoverPrices(1, LOWER_TICK, UPPER_TICK, 0.001, 30);
    const hundred = findCrossoverPrices(100, LOWER_TICK, UPPER_TICK, 0.001, 30);

    expect(hundred.upCrossover).toBeCloseTo(unit.upCrossover * 100, 6);
    expect(hundred.downCrossover).toBeCloseTo(unit.downCrossover * 100, 6);
  });

  it('defaults the horizon to 30 days', () => {
    expect(findCrossoverPrices(1, LOWER_TICK, UPPER_TICK, 0.001)).toEqual(
      findCrossoverPrices(1, LOWER_TICK, UPPER_TICK, 0.001, 30),
    );
  });
});

// ---------------------------------------------------------------------------
// getVerdict
// ---------------------------------------------------------------------------

describe('getVerdict', () => {
  it('declares a tie when netResult is within 0.001 of zero', () => {
    for (const netResult of [0, 0.0005, -0.0005]) {
      expect(getVerdict(result({ netResult }))).toEqual({
        verdict: 'TIE',
        reason: 'LP and HODL performed equally',
      });
    }
  });

  it('treats exactly ±0.001 netResult as a non-tie', () => {
    expect(getVerdict(result({ netResult: 0.001, excessReturn: 0.001 })).verdict).toBe('LP WIN');
    expect(getVerdict(result({ netResult: -0.001, excessReturn: -0.001 })).verdict).toBe('HODL WIN');
  });

  it('formats an in-range LP win', () => {
    const out = getVerdict(result({ netResult: 5, excessReturn: 0.025, inRange: true }));
    expect(out).toEqual({
      verdict: 'LP WIN',
      reason: 'LP outperformed by 2.50%',
    });
  });

  it('appends the out-of-range note to an LP win', () => {
    const out = getVerdict(result({ netResult: 5, excessReturn: 0.025, inRange: false }));
    expect(out).toEqual({
      verdict: 'LP WIN',
      reason: 'LP outperformed by 2.50% (out of range - fees protecting against IL)',
    });
  });

  it('explains a HODL win when IL exceeds fees', () => {
    const out = getVerdict(
      result({
        netResult: -1,
        excessReturn: -0.05,
        ilLoss: 10,
        feesEarned: 5,
      }),
    );
    expect(out).toEqual({
      verdict: 'HODL WIN',
      reason: 'HODL outperformed by 5.00% (IL (10.0000) > fees (5.0000))',
    });
  });

  it('omits the IL note when fees cover IL (equal is not greater)', () => {
    const out = getVerdict(
      result({
        netResult: -1,
        excessReturn: -0.1234,
        ilLoss: 5,
        feesEarned: 5,
      }),
    );
    expect(out).toEqual({
      verdict: 'HODL WIN',
      reason: 'HODL outperformed by 12.34%',
    });
  });
});

// ---------------------------------------------------------------------------
// simulateLPvsHODL
// ---------------------------------------------------------------------------

describe('simulateLPvsHODL', () => {
  const dailyVolume = 1_000_000;
  const poolLiquidity = 10_000_000;
  const feeTier = 3000;

  // estimateFees: volume * 0.003 * (positionValue / pool) * 0.5 (50% in range)
  // = 1_000_000 * 0.003 * (entryValue / 10_000_000) * 0.5
  // = entryValue * 0.00015
  const dailyFee = entryValue * 0.00015;

  // Ticks: 1.0 -> 0 (in), 1.02 -> 198 (in), 1.07 -> 677 (above upper 600),
  // 1.0 -> 0 (in again).
  const pricePath = [1, 1.02, 1.07, 1.07, 1];

  it('accrues fees only on in-range days and tracks LP vs HODL per day', () => {
    const snapshots = simulateLPvsHODL(strategy, hodl, pricePath, dailyVolume, poolLiquidity, feeTier);

    expect(snapshots).toHaveLength(pricePath.length);
    expect(snapshots.map((s) => s.day)).toEqual([0, 1, 2, 3, 4]);
    expect(snapshots.map((s) => s.price)).toEqual(pricePath);

    const expectedFees = [dailyFee, 2 * dailyFee, 2 * dailyFee, 2 * dailyFee, 3 * dailyFee];
    snapshots.forEach((snap, i) => {
      expect(snap.cumulativeFees).toBeCloseTo(expectedFees[i], 6);
      // Excess return is cumulative LP gain minus cumulative HODL gain; both
      // start from the same value so it equals lpValue - hodlValue.
      expect(snap.excessReturn).toBeCloseTo(snap.lpValue - snap.hodlValue, 6);
      const lpRaw = snap.lpValue - snap.cumulativeFees;
      expect(snap.cumulativeIL).toBeCloseTo(Math.max(0, snap.hodlValue - lpRaw), 6);
      expect(snap.hodlValue).toBeCloseTo(token0Amount * snap.price + token1Amount, 6);
    });

    // Day 0 is at entry price: LP value is entry value plus the day's fees.
    expect(snapshots[0].lpValue).toBeCloseTo(entryValue + dailyFee, 6);
    expect(snapshots[0].hodlValue).toBeCloseTo(entryValue, 6);
    expect(snapshots[0].cumulativeIL).toBeCloseTo(0, 8);
    expect(snapshots[0].excessReturn).toBeCloseTo(dailyFee, 6);
  });

  it('never accrues fees when every price is outside the range', () => {
    const outOfRangePath = [1.2, 1.2];
    const snapshots = simulateLPvsHODL(
      strategy,
      hodl,
      outOfRangePath,
      dailyVolume,
      poolLiquidity,
      feeTier,
    );

    expect(snapshots).toHaveLength(2);
    for (const snap of snapshots) {
      expect(snap.cumulativeFees).toBe(0);
      const lpRaw = snap.lpValue - snap.cumulativeFees;
      expect(snap.cumulativeIL).toBeCloseTo(Math.max(0, snap.hodlValue - lpRaw), 6);
      expect(snap.excessReturn).toBeCloseTo(snap.lpValue - snap.hodlValue, 6);
    }
  });
});
