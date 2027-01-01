import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  calculateEstimatedAPR,
  clearDefiLlamaCache,
  fetchDefiLlamaPool,
  fetchDefiLlamaPools,
  getPoolMetrics,
  getTopPoolsByTVL,
  type DefiLlamaPool,
} from '../lib/data/defillama';

const ETHEREUM = 1;
const ARBITRUM = 42161;
const UNSUPPORTED = 999999;
const TTL = 5 * 60 * 1000; // CACHE_TTL.DEFILLAMA_DATA

const pool = (over: Partial<DefiLlamaPool> = {}): DefiLlamaPool => ({
  pool: 'Ethereum:0xaaa',
  chain: 'Ethereum',
  project: 'uniswap-v3',
  symbol: 'USDC/WETH',
  tvlUsd: 1000,
  ...over,
});

const response = (body: unknown, init: { ok?: boolean; status?: number } = {}) => ({
  ok: init.ok ?? true,
  status: init.status ?? 200,
  json: async () => body,
});

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  clearDefiLlamaCache();
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('fetchDefiLlamaPools', () => {
  it('rejects chains DeFi Llama does not cover', async () => {
    await expect(fetchDefiLlamaPools(UNSUPPORTED)).rejects.toThrow(
      `Chain ${UNSUPPORTED} not supported by DeFi Llama`,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('downloads the all-pools list and keeps only this chain and Uniswap V3', async () => {
    fetchMock.mockResolvedValue(
      response({
        data: [
          pool({ pool: 'Ethereum:0x1', tvlUsd: 10 }),
          pool({ pool: 'Ethereum:0x2', project: 'Uniswap-V3', tvlUsd: 20 }),
          pool({ pool: 'Ethereum:0x3', project: 'uniswap', tvlUsd: 30 }),
          pool({ pool: 'Ethereum:0x4', project: 'univ3-legacy', tvlUsd: 40 }),
          pool({ pool: 'Ethereum:0x5', project: 'curve', tvlUsd: 50 }),
          pool({ pool: 'Arbitrum:0x6', chain: 'Arbitrum', tvlUsd: 60 }),
        ],
      }),
    );

    const pools = await fetchDefiLlamaPools(ETHEREUM);

    expect(pools.map((p) => p.pool)).toEqual([
      'Ethereum:0x1',
      'Ethereum:0x2',
      'Ethereum:0x3',
      'Ethereum:0x4',
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://yields.llama.fi/pools');
    expect(init.headers).toEqual({ Accept: 'application/json' });
  });

  it('serves repeat calls from cache and shares one download across chains', async () => {
    fetchMock.mockResolvedValue(
      response({
        data: [pool(), pool({ pool: 'Arbitrum:0xb', chain: 'Arbitrum' })],
      }),
    );

    await fetchDefiLlamaPools(ETHEREUM);
    await fetchDefiLlamaPools(ETHEREUM);
    const arbitrum = await fetchDefiLlamaPools(ARBITRUM);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(arbitrum.map((p) => p.pool)).toEqual(['Arbitrum:0xb']);
  });

  it('refetches once the cache expires', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    fetchMock.mockResolvedValue(response({ data: [pool()] }));

    await fetchDefiLlamaPools(ETHEREUM);
    now.mockReturnValue(1_000_000 + TTL - 1);
    await fetchDefiLlamaPools(ETHEREUM);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    now.mockReturnValue(1_000_000 + TTL);
    await fetchDefiLlamaPools(ETHEREUM);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('throws on a failed upstream response', async () => {
    fetchMock.mockResolvedValue(response({}, { ok: false, status: 503 }));
    await expect(fetchDefiLlamaPools(ETHEREUM)).rejects.toThrow('DeFi Llama API error: 503');
  });

  it('throws on a malformed payload', async () => {
    fetchMock.mockResolvedValue(response({ data: 'not-an-array' }));
    await expect(fetchDefiLlamaPools(ETHEREUM)).rejects.toThrow(
      'Invalid response format from DeFi Llama API',
    );

    fetchMock.mockResolvedValue(response({}));
    await expect(fetchDefiLlamaPools(ETHEREUM)).rejects.toThrow(
      'Invalid response format from DeFi Llama API',
    );
  });
});

describe('fetchDefiLlamaPool', () => {
  it('requests the pool endpoint and returns the first entry', async () => {
    fetchMock.mockResolvedValue(response({ data: [pool({ pool: 'ethereum:0xabc', tvlUsd: 42 })] }));

    const result = await fetchDefiLlamaPool('ethereum:0xabc');

    expect(result.tvlUsd).toBe(42);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.llama.fi/pool/ethereum:0xabc');
    expect(init.headers).toEqual({ Accept: 'application/json' });
  });

  it('serves a repeat lookup from cache', async () => {
    fetchMock.mockResolvedValue(response({ data: [pool()] }));
    await fetchDefiLlamaPool('ethereum:0xabc');
    await fetchDefiLlamaPool('ethereum:0xabc');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('throws when the pool is missing', async () => {
    fetchMock.mockResolvedValue(response({ data: [] }));
    await expect(fetchDefiLlamaPool('ethereum:0xdead')).rejects.toThrow(
      'Pool ethereum:0xdead not found in DeFi Llama',
    );
  });

  it('throws on a failed upstream response', async () => {
    fetchMock.mockResolvedValue(response({}, { ok: false, status: 500 }));
    await expect(fetchDefiLlamaPool('ethereum:0xabc')).rejects.toThrow('DeFi Llama API error: 500');
  });
});

describe('getPoolMetrics', () => {
  it('looks the pool up by lowercased chain slug and address', async () => {
    fetchMock.mockResolvedValue(
      response({
        data: [
          pool({
            tvlUsd: 500,
            volumeUsd1d: 10,
            volumeUsd7d: 70,
            apy: 0.2,
            apyBase: 0.15,
          }),
        ],
      }),
    );

    const metrics = await getPoolMetrics(ETHEREUM, '0xABC');

    expect(fetchMock.mock.calls[0][0]).toBe('https://api.llama.fi/pool/ethereum:0xabc');
    expect(metrics).toEqual({
      tvlUsd: 500,
      volumeUsd1d: 10,
      volumeUsd7d: 70,
      apy: 0.2,
      apyBase: 0.15,
    });
  });

  it('falls back to the all-pools list when the pool endpoint fails', async () => {
    fetchMock
      .mockResolvedValueOnce(response({}, { ok: false, status: 404 }))
      .mockResolvedValueOnce(
        response({ data: [pool({ pool: 'Ethereum:0xABC', tvlUsd: 700, apy: 0.3 })] }),
      );

    const metrics = await getPoolMetrics(ETHEREUM, '0xabc');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(metrics.tvlUsd).toBe(700);
    expect(metrics.apy).toBe(0.3);
  });

  it('throws when the pool is in neither source', async () => {
    fetchMock
      .mockResolvedValueOnce(response({}, { ok: false, status: 404 }))
      .mockResolvedValueOnce(response({ data: [pool({ pool: 'Ethereum:0xother' })] }));

    await expect(getPoolMetrics(ETHEREUM, '0xABC')).rejects.toThrow(
      'Pool 0xABC not found in DeFi Llama data',
    );
  });

  it('rejects unsupported chains', async () => {
    await expect(getPoolMetrics(UNSUPPORTED, '0xabc')).rejects.toThrow(
      `Chain ${UNSUPPORTED} not supported by DeFi Llama`,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('getTopPoolsByTVL', () => {
  it('sorts by TVL descending and applies the limit', async () => {
    fetchMock.mockResolvedValue(
      response({
        data: [
          pool({ pool: 'Ethereum:0x1', tvlUsd: 100 }),
          pool({ pool: 'Ethereum:0x2', tvlUsd: 300 }),
          pool({ pool: 'Ethereum:0x3', tvlUsd: 200 }),
        ],
      }),
    );

    const top = await getTopPoolsByTVL(ETHEREUM, 2);

    expect(top.map((p) => p.pool)).toEqual(['Ethereum:0x2', 'Ethereum:0x3']);
  });

  it('returns at most ten pools by default', async () => {
    const data = Array.from({ length: 12 }, (_, i) =>
      pool({ pool: `Ethereum:0x${i}`, tvlUsd: i * 10 }),
    );
    fetchMock.mockResolvedValue(response({ data }));

    const top = await getTopPoolsByTVL(ETHEREUM);

    expect(top).toHaveLength(10);
    expect(top.map((p) => p.tvlUsd)).toEqual([110, 100, 90, 80, 70, 60, 50, 40, 30, 20]);
  });
});

describe('calculateEstimatedAPR', () => {
  it('annualises one day of fees over the pool TVL', () => {
    // 1,000,000 volume * 0.30% = 3,000 fees / 10,000,000 TVL * 365
    expect(calculateEstimatedAPR(1_000_000, 10_000_000, 3000)).toBeCloseTo(0.1095, 10);
  });

  it('returns 0 for an empty pool', () => {
    expect(calculateEstimatedAPR(1_000_000, 0, 3000)).toBe(0);
  });

  it('scales with volume and with the fee tier', () => {
    const base = calculateEstimatedAPR(1_000_000, 10_000_000, 500);
    expect(calculateEstimatedAPR(2_000_000, 10_000_000, 500)).toBeCloseTo(base * 2, 10);
    expect(calculateEstimatedAPR(1_000_000, 10_000_000, 3000)).toBeGreaterThan(base);
  });
});

describe('clearDefiLlamaCache', () => {
  it('forces a fresh download', async () => {
    fetchMock.mockResolvedValue(response({ data: [pool()] }));

    await fetchDefiLlamaPools(ETHEREUM);
    clearDefiLlamaCache();
    await fetchDefiLlamaPools(ETHEREUM);

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
