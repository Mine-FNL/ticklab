/**
 * Unit tests for lib/wallet/config — wagmi/RainbowKit config construction
 * (mocked, no wallet connection) and the chain metadata helpers.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const getDefaultConfigMock = vi.hoisted(() =>
  vi.fn((args: Record<string, unknown>) => ({ __fromMock: true, ...args })),
);

vi.mock('@rainbow-me/rainbowkit', () => ({
  getDefaultConfig: getDefaultConfigMock,
}));

vi.mock('wagmi/chains', () => ({
  mainnet: { id: 1, name: 'mainnet' },
  arbitrum: { id: 42161, name: 'arbitrum' },
  base: { id: 8453, name: 'base' },
  optimism: { id: 10, name: 'optimism' },
  polygon: { id: 137, name: 'polygon' },
}));

function setWalletConnectEnv(primary: string | undefined, legacy: string | undefined): void {
  vi.stubEnv('NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID', primary as any);
  vi.stubEnv('NEXT_PUBLIC_WALLET_CONNECT_PROJECT_ID', legacy as any);
}

async function loadConfigModule() {
  vi.resetModules();
  return import('../lib/wallet/config');
}

beforeEach(() => {
  getDefaultConfigMock.mockClear();
  vi.unstubAllEnvs();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('config construction (getDefaultConfig)', () => {
  it('uses the fallback projectId, appName Ticklab, five chains and ssr mode', async () => {
    setWalletConnectEnv(undefined, undefined);
    const mod = await loadConfigModule();

    expect(getDefaultConfigMock).toHaveBeenCalledTimes(1);
    const args = getDefaultConfigMock.mock.calls[0][0] as any;
    expect(args.appName).toBe('Ticklab');
    expect(args.projectId).toBe('YOUR_PROJECT_ID');
    expect(args.ssr).toBe(true);
    expect((args.chains as Array<{ id: number }>).map((c) => c.id)).toEqual([
      1, 42161, 8453, 10, 137,
    ]);

    // The exported config is exactly what getDefaultConfig produced.
    expect(mod.config).toMatchObject({
      __fromMock: true,
      appName: 'Ticklab',
      projectId: 'YOUR_PROJECT_ID',
      ssr: true,
    });
  });

  it('reads NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID when set', async () => {
    setWalletConnectEnv('primary-id', undefined);
    const mod = await loadConfigModule();
    expect(getDefaultConfigMock.mock.calls[0][0]).toMatchObject({ projectId: 'primary-id' });
    expect((mod.config as any).projectId).toBe('primary-id');
  });

  it('falls back to the legacy NEXT_PUBLIC_WALLET_CONNECT_PROJECT_ID alias', async () => {
    setWalletConnectEnv(undefined, 'legacy-id');
    const mod = await loadConfigModule();
    expect(getDefaultConfigMock.mock.calls[0][0]).toMatchObject({ projectId: 'legacy-id' });
    expect((mod.config as any).projectId).toBe('legacy-id');
  });

  it('prefers the primary env var over the legacy alias', async () => {
    setWalletConnectEnv('primary-id', 'legacy-id');
    await loadConfigModule();
    expect(getDefaultConfigMock.mock.calls[0][0]).toMatchObject({ projectId: 'primary-id' });
  });

  it('treats an empty primary env var as missing', async () => {
    setWalletConnectEnv('', 'legacy-id');
    await loadConfigModule();
    expect(getDefaultConfigMock.mock.calls[0][0]).toMatchObject({ projectId: 'legacy-id' });
  });
});

describe('chain helpers', () => {
  it('SUPPORTED_CHAIN_IDS contains the five chains in declaration order', async () => {
    const mod = await loadConfigModule();
    expect(mod.SUPPORTED_CHAIN_IDS).toEqual([1, 42161, 8453, 10, 137]);
  });

  it('isSupportedChain accepts exactly the supported ids', async () => {
    const { isSupportedChain } = await loadConfigModule();
    for (const id of [1, 42161, 8453, 10, 137]) {
      expect(isSupportedChain(id)).toBe(true);
    }
    for (const id of [56, 999, 0, -1, Number.NaN]) {
      expect(isSupportedChain(id)).toBe(false);
    }
  });

  it('getChainName maps the five chains and defaults to "Unknown"', async () => {
    const { getChainName } = await loadConfigModule();
    expect(getChainName(1)).toBe('Ethereum');
    expect(getChainName(42161)).toBe('Arbitrum');
    expect(getChainName(8453)).toBe('Base');
    expect(getChainName(10)).toBe('Optimism');
    expect(getChainName(137)).toBe('Polygon');
    expect(getChainName(56)).toBe('Unknown');
    expect(getChainName(999)).toBe('Unknown');
  });

  it('getChainCurrency returns MATIC on Polygon and ETH elsewhere', async () => {
    const { getChainCurrency } = await loadConfigModule();
    expect(getChainCurrency(137)).toBe('MATIC');
    expect(getChainCurrency(1)).toBe('ETH');
    expect(getChainCurrency(42161)).toBe('ETH');
    expect(getChainCurrency(8453)).toBe('ETH');
    expect(getChainCurrency(10)).toBe('ETH');
    // Unknown chains fall back to ETH.
    expect(getChainCurrency(999)).toBe('ETH');
  });
});
