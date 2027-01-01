import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// Install an in-memory localStorage before zustand's persist middleware is
// initialised at module import time.
const storage = vi.hoisted(() => {
  const map = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => (map.has(key) ? map.get(key)! : null),
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
    clear: () => {
      map.clear();
    },
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    get length() {
      return map.size;
    },
  };
  (globalThis as unknown as { localStorage: unknown }).localStorage = localStorage;
  return { map, localStorage };
});

import {
  useAppStore,
  useSettings,
  useSelectedChain,
  useSelectedToken,
  useSelectedPool,
  useStrategyParams,
  useCurrentSimulation,
  useCurrentBacktest,
  useCompareStrategies,
} from '../lib/store';

const STORAGE_KEY = 'ticklab-storage';

const defaultSettings = {
  defaultChainId: 1,
  currency: 'USD',
  chartTheme: 'dark',
  decimalPlaces: 4,
  defaultGasGwei: 20,
  defaultHorizon: 30,
};

const defaultStrategyParams = {
  depositAmount: '',
  depositToken: 'usd',
  lowerTick: 0,
  upperTick: 0,
  lowerPrice: 0,
  upperPrice: 0,
  horizonDays: 30,
  rebalanceMode: 'none',
  gasCostGwei: 20,
  volumeScenario: 'base',
};

function resetStoreState() {
  useAppStore.setState({
    settings: { ...defaultSettings },
    selectedChain: 1,
    selectedToken: null,
    selectedPool: null,
    strategyParams: { ...defaultStrategyParams },
    currentSimulation: null,
    currentBacktest: null,
    compareStrategies: [],
  });
}

beforeEach(() => {
  storage.map.clear();
  resetStoreState();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('initial state', () => {
  it('exposes the documented defaults', () => {
    const state = useAppStore.getState();
    expect(state.settings).toEqual(defaultSettings);
    expect(state.selectedChain).toBe(1);
    expect(state.selectedToken).toBeNull();
    expect(state.selectedPool).toBeNull();
    expect(state.strategyParams).toEqual(defaultStrategyParams);
    expect(state.currentSimulation).toBeNull();
    expect(state.currentBacktest).toBeNull();
    expect(state.compareStrategies).toEqual([]);
  });
});

describe('settings actions', () => {
  it('setSettings merges a partial into existing settings', () => {
    useAppStore.getState().setSettings({ currency: 'EUR', decimalPlaces: 2 });
    expect(useAppStore.getState().settings).toEqual({
      ...defaultSettings,
      currency: 'EUR',
      decimalPlaces: 2,
    });
  });

  it('setSettings keeps untouched fields across successive calls', () => {
    const api = useAppStore.getState();
    api.setSettings({ currency: 'GBP' });
    api.setSettings({ chartTheme: 'light' });
    expect(useAppStore.getState().settings).toMatchObject({
      defaultChainId: 1,
      currency: 'GBP',
      chartTheme: 'light',
      decimalPlaces: 4,
    });
  });
});

describe('session selection actions', () => {
  it('selectChain, selectToken and selectPool update their slices', () => {
    const api = useAppStore.getState();
    const token = {
      chainId: 137,
      address: '0xtoken',
      symbol: 'USDC',
      name: 'USD Coin',
      decimals: 6,
    };
    const pool = {
      chainId: 137,
      address: '0xpool',
      token0: token,
      token1: { ...token, address: '0xt1', symbol: 'WETH' },
      feeTier: 3000,
      tickSpacing: 60,
    };

    api.selectChain(137);
    api.selectToken(token);
    api.selectPool(pool);

    const state = useAppStore.getState();
    expect(state.selectedChain).toBe(137);
    expect(state.selectedToken).toEqual(token);
    expect(state.selectedPool).toEqual(pool);

    state.selectToken(null);
    state.selectPool(null);
    expect(useAppStore.getState().selectedToken).toBeNull();
    expect(useAppStore.getState().selectedPool).toBeNull();
  });
});

describe('strategy params actions', () => {
  it('setStrategyParams shallow-merges partial params', () => {
    useAppStore.getState().setStrategyParams({
      depositAmount: '500',
      depositToken: 'token0',
      lowerTick: -600,
      upperTick: 600,
      rebalanceMode: 'periodic',
      rebalanceParams: { periodDays: 7 },
      customVolumeMultiplier: 1.5,
    });

    expect(useAppStore.getState().strategyParams).toEqual({
      ...defaultStrategyParams,
      depositAmount: '500',
      depositToken: 'token0',
      lowerTick: -600,
      upperTick: 600,
      rebalanceMode: 'periodic',
      rebalanceParams: { periodDays: 7 },
      customVolumeMultiplier: 1.5,
    });
  });

  it('a later setStrategyParams replaces nested rebalanceParams', () => {
    const api = useAppStore.getState();
    api.setStrategyParams({ rebalanceParams: { periodDays: 7 } });
    api.setStrategyParams({ rebalanceParams: { priceThreshold: 0.05 } });
    expect(useAppStore.getState().strategyParams.rebalanceParams).toEqual({
      priceThreshold: 0.05,
    });
  });
});

describe('result actions', () => {
  it('setSimulation and setBacktest set values and can clear them', () => {
    const api = useAppStore.getState();
    const sim = { summary: { estimatedFeesMin: 1, estimatedFeesMax: 2, estimatedIL: -0.01, netReturnVsHODL: 0.02, timeInRange: 0.9 } };
    const bt = { pool: '0xpool', totalFees: 10 };

    api.setSimulation(sim as never);
    api.setBacktest(bt as never);
    expect(useAppStore.getState().currentSimulation).toEqual(sim);
    expect(useAppStore.getState().currentBacktest).toEqual(bt);

    useAppStore.getState().setSimulation(null);
    useAppStore.getState().setBacktest(null);
    expect(useAppStore.getState().currentSimulation).toBeNull();
    expect(useAppStore.getState().currentBacktest).toBeNull();
  });
});

describe('compare actions', () => {
  it('addToCompare appends new ids in order', () => {
    const api = useAppStore.getState();
    api.addToCompare('a');
    api.addToCompare('b');
    api.addToCompare('c');
    expect(useAppStore.getState().compareStrategies).toEqual(['a', 'b', 'c']);
  });

  it('addToCompare ignores duplicate ids', () => {
    const api = useAppStore.getState();
    api.addToCompare('a');
    api.addToCompare('b');
    api.addToCompare('a');
    expect(useAppStore.getState().compareStrategies).toEqual(['a', 'b']);
  });

  it('removeFromCompare removes only the matching id', () => {
    const api = useAppStore.getState();
    api.addToCompare('a');
    api.addToCompare('b');
    api.addToCompare('c');
    api.removeFromCompare('b');
    expect(useAppStore.getState().compareStrategies).toEqual(['a', 'c']);
    api.removeFromCompare('missing');
    expect(useAppStore.getState().compareStrategies).toEqual(['a', 'c']);
  });

  it('clearCompare empties the list', () => {
    const api = useAppStore.getState();
    api.addToCompare('a');
    api.addToCompare('b');
    api.clearCompare();
    expect(useAppStore.getState().compareStrategies).toEqual([]);
  });
});

describe('reset', () => {
  it('clears session/results/compare but keeps settings, chain and strategy params', () => {
    const api = useAppStore.getState();
    api.setSettings({ currency: 'EUR' });
    api.selectChain(42161);
    api.setStrategyParams({ depositAmount: '100' });
    api.selectToken({ address: '0x' } as never);
    api.selectPool({ address: '0xpool' } as never);
    api.setSimulation({} as never);
    api.setBacktest({} as never);
    api.addToCompare('a');

    useAppStore.getState().reset();

    const state = useAppStore.getState();
    expect(state.selectedToken).toBeNull();
    expect(state.selectedPool).toBeNull();
    expect(state.currentSimulation).toBeNull();
    expect(state.currentBacktest).toBeNull();
    expect(state.compareStrategies).toEqual([]);
    expect(state.settings.currency).toBe('EUR');
    expect(state.selectedChain).toBe(42161);
    expect(state.strategyParams.depositAmount).toBe('100');
  });
});

describe('persistence', () => {
  it('persists only settings and selectedChain under ticklab-storage', () => {
    const api = useAppStore.getState();
    api.setSettings({ currency: 'JPY' });
    api.selectChain(8453);
    api.addToCompare('not-persisted');

    const raw = storage.map.get(STORAGE_KEY);
    expect(raw).toBeDefined();
    const parsed = JSON.parse(raw!);
    expect(parsed).toEqual({
      state: {
        settings: { ...defaultSettings, currency: 'JPY' },
        selectedChain: 8453,
      },
      version: 0,
    });
    expect(Object.keys(parsed.state)).toEqual(['settings', 'selectedChain']);
  });

  it('hydrates settings and selectedChain from pre-existing storage', async () => {
    storage.map.set(
      STORAGE_KEY,
      JSON.stringify({
        state: {
          settings: { ...defaultSettings, currency: 'CAD', defaultChainId: 42161 },
          selectedChain: 42161,
        },
        version: 0,
      })
    );

    vi.resetModules();
    const fresh = await import('../lib/store');
    const state = fresh.useAppStore.getState();

    expect(state.settings).toEqual({ ...defaultSettings, currency: 'CAD', defaultChainId: 42161 });
    expect(state.selectedChain).toBe(42161);
    // Non-persisted fields keep their defaults
    expect(state.selectedToken).toBeNull();
    expect(state.compareStrategies).toEqual([]);
    expect(state.strategyParams).toEqual(defaultStrategyParams);
  });
});

function readSelectorHooks() {
  let captured: Record<string, unknown> | undefined;
  function Probe() {
    captured = {
      settings: useSettings(),
      selectedChain: useSelectedChain(),
      selectedToken: useSelectedToken(),
      selectedPool: useSelectedPool(),
      strategyParams: useStrategyParams(),
      currentSimulation: useCurrentSimulation(),
      currentBacktest: useCurrentBacktest(),
      compareStrategies: useCompareStrategies(),
    };
    return React.createElement('div');
  }
  renderToStaticMarkup(React.createElement(Probe));
  return captured!;
}

describe('selector hooks', () => {
  it('each hook returns its corresponding slice of the initial store', () => {
    const slices = readSelectorHooks();
    expect(slices.settings).toEqual(defaultSettings);
    expect(slices.selectedChain).toBe(1);
    expect(slices.selectedToken).toBeNull();
    expect(slices.selectedPool).toBeNull();
    expect(slices.strategyParams).toEqual(defaultStrategyParams);
    expect(slices.currentSimulation).toBeNull();
    expect(slices.currentBacktest).toBeNull();
    expect(slices.compareStrategies).toEqual([]);
  });
});
