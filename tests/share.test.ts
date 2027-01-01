import { describe, it, expect, vi, afterEach } from 'vitest';
import type { SavedStrategy, Pool } from '../types';
import {
  encodeStrategyToURL,
  encodeStrategyParams,
  decodeStrategyFromURL,
  decodeStrategyFromString,
  copyStrategyToClipboard,
  shareStrategy,
  generateStrategyQRData,
  updateBrowserURL,
  clearStrategyURL,
  hasStrategyParams,
  compressStrategy,
  decompressStrategy,
  generateShortLink,
} from '../lib/share';

const token0 = {
  chainId: 1,
  address: '0x0000000000000000000000000000000000000001',
  symbol: 'USDC',
  name: 'USD Coin',
  decimals: 6,
};

const token1 = {
  chainId: 1,
  address: '0x0000000000000000000000000000000000000002',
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

const strategy: SavedStrategy = {
  id: 's1',
  name: 'alpha',
  pool: {
    address: '0xpool',
    chainId: 1,
    token0,
    token1,
    fee: 3000,
  },
  depositAmount: '1000',
  depositToken: 'usd',
  lowerTick: -100,
  upperTick: 100,
  horizonDays: 30,
  rebalanceMode: 'periodic',
  gasCostGwei: 20,
  createdAt: '2030-01-01T00:00:00.000Z',
};

const params = {
  depositAmount: '1000',
  depositToken: 'usd' as const,
  lowerTick: -100,
  upperTick: 100,
  lowerPrice: 0,
  upperPrice: 0,
  horizonDays: 30,
  rebalanceMode: 'periodic' as const,
  gasCostGwei: 20,
  volumeScenario: 'base' as const,
};

function stubWindow(overrides: { origin?: string; pathname?: string; search?: string } = {}) {
  const location = {
    origin: overrides.origin ?? 'https://app.test',
    pathname: overrides.pathname ?? '/strategy',
    search: overrides.search ?? '',
  };
  const replaceState = vi.fn();
  const win = { location, history: { replaceState } };
  vi.stubGlobal('window', win);
  return { win, location, replaceState };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('encodeStrategyToURL', () => {
  it('throws when called without a browser window', () => {
    expect(() => encodeStrategyToURL(strategy)).toThrow(
      'encodeStrategyToURL must be called in browser context'
    );
  });

  it('produces the exact short-key URL without a name', () => {
    stubWindow({ origin: 'https://app.test' });
    expect(encodeStrategyToURL({ ...strategy, name: '' })).toBe(
      'https://app.test/strategy?c=1&p=0xpool&l=-100&u=100&a=1000&t=usd&h=30&r=periodic&g=20'
    );
  });

  it('appends the name param when a name is present', () => {
    stubWindow();
    expect(encodeStrategyToURL({ ...strategy, name: 'beta' })).toBe(
      'https://app.test/strategy?c=1&p=0xpool&l=-100&u=100&a=1000&t=usd&h=30&r=periodic&g=20&n=beta'
    );
  });

  it('round-trips a name containing spaces through decoding', () => {
    stubWindow();
    const url = encodeStrategyToURL({ ...strategy, name: 'My Strategy' });
    // encodeURIComponent + URLSearchParams double-encodes the space
    expect(url).toContain('&n=My%2520Strategy');
    expect(decodeStrategyFromString(url)?.name).toBe('My Strategy');
  });
});

describe('encodeStrategyParams', () => {
  it('throws without a browser window', () => {
    expect(() => encodeStrategyParams(params, pool)).toThrow(
      'encodeStrategyParams must be called in browser context'
    );
  });

  it('serialises the params in the fixed key order', () => {
    stubWindow();
    expect(encodeStrategyParams(params, pool)).toBe(
      'c=1&p=0xpool&l=-100&u=100&a=1000&t=usd&h=30&r=periodic&g=20'
    );
  });
});

describe('decodeStrategyFromURL', () => {
  it('returns null when window is unavailable', () => {
    expect(decodeStrategyFromURL()).toBeNull();
  });

  it('returns null when there is no search string', () => {
    stubWindow({ search: '' });
    expect(decodeStrategyFromURL()).toBeNull();
  });

  it('decodes long-form parameters', () => {
    stubWindow({
      search:
        '?chain=1&pool=0xpool&lower=-887220&upper=887220&amount=500&token=token1&horizon=90&rebalance=threshold&gas=15&name=foo',
    });
    expect(decodeStrategyFromURL()).toEqual({
      chainId: 1,
      poolAddress: '0xpool',
      lowerTick: -887220,
      upperTick: 887220,
      depositAmount: '500',
      depositToken: 'token1',
      horizonDays: 90,
      rebalanceMode: 'threshold',
      gasCostGwei: 15,
      name: 'foo',
    });
  });

  it('decodes short-form parameters and applies defaults', () => {
    stubWindow({ search: '?c=42161&p=0xabc&l=0&u=100&a=250&t=token0' });
    expect(decodeStrategyFromURL()).toEqual({
      chainId: 42161,
      poolAddress: '0xabc',
      lowerTick: 0,
      upperTick: 100,
      depositAmount: '250',
      depositToken: 'token0',
      horizonDays: 30,
      rebalanceMode: 'none',
      gasCostGwei: 20,
      name: undefined,
    });
  });

  it('prefers the long key when both are present', () => {
    stubWindow({ search: '?pool=0xlong&p=0xshort&c=1&l=0&u=1&a=1&t=usd' });
    expect(decodeStrategyFromURL()?.poolAddress).toBe('0xlong');
  });

  it('returns null when a required param is missing', () => {
    stubWindow({ search: '?c=1&p=0xpool&l=0&u=1&t=usd' }); // amount missing
    expect(decodeStrategyFromURL()).toBeNull();
    stubWindow({ search: '?p=0xpool&l=0&u=1&a=1&t=usd' }); // chain missing
    expect(decodeStrategyFromURL()).toBeNull();
  });

  it('returns null for an invalid deposit token', () => {
    stubWindow({ search: '?c=1&p=0xpool&l=0&u=1&a=1&t=eth' });
    expect(decodeStrategyFromURL()).toBeNull();
    stubWindow({ search: '?c=1&p=0xpool&l=0&u=1&a=1' }); // token missing
    expect(decodeStrategyFromURL()).toBeNull();
  });

  it('decodes an encoded name', () => {
    stubWindow({ search: '?c=1&p=0xpool&l=0&u=1&a=1&t=usd&name=My%20Strategy' });
    expect(decodeStrategyFromURL()?.name).toBe('My Strategy');
  });
});

describe('decodeStrategyFromString', () => {
  it('decodes a URL string with short params', () => {
    const decoded = decodeStrategyFromString(
      'https://app.test/strategy?c=1&p=0xpool&l=-100&u=100&a=1000&t=usd&h=30&r=periodic&g=20'
    );
    expect(decoded).toEqual({
      chainId: 1,
      poolAddress: '0xpool',
      lowerTick: -100,
      upperTick: 100,
      depositAmount: '1000',
      depositToken: 'usd',
      horizonDays: 30,
      rebalanceMode: 'periodic',
      gasCostGwei: 20,
      name: undefined,
    });
  });

  it('decodes a URL string with long params', () => {
    const decoded = decodeStrategyFromString(
      'https://app.test/strategy?chain=8453&pool=0xbase&lower=0&upper=500&amount=42&token=token1&horizon=7&rebalance=threshold&gas=5&name=hello%20world'
    );
    expect(decoded).toMatchObject({
      chainId: 8453,
      poolAddress: '0xbase',
      lowerTick: 0,
      upperTick: 500,
      depositAmount: '42',
      depositToken: 'token1',
      horizonDays: 7,
      rebalanceMode: 'threshold',
      gasCostGwei: 5,
      name: 'hello world',
    });
  });

  it('falls back to default horizon and gas when values are zero/absent', () => {
    const decoded = decodeStrategyFromString(
      'https://app.test/strategy?c=1&p=0xpool&l=0&u=1&a=1&t=usd&h=0&g=0'
    );
    expect(decoded?.horizonDays).toBe(30);
    expect(decoded?.gasCostGwei).toBe(20);
    expect(decoded?.rebalanceMode).toBe('none');
  });

  it('returns null for missing required params without logging', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(decodeStrategyFromString('https://app.test/strategy?c=1&t=usd')).toBeNull();
    expect(err).not.toHaveBeenCalled();
  });

  it('returns null for an invalid token', () => {
    expect(
      decodeStrategyFromString('https://app.test/strategy?c=1&p=0x&l=0&u=1&a=1&t=bad')
    ).toBeNull();
  });

  it('returns null and logs for a malformed URL', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(decodeStrategyFromString('not a url')).toBeNull();
    expect(err).toHaveBeenCalledTimes(1);
    expect(err.mock.calls[0][0]).toBe('Failed to decode strategy from URL:');
  });
});

describe('copyStrategyToClipboard', () => {
  it('writes the encoded URL to the clipboard', async () => {
    stubWindow();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });

    await copyStrategyToClipboard(strategy);

    expect(writeText).toHaveBeenCalledWith(
      'https://app.test/strategy?c=1&p=0xpool&l=-100&u=100&a=1000&t=usd&h=30&r=periodic&g=20&n=alpha'
    );
  });

  it('rethrows a friendly error and logs when clipboard write fails', async () => {
    stubWindow();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    vi.stubGlobal('navigator', { clipboard: { writeText } });

    await expect(copyStrategyToClipboard(strategy)).rejects.toThrow(
      'Failed to copy strategy URL to clipboard'
    );
    expect(err).toHaveBeenCalledTimes(1);
  });
});

describe('shareStrategy', () => {
  it('uses navigator.share when available', async () => {
    stubWindow();
    const share = vi.fn().mockResolvedValue(undefined);
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { share, clipboard: { writeText } });

    await shareStrategy({ ...strategy, name: 'alpha' });

    expect(share).toHaveBeenCalledWith({
      title: 'UniV3 Strategy: alpha',
      text: 'Check out this Uniswap V3 LP strategy: USDC/WETH',
      url: 'https://app.test/strategy?c=1&p=0xpool&l=-100&u=100&a=1000&t=usd&h=30&r=periodic&g=20&n=alpha',
    });
    expect(writeText).not.toHaveBeenCalled();
  });

  it('falls back to "LP Position" in the title when the strategy has no name', async () => {
    stubWindow();
    const share = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { share, clipboard: { writeText: vi.fn() } });

    await shareStrategy({ ...strategy, name: '' });

    expect(share.mock.calls[0][0].title).toBe('UniV3 Strategy: LP Position');
  });

  it('falls back to the clipboard when navigator.share rejects', async () => {
    stubWindow();
    const share = vi.fn().mockRejectedValue(new Error('cancelled'));
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { share, clipboard: { writeText } });

    await shareStrategy(strategy);

    expect(share).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith(
      'https://app.test/strategy?c=1&p=0xpool&l=-100&u=100&a=1000&t=usd&h=30&r=periodic&g=20&n=alpha'
    );
  });

  it('falls back to the clipboard when navigator.share is unavailable', async () => {
    stubWindow();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });

    await shareStrategy(strategy);

    expect(writeText).toHaveBeenCalledTimes(1);
  });
});

describe('generateStrategyQRData', () => {
  it('returns the same URL as encodeStrategyToURL', () => {
    stubWindow();
    expect(generateStrategyQRData(strategy)).toBe(encodeStrategyToURL(strategy));
  });
});

describe('updateBrowserURL / clearStrategyURL / hasStrategyParams', () => {
  it('updateBrowserURL is a no-op without window', () => {
    expect(() => updateBrowserURL(params, pool)).not.toThrow();
  });

  it('updateBrowserURL replaces state with pathname and encoded params', () => {
    const { replaceState } = stubWindow({ pathname: '/strategy' });
    updateBrowserURL(params, pool);
    expect(replaceState).toHaveBeenCalledWith(
      {},
      '',
      '/strategy?c=1&p=0xpool&l=-100&u=100&a=1000&t=usd&h=30&r=periodic&g=20'
    );
  });

  it('clearStrategyURL is a no-op without window', () => {
    expect(() => clearStrategyURL()).not.toThrow();
  });

  it('clearStrategyURL replaces state with the bare pathname', () => {
    const { replaceState } = stubWindow({ pathname: '/strategy' });
    clearStrategyURL();
    expect(replaceState).toHaveBeenCalledWith({}, '', '/strategy');
  });

  it('hasStrategyParams is false without window', () => {
    expect(hasStrategyParams()).toBe(false);
  });

  it('hasStrategyParams detects long and short chain params', () => {
    stubWindow({ search: '?c=1' });
    expect(hasStrategyParams()).toBe(true);
    stubWindow({ search: '?chain=1' });
    expect(hasStrategyParams()).toBe(true);
    stubWindow({ search: '?foo=1' });
    expect(hasStrategyParams()).toBe(false);
    stubWindow({ search: '' });
    expect(hasStrategyParams()).toBe(false);
  });
});

describe('compressStrategy / decompressStrategy', () => {
  it('base64-encodes the compact JSON payload', () => {
    const expectedJson = JSON.stringify({
      c: 1,
      p: '0xpool',
      l: -100,
      u: 100,
      a: '1000',
      t: 'usd',
      h: 30,
      r: 'periodic',
      g: 20,
      n: 'My Strategy',
    });
    const expected = Buffer.from(expectedJson, 'utf8').toString('base64');
    expect(compressStrategy({ ...strategy, name: 'My Strategy' })).toBe(expected);
  });

  it('round-trips through decompressStrategy', () => {
    const compressed = compressStrategy({ ...strategy, name: 'My Strategy' });
    expect(decompressStrategy(compressed)).toEqual({
      chainId: 1,
      poolAddress: '0xpool',
      lowerTick: -100,
      upperTick: 100,
      depositAmount: '1000',
      depositToken: 'usd',
      horizonDays: 30,
      rebalanceMode: 'periodic',
      gasCostGwei: 20,
      name: 'My Strategy',
    });
  });

  it('omits an empty name from the payload', () => {
    const compressed = compressStrategy({ ...strategy, name: undefined as unknown as string });
    expect(decompressStrategy(compressed)?.name).toBeUndefined();
  });

  it('returns null and logs for invalid base64', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(decompressStrategy('!!!not-base64!!!')).toBeNull();
    expect(err).toHaveBeenCalledTimes(1);
  });

  it('returns null and logs for valid base64 that is not JSON', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const notJson = Buffer.from('not json', 'utf8').toString('base64');
    expect(decompressStrategy(notJson)).toBeNull();
    expect(err).toHaveBeenCalledTimes(1);
  });
});

describe('generateShortLink', () => {
  it('throws without a browser window', () => {
    expect(() => generateShortLink(strategy)).toThrow(
      'generateShortLink must be called in browser context'
    );
  });

  it('returns origin plus /s/ plus the compressed payload', () => {
    stubWindow({ origin: 'https://app.test' });
    const compressed = compressStrategy(strategy);
    expect(generateShortLink(strategy)).toBe(`https://app.test/s/${compressed}`);
  });
});
