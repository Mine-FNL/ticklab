import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Pool, PoolState, ImportedPosition, Token } from '../types';
import {
  ALERT_PRESETS,
  checkPriceNearBound,
  checkOutOfRange,
  checkILThreshold,
  checkFeeTarget,
  checkPriceTarget,
  checkVolatilitySpike,
  AlertManager,
  getAlertManager,
  resetAlertManager,
  checkAlerts,
  requestNotificationPermission,
  showNotification,
  showAlertNotification,
} from '../lib/alerts';
import type {
  Alert,
  AlertConfig,
  AlertHistory,
  SimpleAlert,
} from '../lib/alerts';

const Q96 = 2n ** 96n;

const token0: Token = {
  chainId: 1,
  address: '0xt0',
  symbol: 'USDC',
  name: 'USD Coin',
  decimals: 18,
};

const token1: Token = {
  chainId: 1,
  address: '0xt1',
  symbol: 'WETH',
  name: 'Wrapped Ether',
  decimals: 18,
};

const pool: Pool = {
  chainId: 1,
  address: '0xpool',
  token0,
  token1,
  feeTier: 3000,
  tickSpacing: 60,
};

function makePosition(overrides: Partial<ImportedPosition> = {}): ImportedPosition {
  return {
    id: 'pos-1',
    chainId: 1,
    tokenId: '1',
    pool,
    tickLower: -6000,
    tickUpper: 6000,
    liquidity: 1_000_000n,
    tokensOwed0: 0n,
    tokensOwed1: 0n,
    feeGrowthInside0LastX128: 0n,
    feeGrowthInside1LastX128: 0n,
    nonce: 0n,
    operator: '0xoperator',
    ...overrides,
  };
}

function stateAtTick(tick: number): PoolState {
  return {
    sqrtPriceX96: Q96,
    tick,
    liquidity: 1_000_000n,
    token0Price: 1,
    token1Price: 1,
  };
}

function stateAtSqrtPriceX96(sqrtPriceX96: bigint, tick = 0): PoolState {
  return {
    sqrtPriceX96,
    tick,
    liquidity: 1_000_000n,
    token0Price: 1,
    token1Price: 1,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  resetAlertManager();
});

describe('ALERT_PRESETS', () => {
  it('defines the documented thresholds, severities and cooldowns for all six types', () => {
    expect(ALERT_PRESETS.price_near_bound).toEqual({
      threshold: 0.05,
      severity: 'warning',
      cooldownMinutes: 60,
    });
    expect(ALERT_PRESETS.out_of_range).toEqual({
      threshold: 0,
      severity: 'critical',
      cooldownMinutes: 30,
    });
    expect(ALERT_PRESETS.il_threshold).toEqual({
      threshold: -0.05,
      severity: 'warning',
      cooldownMinutes: 120,
    });
    expect(ALERT_PRESETS.fee_target).toEqual({
      threshold: 100,
      severity: 'info',
      cooldownMinutes: 1440,
    });
    expect(ALERT_PRESETS.price_target).toEqual({
      threshold: 0,
      severity: 'info',
      cooldownMinutes: 60,
    });
    expect(ALERT_PRESETS.volatility_spike).toEqual({
      threshold: 0.1,
      severity: 'warning',
      cooldownMinutes: 30,
    });
  });
});

describe('checkPriceNearBound', () => {
  const position = makePosition({ tickLower: 0, tickUpper: 1000 });

  it('triggers when within threshold of the lower bound', () => {
    expect(checkPriceNearBound(position, stateAtTick(40), 0.05)).toBe(true);
    expect(checkPriceNearBound(position, stateAtTick(49), 0.05)).toBe(true);
  });

  it('does not trigger at exactly the threshold distance from the lower bound', () => {
    // (50 - 0) / 1000 === 0.05, comparison is strict <
    expect(checkPriceNearBound(position, stateAtTick(50), 0.05)).toBe(false);
  });

  it('triggers when within threshold of the upper bound', () => {
    expect(checkPriceNearBound(position, stateAtTick(980), 0.05)).toBe(true);
    expect(checkPriceNearBound(position, stateAtTick(951), 0.05)).toBe(true);
    expect(checkPriceNearBound(position, stateAtTick(950), 0.05)).toBe(false);
  });

  it('does not trigger when the price is mid-range', () => {
    expect(checkPriceNearBound(position, stateAtTick(500), 0.05)).toBe(false);
  });
});

describe('checkOutOfRange', () => {
  const position = makePosition({ tickLower: 0, tickUpper: 1000 });

  it('returns false on and inside the bounds', () => {
    expect(checkOutOfRange(position, stateAtTick(0))).toBe(false);
    expect(checkOutOfRange(position, stateAtTick(500))).toBe(false);
    expect(checkOutOfRange(position, stateAtTick(1000))).toBe(false);
  });

  it('returns true outside the bounds', () => {
    expect(checkOutOfRange(position, stateAtTick(-1))).toBe(true);
    expect(checkOutOfRange(position, stateAtTick(1001))).toBe(true);
  });
});

describe('checkFeeTarget', () => {
  const position = makePosition();

  it('requires accumulated fees >= target', () => {
    expect(checkFeeTarget(position, 99, 100)).toBe(false);
    expect(checkFeeTarget(position, 100, 100)).toBe(true);
    expect(checkFeeTarget(position, 150, 100)).toBe(true);
  });

  it('treats zero target as immediately reached', () => {
    expect(checkFeeTarget(position, 0, 0)).toBe(true);
  });
});

describe('checkPriceTarget', () => {
  it('triggers when the pool price equals the target', () => {
    // sqrtPriceX96 = Q96 -> price = 1
    expect(checkPriceTarget(stateAtSqrtPriceX96(Q96), 1)).toBe(true);
  });

  it('respects the default 1% tolerance', () => {
    expect(checkPriceTarget(stateAtSqrtPriceX96(Q96), 1.005)).toBe(true);
    expect(checkPriceTarget(stateAtSqrtPriceX96(Q96), 1.02)).toBe(false);
  });

  it('honours a custom tolerance including the inclusive boundary', () => {
    // |1 - 2| / 2 === 0.5
    expect(checkPriceTarget(stateAtSqrtPriceX96(Q96), 2, 0.5)).toBe(true);
    expect(checkPriceTarget(stateAtSqrtPriceX96(Q96), 2, 0.49)).toBe(false);
  });

  it('computes the price from sqrtPriceX96 (price 4)', () => {
    expect(checkPriceTarget(stateAtSqrtPriceX96(2n * Q96), 4)).toBe(true);
    expect(checkPriceTarget(stateAtSqrtPriceX96(2n * Q96), 2)).toBe(false);
  });
});

describe('checkVolatilitySpike', () => {
  it('never triggers when previousPrice is zero', () => {
    expect(checkVolatilitySpike(100, 0, 0.1)).toBe(false);
  });

  it('triggers when the absolute percentage move reaches the threshold', () => {
    expect(checkVolatilitySpike(110, 100, 0.1)).toBe(true); // +10%
    expect(checkVolatilitySpike(90, 100, 0.1)).toBe(true); // -10%
    expect(checkVolatilitySpike(109, 100, 0.1)).toBe(false);
    expect(checkVolatilitySpike(100, 100, 0.1)).toBe(false);
  });
});

describe('checkILThreshold', () => {
  const position = makePosition({ tickLower: -6000, tickUpper: 6000 });

  it('detects IL beyond threshold while price is in range', () => {
    // price 1, entry 1, ticks +/-6000: IL is roughly -14.9%
    const state = stateAtSqrtPriceX96(Q96);
    expect(checkILThreshold(position, state, 1, -0.05)).toBe(true);
    expect(checkILThreshold(position, state, 1, -0.2)).toBe(false);
  });

  it('detects IL when price is below the range', () => {
    // price 0.25 (sqrt = 0.5) -> below 1.0001^-6000 (~0.5488)
    const state = stateAtSqrtPriceX96(Q96 / 2n);
    expect(checkILThreshold(position, state, 1, -0.01)).toBe(true);
    expect(checkILThreshold(position, state, 1, -0.1)).toBe(false);
  });

  it('detects IL when price is above the range', () => {
    // price 4 (sqrt = 2) -> above 1.0001^6000 (~1.8221)
    const state = stateAtSqrtPriceX96(2n * Q96);
    expect(checkILThreshold(position, state, 1, -0.05)).toBe(true);
    expect(checkILThreshold(position, state, 1, -0.2)).toBe(false);
  });

  it('scales the price by token decimal difference', () => {
    // token1 has 6 decimals, token0 has 18: diff = -12
    // sqrtPriceX96 = 1e6 * Q96 -> priceSquared = 1e12 -> price = 1e12 * 10^-12 = 1
    const scaledPool: Pool = {
      ...pool,
      token0: { ...token0, decimals: 18 },
      token1: { ...token1, decimals: 6 },
    };
    const scaledPosition = makePosition({
      pool: scaledPool,
      tickLower: -6000,
      tickUpper: 6000,
    });
    const state = stateAtSqrtPriceX96(1_000_000n * Q96);
    expect(checkILThreshold(scaledPosition, state, 1, -0.05)).toBe(true);
    expect(checkILThreshold(scaledPosition, state, 1, -0.2)).toBe(false);
  });
});

describe('AlertManager', () => {
  let now = 1_000_000;

  beforeEach(() => {
    now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
  });

  const config = (overrides: Partial<AlertConfig> & { id: string; type: AlertConfig['type'] }): AlertConfig => ({
    threshold: 0,
    enabled: true,
    severity: 'info',
    cooldownMinutes: 30,
    ...overrides,
  });

  it('manages configurations: add, update, list, filter by type, remove', () => {
    const mgr = new AlertManager();
    mgr.setConfig(config({ id: 'a', type: 'out_of_range' }));
    mgr.setConfig(config({ id: 'b', type: 'price_near_bound' }));
    mgr.setConfig(config({ id: 'c', type: 'out_of_range' }));

    expect(mgr.getConfigs().map((c) => c.id)).toEqual(['a', 'b', 'c']);
    expect(mgr.getConfigsByType('out_of_range').map((c) => c.id)).toEqual(['a', 'c']);
    expect(mgr.getConfigsByType('fee_target')).toEqual([]);

    // Update keeps insertion order and replaces the entry
    mgr.setConfig(config({ id: 'a', type: 'out_of_range', threshold: 99 }));
    expect(mgr.getConfigs().map((c) => c.id)).toEqual(['a', 'b', 'c']);
    expect(mgr.getConfigs()[0].threshold).toBe(99);

    mgr.removeConfig('b');
    expect(mgr.getConfigs().map((c) => c.id)).toEqual(['a', 'c']);
    mgr.removeConfig('does-not-exist');
    expect(mgr.getConfigs()).toHaveLength(2);
  });

  it('returns no alerts when no configs are registered', () => {
    const mgr = new AlertManager();
    expect(mgr.checkAlerts(makePosition(), stateAtTick(500))).toEqual([]);
  });

  it('skips disabled configs', () => {
    const mgr = new AlertManager();
    mgr.setConfig(config({ id: 'oor', type: 'out_of_range', enabled: false }));
    expect(mgr.checkAlerts(makePosition({ tickLower: 0, tickUpper: 1000 }), stateAtTick(1500))).toEqual([]);
    expect(mgr.getAlerts(true)).toEqual([]);
  });

  it('triggers an out_of_range alert with full alert shape', () => {
    const mgr = new AlertManager();
    mgr.setConfig(config({ id: 'oor', type: 'out_of_range', severity: 'critical' }));
    const position = makePosition({ tickLower: 0, tickUpper: 1000, id: 'pos-oor' });

    const alerts = mgr.checkAlerts(position, stateAtTick(1500));

    expect(alerts).toHaveLength(1);
    const alert = alerts[0];
    expect(alert.id).toMatch(/^alert_1000000_[a-z0-9]+$/);
    expect(alert).toMatchObject({
      configId: 'oor',
      type: 'out_of_range',
      severity: 'critical',
      title: 'Position Out of Range',
      message: 'Your USDC/WETH position is now out of range and not earning fees.',
      timestamp: 1_000_000,
      positionId: 'pos-oor',
      metadata: { currentTick: 1500 },
      acknowledged: false,
    });
    expect(mgr.getAlerts()).toEqual([alert]);
    expect(mgr.getAlertsForPosition('pos-oor')).toEqual([alert]);
    expect(mgr.getAlertsForPosition('other')).toEqual([]);
  });

  it('triggers a price_near_bound alert', () => {
    const mgr = new AlertManager();
    mgr.setConfig(config({ id: 'near', type: 'price_near_bound', threshold: 0.05, severity: 'warning' }));
    const position = makePosition({ tickLower: 0, tickUpper: 1000 });

    const alerts = mgr.checkAlerts(position, stateAtTick(20));

    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      type: 'price_near_bound',
      severity: 'warning',
      title: 'Price Near Range Bound',
      message: 'Your USDC/WETH position is approaching its price range boundary.',
      metadata: { currentTick: 20 },
    });
  });

  it('defaults severity to info when config severity is omitted', () => {
    const mgr = new AlertManager();
    mgr.setConfig({ id: 'ft', type: 'fee_target', threshold: 100, enabled: true });

    const alerts = mgr.checkAlerts(makePosition(), stateAtTick(0), { accumulatedFees: 123.456 });

    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      severity: 'info',
      title: 'Fee Target Reached',
      message: 'Your position has accumulated $123.46 in fees.',
      metadata: { feesAccumulated: 123.456 },
    });
  });

  it('fee_target handles zero values and ignores missing metadata', () => {
    const mgr = new AlertManager();
    mgr.setConfig(config({ id: 'ft', type: 'fee_target', threshold: 0 }));

    const zero = mgr.checkAlerts(makePosition(), stateAtTick(0), { accumulatedFees: 0 });
    expect(zero).toHaveLength(1);
    expect(zero[0].message).toBe('Your position has accumulated $0.00 in fees.');
    expect(zero[0].metadata).toEqual({ feesAccumulated: 0 });

    // No accumulatedFees in metadata -> config is skipped
    mgr.setConfig(config({ id: 'ft2', type: 'fee_target', threshold: 0 }));
    now += 31 * 60 * 1000;
    expect(mgr.checkAlerts(makePosition(), stateAtTick(0), { entryPrice: 1 })).toEqual([]);
  });

  it('does not trigger fee_target below target', () => {
    const mgr = new AlertManager();
    mgr.setConfig(config({ id: 'ft', type: 'fee_target', threshold: 100 }));
    expect(mgr.checkAlerts(makePosition(), stateAtTick(0), { accumulatedFees: 99 })).toEqual([]);
  });

  it('triggers il_threshold only when entryPrice is provided and threshold is breached', () => {
    const mgr = new AlertManager();
    mgr.setConfig(config({ id: 'il', type: 'il_threshold', threshold: -0.05 }));
    const position = makePosition({ tickLower: -6000, tickUpper: 6000 });
    const state = stateAtSqrtPriceX96(Q96);

    // No entryPrice -> skipped
    expect(mgr.checkAlerts(position, state, {})).toEqual([]);

    const alerts = mgr.checkAlerts(position, state, { entryPrice: 1 });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      type: 'il_threshold',
      title: 'Impermanent Loss Alert',
      message: 'Your position has experienced significant impermanent loss.',
    });
    expect(alerts[0].metadata).toHaveProperty('ilPercentage');

    // Threshold not breached (IL ~ -14.9% > -20%)
    mgr.setConfig(config({ id: 'il', type: 'il_threshold', threshold: -0.2 }));
    now += 31 * 60 * 1000;
    expect(mgr.checkAlerts(position, state, { entryPrice: 1 })).toEqual([]);
  });

  it('triggers price_target when the target is provided and matched', () => {
    const mgr = new AlertManager();
    mgr.setConfig(config({ id: 'pt', type: 'price_target', threshold: 0 }));
    const state = stateAtSqrtPriceX96(Q96);

    // Missing targetPrice -> skipped
    expect(mgr.checkAlerts(makePosition(), state, {})).toEqual([]);

    const alerts = mgr.checkAlerts(makePosition(), state, { targetPrice: 1 });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      type: 'price_target',
      title: 'Price Target Hit',
      message: 'The pool price has reached your target of $1.',
      metadata: { targetPrice: 1 },
    });

    // Far target does not trigger
    mgr.setConfig(config({ id: 'pt2', type: 'price_target', threshold: 0 }));
    now += 61 * 60 * 1000;
    expect(mgr.checkAlerts(makePosition(), state, { targetPrice: 2 })).toEqual([]);
  });

  it('volatility_spike records the first price without alerting, then alerts on a large move', () => {
    const mgr = new AlertManager();
    mgr.setConfig(config({ id: 'vol', type: 'volatility_spike', threshold: 0.1 }));
    const position = makePosition();

    // First observation only seeds lastPrice
    expect(mgr.checkAlerts(position, stateAtSqrtPriceX96(Q96))).toEqual([]);

    // Price moves 1 -> 4 (+300%)
    const alerts = mgr.checkAlerts(position, stateAtSqrtPriceX96(2n * Q96));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      type: 'volatility_spike',
      title: 'Volatility Spike Detected',
      message: 'Significant price movement detected in the pool.',
      metadata: { priceChange: 3 },
    });

    // After cooldown, an unchanged price does not trigger
    now += 31 * 60 * 1000;
    expect(mgr.checkAlerts(position, stateAtSqrtPriceX96(2n * Q96))).toEqual([]);
  });

  it('evaluates multiple configs in insertion order within one check', () => {
    const mgr = new AlertManager();
    mgr.setConfig(config({ id: 'near', type: 'price_near_bound', threshold: 0.05 }));
    mgr.setConfig(config({ id: 'oor', type: 'out_of_range', threshold: 0 }));
    const position = makePosition({ tickLower: 0, tickUpper: 1000 });

    const alerts = mgr.checkAlerts(position, stateAtTick(1500));

    expect(alerts.map((a) => a.configId)).toEqual(['near', 'oor']);
    expect(alerts.map((a) => a.type)).toEqual(['price_near_bound', 'out_of_range']);
    expect(mgr.getAlerts()).toHaveLength(2);
    expect(mgr.getAlerts(true)).toHaveLength(2);
  });

  it('respects the configured cooldown window', () => {
    const mgr = new AlertManager();
    mgr.setConfig(config({ id: 'ft', type: 'fee_target', threshold: 100, cooldownMinutes: 10 }));
    const position = makePosition();
    const state = stateAtTick(0);

    expect(mgr.checkAlerts(position, state, { accumulatedFees: 150 })).toHaveLength(1);
    // Immediately after: still in cooldown
    expect(mgr.checkAlerts(position, state, { accumulatedFees: 200 })).toEqual([]);

    now += 10 * 60 * 1000 - 1;
    expect(mgr.checkAlerts(position, state, { accumulatedFees: 200 })).toEqual([]);

    now += 1; // exactly cooldown elapsed
    const again = mgr.checkAlerts(position, state, { accumulatedFees: 200 });
    expect(again).toHaveLength(1);
    expect(again[0].timestamp).toBe(now);
  });

  it('defaults cooldown to 60 minutes when cooldownMinutes is omitted', () => {
    const mgr = new AlertManager();
    mgr.setConfig({ id: 'ft', type: 'fee_target', threshold: 100, enabled: true });
    const position = makePosition();
    const state = stateAtTick(0);

    expect(mgr.checkAlerts(position, state, { accumulatedFees: 150 })).toHaveLength(1);
    now += 60 * 60 * 1000 - 1;
    expect(mgr.checkAlerts(position, state, { accumulatedFees: 150 })).toEqual([]);
    now += 1;
    expect(mgr.checkAlerts(position, state, { accumulatedFees: 150 })).toHaveLength(1);
  });

  it('a zero cooldown allows repeated triggers', () => {
    const mgr = new AlertManager();
    mgr.setConfig(config({ id: 'ft', type: 'fee_target', threshold: 100, cooldownMinutes: 0 }));
    const position = makePosition();
    const state = stateAtTick(0);

    expect(mgr.checkAlerts(position, state, { accumulatedFees: 150 })).toHaveLength(1);
    expect(mgr.checkAlerts(position, state, { accumulatedFees: 150 })).toHaveLength(1);
    expect(mgr.getAlerts(true)).toHaveLength(2);
  });

  it('tracks separate position states for volatility comparisons', () => {
    const mgr = new AlertManager();
    mgr.setConfig(config({ id: 'vol', type: 'volatility_spike', threshold: 0.5, cooldownMinutes: 0 }));
    const posA = makePosition({ id: 'A' });
    const posB = makePosition({ id: 'B' });

    // Seed both at price 1
    expect(mgr.checkAlerts(posA, stateAtSqrtPriceX96(Q96))).toEqual([]);
    expect(mgr.checkAlerts(posB, stateAtSqrtPriceX96(Q96))).toEqual([]);

    // Only A sees a spike
    const alerts = mgr.checkAlerts(posA, stateAtSqrtPriceX96(2n * Q96));
    expect(alerts).toHaveLength(1);
    expect(alerts[0].positionId).toBe('A');

    // B is still compared against price 1 and also spikes on its next check at price 4
    const alertsB = mgr.checkAlerts(posB, stateAtSqrtPriceX96(2n * Q96));
    expect(alertsB).toHaveLength(1);
    expect(alertsB[0].positionId).toBe('B');
    expect(alertsB[0].metadata).toEqual({ priceChange: 3 });
  });

  it('supports acknowledging, clearing acknowledged and clearing all alerts', () => {
    const mgr = new AlertManager();
    mgr.setConfig(config({ id: 'near', type: 'price_near_bound', threshold: 0.05 }));
    mgr.setConfig(config({ id: 'oor', type: 'out_of_range', threshold: 0 }));
    const position = makePosition({ tickLower: 0, tickUpper: 1000 });

    const [first, second] = mgr.checkAlerts(position, stateAtTick(1500));
    expect(mgr.getAlerts()).toHaveLength(2);

    mgr.acknowledgeAlert(first.id);
    expect(mgr.getAlerts()).toEqual([second]);
    expect(mgr.getAlerts(true)).toHaveLength(2);
    expect(mgr.getAlertsForPosition(position.id)).toEqual([second]);

    // Unknown id is a no-op
    mgr.acknowledgeAlert('missing');
    expect(mgr.getAlerts()).toEqual([second]);

    mgr.clearAcknowledgedAlerts();
    expect(mgr.getAlerts(true)).toEqual([second]);

    mgr.clearAllAlerts();
    expect(mgr.getAlerts(true)).toEqual([]);
    expect(mgr.getAlerts()).toEqual([]);

    // clearAllAlerts resets cooldowns too, so immediate re-check triggers again
    const reagain = mgr.checkAlerts(position, stateAtTick(1500));
    expect(reagain).toHaveLength(2);
  });

  it('exports a shallow copy of history and imports a full history', () => {
    const mgr = new AlertManager();
    mgr.setConfig(config({ id: 'oor', type: 'out_of_range', threshold: 0 }));
    const position = makePosition({ tickLower: 0, tickUpper: 1000 });
    const [alert] = mgr.checkAlerts(position, stateAtTick(1500));

    const h1 = mgr.exportHistory();
    const h2 = mgr.exportHistory();
    expect(h1).not.toBe(h2);
    expect(h1.alerts).toEqual([alert]);
    expect(h1.lastTriggered).toEqual({ oor: 1_000_000 });

    const importedAlerts: Alert[] = [
      {
        id: 'import-1',
        configId: 'old',
        type: 'out_of_range',
        severity: 'critical',
        title: 'Old',
        message: 'Old message',
        timestamp: 5,
        positionId: 'pos-A',
        metadata: {},
        acknowledged: true,
      },
      {
        id: 'import-2',
        configId: 'old',
        type: 'out_of_range',
        severity: 'critical',
        title: 'Old 2',
        message: 'Old message 2',
        timestamp: 6,
        positionId: 'pos-A',
        metadata: {},
        acknowledged: false,
      },
      {
        id: 'import-3',
        configId: 'old',
        type: 'out_of_range',
        severity: 'warning',
        title: 'Old 3',
        message: 'Old message 3',
        timestamp: 7,
        positionId: 'pos-B',
        acknowledged: false,
      },
    ];
    const history: AlertHistory = {
      alerts: importedAlerts,
      lastTriggered: { oor: 990_000 },
    };

    const mgr2 = new AlertManager();
    mgr2.importHistory(history);

    expect(mgr2.getAlerts(true)).toEqual(importedAlerts);
    expect(mgr2.getAlerts()).toEqual([importedAlerts[1], importedAlerts[2]]);
    expect(mgr2.getAlertsForPosition('pos-A')).toEqual([importedAlerts[1]]);
    expect(mgr2.getAlertsForPosition('pos-B')).toEqual([importedAlerts[2]]);

    // Imported lastTriggered is honoured: 1_000_000 - 990_000 = 10_000 < 30min cooldown
    mgr2.setConfig(config({ id: 'oor', type: 'out_of_range', threshold: 0, cooldownMinutes: 30 }));
    expect(mgr2.checkAlerts(makePosition({ tickLower: 0, tickUpper: 1000 }), stateAtTick(1500))).toEqual([]);

    now += 30 * 60 * 1000;
    const fresh = mgr2.checkAlerts(makePosition({ tickLower: 0, tickUpper: 1000 }), stateAtTick(1500));
    expect(fresh).toHaveLength(1);
    expect(mgr2.getAlerts(true)).toHaveLength(4);
  });
});

describe('alert manager singleton', () => {
  it('getAlertManager returns the same instance until reset', () => {
    resetAlertManager();
    const first = getAlertManager();
    expect(first).toBeInstanceOf(AlertManager);
    expect(getAlertManager()).toBe(first);

    first.setConfig({ id: 'cfg', type: 'out_of_range', threshold: 0, enabled: true });
    expect(first.getConfigs()).toHaveLength(1);

    resetAlertManager();
    const second = getAlertManager();
    expect(second).not.toBe(first);
    expect(second.getConfigs()).toEqual([]);
  });
});

describe('simple checkAlerts', () => {
  const FIXED_NOW = new Date('2030-01-01T12:00:00.000Z');

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW);
  });

  function simpleAlert(overrides: Partial<SimpleAlert>): SimpleAlert {
    return {
      id: 'a1',
      type: 'price_below',
      positionId: 'pos-1',
      poolAddress: '0xpool',
      threshold: 100,
      enabled: true,
      triggered: false,
      message: 'original',
      ...overrides,
    };
  }

  it('filters out disabled and already-triggered alerts and keeps untriggered ones intact', () => {
    const disabled = simpleAlert({ id: 'disabled', enabled: false, threshold: 200 });
    const already = simpleAlert({ id: 'already', triggered: true, threshold: 200 });
    const idle = simpleAlert({ id: 'idle', type: 'price_below', threshold: 10 });

    const result = checkAlerts([disabled, already, idle], 50, 0, -100, 100, 0, 0);

    expect(result).toHaveLength(1);
    expect(result[0]).toBe(idle);
    expect(result[0].triggered).toBe(false);
    expect(result[0].message).toBe('original');
  });

  it('triggers price_below at and below the threshold', () => {
    const at = simpleAlert({ id: 'below', type: 'price_below', threshold: 100 });
    const result = checkAlerts([at], 99.5, 0, -100, 100, 0, 0);
    expect(result[0]).toEqual({
      ...at,
      triggered: true,
      triggeredAt: FIXED_NOW,
      message: 'Price 99.50 fell below your alert at 100',
    });

    const equalResult = checkAlerts([at], 100, 0, -100, 100, 0, 0);
    expect(equalResult[0].triggered).toBe(true);
    expect(equalResult[0].message).toBe('Price 100.00 fell below your alert at 100');

    const aboveResult = checkAlerts([at], 101, 0, -100, 100, 0, 0);
    expect(aboveResult[0].triggered).toBe(false);
  });

  it('triggers price_above at and above the threshold', () => {
    const alert = simpleAlert({ id: 'above', type: 'price_above', threshold: 100 });
    const result = checkAlerts([alert], 105, 0, -100, 100, 0, 0);
    expect(result[0].triggered).toBe(true);
    expect(result[0].message).toBe('Price 105.00 rose above your alert at 100');
    expect(result[0].triggeredAt).toEqual(FIXED_NOW);

    expect(checkAlerts([alert], 100, 0, -100, 100, 0, 0)[0].triggered).toBe(true);
    expect(checkAlerts([alert], 99, 0, -100, 100, 0, 0)[0].triggered).toBe(false);
  });

  it('triggers out_of_range only outside [lowerTick, upperTick]', () => {
    const alert = simpleAlert({ id: 'oor', type: 'out_of_range', threshold: 0 });
    const below = checkAlerts([alert], 1, -1, 0, 100, 0, 0);
    expect(below[0].triggered).toBe(true);
    expect(below[0].message).toBe('Position moved out of range at tick -1');

    const above = checkAlerts([alert], 1, 101, 0, 100, 0, 0);
    expect(above[0].triggered).toBe(true);
    expect(above[0].message).toBe('Position moved out of range at tick 101');

    expect(checkAlerts([alert], 1, 0, 0, 100, 0, 0)[0].triggered).toBe(false);
    expect(checkAlerts([alert], 1, 100, 0, 100, 0, 0)[0].triggered).toBe(false);
  });

  it('triggers il_threshold when ilPercent >= threshold', () => {
    const alert = simpleAlert({ id: 'il', type: 'il_threshold', threshold: 5 });
    const result = checkAlerts([alert], 1, 0, -100, 100, 5.5, 0);
    expect(result[0].triggered).toBe(true);
    expect(result[0].message).toBe('IL reached 5.50%, exceeding threshold of 5%');
    expect(checkAlerts([alert], 1, 0, -100, 100, 5, 0)[0].triggered).toBe(true);
    expect(checkAlerts([alert], 1, 0, -100, 100, 4.99, 0)[0].triggered).toBe(false);
  });

  it('triggers fee_below strictly below the threshold', () => {
    const alert = simpleAlert({ id: 'fee', type: 'fee_below', threshold: 10 });
    const result = checkAlerts([alert], 1, 0, -100, 100, 0, 3.5);
    expect(result[0].triggered).toBe(true);
    expect(result[0].message).toBe('Fees earned 3.50 below threshold of 10');
    expect(checkAlerts([alert], 1, 0, -100, 100, 0, 10)[0].triggered).toBe(false);
    expect(checkAlerts([alert], 1, 0, -100, 100, 0, 10.01)[0].triggered).toBe(false);
  });

  it('processes multiple alerts in a single pass preserving order', () => {
    const below = simpleAlert({ id: 'a', type: 'price_below', threshold: 100 });
    const above = simpleAlert({ id: 'b', type: 'price_above', threshold: 40 });
    const fee = simpleAlert({ id: 'c', type: 'fee_below', threshold: 10 });
    const result = checkAlerts([below, above, fee], 50, 0, -100, 100, 0, 1);
    expect(result.map((a) => a.id)).toEqual(['a', 'b', 'c']);
    expect(result.every((a) => a.triggered)).toBe(true);
    expect(result.every((a) => a.triggeredAt?.getTime() === FIXED_NOW.getTime())).toBe(true);
  });
});

describe('browser notifications', () => {
  function installNotificationMock(
    permission: 'granted' | 'denied' | 'default',
    requestResult?: 'granted' | 'denied' | 'default'
  ) {
    const constructed: Array<{ title: string; options?: NotificationOptions }> = [];
    class MockNotification {
      static permission = permission;
      static requestPermission = vi.fn(async () => requestResult ?? permission);
      constructor(title: string, options?: NotificationOptions) {
        constructed.push({ title, options });
      }
    }
    vi.stubGlobal('window', { Notification: MockNotification });
    vi.stubGlobal('Notification', MockNotification);
    return { MockNotification, constructed };
  }

  const alert: Alert = {
    id: 'alert_1',
    configId: 'cfg',
    type: 'out_of_range',
    severity: 'critical',
    title: 'Position Out of Range',
    message: 'Your position is now out of range.',
    timestamp: 1234,
    positionId: 'pos-1',
    metadata: {},
    acknowledged: false,
  };

  it('requestNotificationPermission returns false and warns when unsupported', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('window', {});
    await expect(requestNotificationPermission()).resolves.toBe(false);
    expect(warn).toHaveBeenCalledWith('This browser does not support notifications');
  });

  it('requestNotificationPermission returns true only when permission is granted', async () => {
    const granted = installNotificationMock('granted');
    await expect(requestNotificationPermission()).resolves.toBe(true);
    expect(granted.MockNotification.requestPermission).toHaveBeenCalledTimes(1);

    const denied = installNotificationMock('denied', 'denied');
    await expect(requestNotificationPermission()).resolves.toBe(false);
    expect(denied.MockNotification.requestPermission).toHaveBeenCalledTimes(1);
  });

  it('showNotification does nothing without support or permission', () => {
    vi.stubGlobal('window', {});
    expect(() => showNotification('Title')).not.toThrow();

    const denied = installNotificationMock('denied');
    showNotification('Title');
    expect(denied.constructed).toHaveLength(0);
  });

  it('showNotification constructs a Notification with default icon/badge and merged options', () => {
    const granted = installNotificationMock('granted');

    showNotification('Hello');
    expect(granted.constructed[0]).toEqual({
      title: 'Hello',
      options: { icon: '/favicon.ico', badge: '/favicon.ico' },
    });

    showNotification('Hello', { body: 'Body', tag: 'tag1', icon: '/custom.png' });
    expect(granted.constructed[1]).toEqual({
      title: 'Hello',
      options: {
        icon: '/custom.png',
        badge: '/favicon.ico',
        body: 'Body',
        tag: 'tag1',
      },
    });
  });

  it('showAlertNotification maps alert fields and requireInteraction for critical alerts', () => {
    const granted = installNotificationMock('granted');

    showAlertNotification(alert);
    expect(granted.constructed[0]).toEqual({
      title: 'Position Out of Range',
      options: {
        icon: '/favicon.ico',
        badge: '/favicon.ico',
        body: 'Your position is now out of range.',
        tag: 'alert_1',
        requireInteraction: true,
        data: alert,
      },
    });

    showAlertNotification({ ...alert, id: 'alert_2', severity: 'warning', title: 'Warn' });
    expect(granted.constructed[1].options?.requireInteraction).toBe(false);
    expect(granted.constructed[1].options?.tag).toBe('alert_2');
  });

  it('showAlertNotification is a no-op when permission is not granted', () => {
    const denied = installNotificationMock('denied');
    showAlertNotification(alert);
    expect(denied.constructed).toHaveLength(0);
  });
});
