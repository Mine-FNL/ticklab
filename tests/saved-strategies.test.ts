import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import {
  saveStrategy,
  getSavedStrategies,
  deleteStrategy,
  updateStrategyName,
  type SavedStrategy,
} from '../lib/saved-strategies';
import type { Strategy } from '../types/strategy';

const NEW_KEY = 'ticklab_saved_strategies';
const LEGACY_KEY = 'univ3_saved_strategies';
const FIXED_NOW = new Date('2025-03-15T12:00:00.000Z');

class MemoryStorage {
  readonly store = new Map<string, string>();
  getItem = vi.fn((key: string): string | null => this.store.get(key) ?? null);
  setItem = vi.fn((key: string, value: string): void => {
    this.store.set(key, value);
  });
  removeItem = vi.fn((key: string): void => {
    this.store.delete(key);
  });
}

const TOKEN0 = {
  chainId: 1,
  address: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
  symbol: 'WETH',
  name: 'Wrapped Ether',
  decimals: 18,
};
const TOKEN1 = {
  chainId: 1,
  address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
  symbol: 'USDC',
  name: 'USD Coin',
  decimals: 6,
};

function makeStrategy(overrides: Partial<Strategy> = {}): Strategy {
  return {
    id: 'strategy-1',
    name: 'ETH/USDC',
    token0: TOKEN0,
    token1: TOKEN1,
    pool: {
      chainId: 1,
      address: '0x8ad599c3A0ff1De082011EFDDc58f1908eB6e6D4',
      token0: TOKEN0,
      token1: TOKEN1,
      feeTier: 3000,
      tickSpacing: 60,
    },
    lowerTick: -6000,
    upperTick: 6000,
    depositAmount: 10_000,
    depositMode: 'balanced',
    horizonDays: 30,
    rebalanceMode: 'none',
    gasCostAssumption: 50,
    createdAt: new Date('2025-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

function serializeStrategy(strategy: Strategy): unknown {
  return JSON.parse(JSON.stringify(strategy));
}

let storage: MemoryStorage;
let uuidCounter: number;

beforeEach(() => {
  storage = new MemoryStorage();
  uuidCounter = 0;
  vi.useFakeTimers();
  vi.setSystemTime(FIXED_NOW);
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('window', {});
  vi.stubGlobal('crypto', { randomUUID: () => `uuid-${++uuidCounter}` });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function seed(key: string, entries: unknown[]): void {
  storage.store.set(key, JSON.stringify(entries));
}

function storedEntry(
  id: string,
  name: string,
  strategy: Strategy,
  createdAt = '2025-01-01T00:00:00.000Z',
  updatedAt = '2025-01-02T00:00:00.000Z',
): Record<string, unknown> {
  return { id, name, strategy: serializeStrategy(strategy), createdAt, updatedAt };
}

describe('getSavedStrategies', () => {
  it('returns [] when window is undefined (server-side)', () => {
    seed(NEW_KEY, [storedEntry('id-1', 'Server', makeStrategy())]);
    vi.stubGlobal('window', undefined);
    expect(typeof window).toBe('undefined');
    expect(getSavedStrategies()).toEqual([]);
    expect(storage.getItem).not.toHaveBeenCalled();
  });

  it('returns [] when nothing is stored under either key', () => {
    expect(getSavedStrategies()).toEqual([]);
    expect(storage.getItem.mock.calls.map((c) => c[0])).toEqual([
      NEW_KEY,
      LEGACY_KEY,
    ]);
  });

  it('parses stored entries and revives createdAt/updatedAt as Dates', () => {
    const strategy = makeStrategy();
    seed(NEW_KEY, [
      storedEntry('id-1', 'Alpha', strategy, '2025-01-01T00:00:00.000Z', '2025-01-02T00:00:00.000Z'),
      storedEntry('id-2', 'Beta', makeStrategy({ id: 'strategy-2' }), '2025-02-01T00:00:00.000Z', '2025-02-02T00:00:00.000Z'),
    ]);

    const out = getSavedStrategies();

    expect(out).toHaveLength(2);
    expect(out.map((s) => s.id)).toEqual(['id-1', 'id-2']);
    expect(out.map((s) => s.name)).toEqual(['Alpha', 'Beta']);
    expect(out[0].createdAt).toBeInstanceOf(Date);
    expect(out[0].updatedAt).toBeInstanceOf(Date);
    expect(out[0].createdAt.getTime()).toBe(Date.parse('2025-01-01T00:00:00.000Z'));
    expect(out[0].updatedAt.getTime()).toBe(Date.parse('2025-01-02T00:00:00.000Z'));
    expect(out[1].createdAt.getTime()).toBe(Date.parse('2025-02-01T00:00:00.000Z'));
    expect(out[1].strategy).toEqual(serializeStrategy(makeStrategy({ id: 'strategy-2' })));
  });

  it('falls back to the legacy storage key when the new key is absent', () => {
    const strategy = makeStrategy();
    seed(LEGACY_KEY, [storedEntry('legacy-1', 'From legacy', strategy)]);

    const out = getSavedStrategies();

    expect(out).toHaveLength(1);
    expect(out[0].id).toBe('legacy-1');
    expect(out[0].name).toBe('From legacy');
    expect(out[0].createdAt).toBeInstanceOf(Date);
    expect(storage.getItem.mock.calls.map((c) => c[0])).toEqual([NEW_KEY, LEGACY_KEY]);
  });

  it('prefers the new key when both new and legacy data exist', () => {
    seed(NEW_KEY, [storedEntry('new-1', 'New', makeStrategy())]);
    seed(LEGACY_KEY, [storedEntry('legacy-1', 'Legacy', makeStrategy())]);

    const out = getSavedStrategies();

    expect(out).toHaveLength(1);
    expect(out[0].id).toBe('new-1');
    // Legacy key was never read because the new key had data.
    expect(storage.getItem.mock.calls.map((c) => c[0])).toEqual([NEW_KEY]);
  });

  it('returns [] for malformed JSON, legacy malformed JSON and non-array payloads', () => {
    storage.store.set(NEW_KEY, '{not-json');
    expect(getSavedStrategies()).toEqual([]);

    storage.store.delete(NEW_KEY);
    storage.store.set(LEGACY_KEY, 'also-not-json');
    expect(getSavedStrategies()).toEqual([]);

    storage.store.set(NEW_KEY, JSON.stringify({ not: 'an array' }));
    expect(getSavedStrategies()).toEqual([]);
  });
});

describe('saveStrategy', () => {
  it('writes a new SavedStrategy with generated id, timestamps and auto-generated name', () => {
    const strategy = makeStrategy();

    const saved = saveStrategy(strategy);

    expect(saved.id).toBe('uuid-1');
    expect(saved.name).toBe(`Strategy ${new Date().toLocaleDateString()}`);
    expect(saved.strategy).toBe(strategy);
    expect(saved.createdAt).toBeInstanceOf(Date);
    expect(saved.updatedAt).toBeInstanceOf(Date);
    expect(saved.createdAt.getTime()).toBe(FIXED_NOW.getTime());
    expect(saved.updatedAt.getTime()).toBe(FIXED_NOW.getTime());

    expect(storage.setItem).toHaveBeenCalledTimes(1);
    const [key, raw] = storage.setItem.mock.calls[0];
    expect(key).toBe(NEW_KEY);
    const stored = JSON.parse(raw) as Array<Record<string, unknown>>;
    expect(stored).toHaveLength(1);
    expect(stored[0].id).toBe('uuid-1');
    expect(stored[0].name).toBe(saved.name);
    expect(stored[0].createdAt).toBe('2025-03-15T12:00:00.000Z');
    expect(stored[0].updatedAt).toBe('2025-03-15T12:00:00.000Z');
    expect(stored[0].strategy).toEqual(serializeStrategy(strategy));
  });

  it('honours an explicit name and falls back to auto-name for an empty string', () => {
    expect(saveStrategy(makeStrategy(), 'My desk').name).toBe('My desk');
    expect(saveStrategy(makeStrategy(), '').name).toBe(
      `Strategy ${new Date().toLocaleDateString()}`,
    );
  });

  it('appends to existing saved strategies instead of overwriting them', () => {
    const first = saveStrategy(makeStrategy(), 'First');
    const second = saveStrategy(makeStrategy({ id: 'strategy-2' }), 'Second');

    expect(first.id).toBe('uuid-1');
    expect(second.id).toBe('uuid-2');
    expect(storage.setItem).toHaveBeenCalledTimes(2);

    const out = getSavedStrategies();
    expect(out.map((s) => s.id)).toEqual(['uuid-1', 'uuid-2']);
    expect(out.map((s) => s.name)).toEqual(['First', 'Second']);
    expect(out[0].createdAt).toBeInstanceOf(Date);
    expect(out[0].createdAt.getTime()).toBe(FIXED_NOW.getTime());
  });

  it('appends on top of legacy data and migrates it to the new key', () => {
    seed(LEGACY_KEY, [storedEntry('legacy-1', 'Legacy', makeStrategy())]);

    saveStrategy(makeStrategy(), 'Fresh');

    const out = getSavedStrategies();
    expect(out.map((s) => s.id)).toEqual(['legacy-1', 'uuid-1']);
    expect(out.map((s) => s.name)).toEqual(['Legacy', 'Fresh']);
    // New key now holds both entries; legacy key is left untouched.
    const storedNew = JSON.parse(storage.store.get(NEW_KEY) ?? '[]') as Array<{ id: string }>;
    expect(storedNew.map((s) => s.id)).toEqual(['legacy-1', 'uuid-1']);
    const storedLegacy = JSON.parse(storage.store.get(LEGACY_KEY) ?? '[]') as Array<{ id: string }>;
    expect(storedLegacy.map((s) => s.id)).toEqual(['legacy-1']);
  });
});

describe('deleteStrategy', () => {
  it('removes only the matching id and rewrites the new key', () => {
    saveStrategy(makeStrategy(), 'Keep me');
    saveStrategy(makeStrategy({ id: 'strategy-2' }), 'Delete me');

    deleteStrategy('uuid-2');

    const out = getSavedStrategies();
    expect(out).toHaveLength(1);
    expect(out[0].id).toBe('uuid-1');
    expect(out[0].name).toBe('Keep me');
    expect(storage.setItem).toHaveBeenCalledTimes(3); // two saves + delete
    const [key, raw] = storage.setItem.mock.calls[2];
    expect(key).toBe(NEW_KEY);
    expect((JSON.parse(raw) as Array<{ id: string }>).map((s) => s.id)).toEqual(['uuid-1']);
  });

  it('leaves the list unchanged when the id does not exist', () => {
    saveStrategy(makeStrategy(), 'Only');

    deleteStrategy('no-such-id');

    const out = getSavedStrategies();
    expect(out).toHaveLength(1);
    expect(out[0].id).toBe('uuid-1');
    expect(storage.setItem).toHaveBeenCalledTimes(2);
  });

  it('deletes from legacy data by writing the filtered list under the new key', () => {
    seed(LEGACY_KEY, [
      storedEntry('legacy-1', 'One', makeStrategy()),
      storedEntry('legacy-2', 'Two', makeStrategy({ id: 'strategy-2' })),
    ]);

    deleteStrategy('legacy-1');

    const out = getSavedStrategies();
    expect(out.map((s) => s.id)).toEqual(['legacy-2']);
    expect(storage.store.has(NEW_KEY)).toBe(true);
    // Legacy key still holds both entries (it is read-only fallback).
    const legacy = JSON.parse(storage.store.get(LEGACY_KEY) ?? '[]') as Array<{ id: string }>;
    expect(legacy.map((s) => s.id)).toEqual(['legacy-1', 'legacy-2']);
  });
});

describe('updateStrategyName', () => {
  it('renames the matching strategy and refreshes updatedAt but not createdAt', () => {
    saveStrategy(makeStrategy(), 'Old name');
    saveStrategy(makeStrategy({ id: 'strategy-2' }), 'Other');

    const later = new Date('2025-03-16T08:30:00.000Z');
    vi.setSystemTime(later);
    updateStrategyName('uuid-1', 'New name');

    const out = getSavedStrategies();
    expect(out[0].name).toBe('New name');
    expect(out[0].createdAt.getTime()).toBe(FIXED_NOW.getTime());
    expect(out[0].updatedAt.getTime()).toBe(later.getTime());
    expect(out[1].name).toBe('Other');
    expect(out[1].updatedAt.getTime()).toBe(FIXED_NOW.getTime());
  });

  it('does nothing when the id is unknown', () => {
    saveStrategy(makeStrategy(), 'Keep');
    storage.setItem.mockClear();

    updateStrategyName('missing-id', 'Ignored');

    expect(storage.setItem).not.toHaveBeenCalled();
    expect(getSavedStrategies()[0].name).toBe('Keep');
  });

  it('migrates legacy data to the new key when renaming', () => {
    seed(LEGACY_KEY, [storedEntry('legacy-1', 'Legacy name', makeStrategy())]);
    const later = new Date('2025-03-17T00:00:00.000Z');
    vi.setSystemTime(later);

    updateStrategyName('legacy-1', 'Renamed legacy');

    expect(storage.setItem).toHaveBeenCalledTimes(1);
    expect(storage.setItem.mock.calls[0][0]).toBe(NEW_KEY);
    const out = getSavedStrategies();
    expect(out).toHaveLength(1);
    expect(out[0].name).toBe('Renamed legacy');
    expect(out[0].updatedAt.getTime()).toBe(later.getTime());
    // Original legacy data is not overwritten.
    const legacy = JSON.parse(storage.store.get(LEGACY_KEY) ?? '[]') as Array<{ name: string }>;
    expect(legacy[0].name).toBe('Legacy name');
  });
});

// Type-level check that the exported SavedStrategy shape matches the API.
const _shapeCheck: (s: SavedStrategy) => Date = (s) => s.createdAt;
void _shapeCheck;
