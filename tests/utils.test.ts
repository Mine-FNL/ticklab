import { describe, it, expect } from 'vitest';

import {
  cn,
  formatNumber,
  formatPercent,
  formatCurrency,
  shortenAddress,
  sleep,
} from '../lib/utils';

describe('cn', () => {
  it('joins class names and drops falsy values', () => {
    expect(cn('a', false && 'b', 'c')).toBe('a c');
  });

  it('lets a later tailwind utility win over an earlier one', () => {
    expect(cn('p-2', 'p-4')).toBe('p-4');
  });
});

describe('formatNumber', () => {
  it('returns a dash for missing or non-numeric input', () => {
    expect(formatNumber(undefined)).toBe('-');
    expect(formatNumber(null as unknown as number)).toBe('-');
    expect(formatNumber('abc')).toBe('-');
  });

  it('formats with four decimals by default', () => {
    expect(formatNumber(1234.56789)).toBe('1234.5679');
  });

  it('honours decimals, prefix and suffix', () => {
    expect(formatNumber(5, { decimals: 0, prefix: '$', suffix: ' USD' })).toBe('$5 USD');
  });

  it('parses numeric strings', () => {
    expect(formatNumber('12.5', { decimals: 1 })).toBe('12.5');
  });

  it('compacts thousands and millions', () => {
    expect(formatNumber(2500, { compact: true, decimals: 1 })).toBe('2.5K');
    expect(formatNumber(1_500_000, { compact: true, decimals: 1 })).toBe('1.5M');
  });
});

describe('formatPercent', () => {
  it('returns a dash for missing or non-numeric input', () => {
    expect(formatPercent(undefined)).toBe('-');
    expect(formatPercent('nope')).toBe('-');
  });

  it('signs positives and keeps the minus on negatives', () => {
    expect(formatPercent(0.1234)).toBe('+12.34%');
    expect(formatPercent(-0.05)).toBe('-5.00%');
  });

  it('honours the decimals argument', () => {
    expect(formatPercent(0.5, 0)).toBe('+50%');
  });
});

describe('formatCurrency', () => {
  it('returns a dash for missing or non-numeric input', () => {
    expect(formatCurrency(undefined)).toBe('-');
    expect(formatCurrency('abc')).toBe('-');
  });

  it('formats USD with two decimals by default', () => {
    expect(formatCurrency(1234.5)).toBe('$1,234.50');
  });

  it('honours the decimals argument', () => {
    expect(formatCurrency(1234.4, 'USD', 0)).toBe('$1,234');
  });

  it('supports other currencies', () => {
    const out = formatCurrency(10, 'EUR');
    expect(out).toContain('10.00');
    expect(out).toContain('€');
  });
});

describe('shortenAddress', () => {
  const addr = '0x1234567890abcdef1234567890abcdef12345678';

  it('returns an empty string for falsy input', () => {
    expect(shortenAddress('')).toBe('');
  });

  it('keeps the 0x prefix plus chars on both ends', () => {
    expect(shortenAddress(addr)).toBe('0x1234...5678');
    expect(shortenAddress(addr, 6)).toBe('0x123456...345678');
  });
});

describe('sleep', () => {
  it('resolves after the delay', async () => {
    await expect(sleep(1)).resolves.toBeUndefined();
  });
});
