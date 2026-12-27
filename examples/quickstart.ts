/**
 * @ticklab/sdk — example 1: quickstart.
 *
 * Backtests a single concentrated-liquidity range on the USDC/WETH 0.05% pool
 * over a 30-day window. Run with:
 *
 *     npx tsx examples/quickstart.ts
 *
 * The SDK is imported from packages/sdk/src because @ticklab/sdk is not
 * published to npm yet.
 *
 * Default baseUrl points at the live demo; override with $TICKLAB_BASE_URL to
 * point at localhost:3000 during development.
 */

import { TicklabClient } from '../packages/sdk/src/index.js';

const baseUrl = process.env.TICKLAB_BASE_URL ?? 'https://univ3-strategy-lab-psi.vercel.app';
const client = new TicklabClient({ baseUrl });

async function main(): Promise<void> {
  console.log(`→ POST ${baseUrl}/api/backtests`);

  const result = await client.backtests.run({
    poolAddress: '0x88e6a0c2ddd26feeb64f039a2c4122fcb7f78a72', // USDC/WETH 0.05%
    chainId: 1,
    // Prices are token1/token0 — for this pool, WETH per USDC.
    lowerPrice: 0.0003,
    upperPrice: 0.00037,
    depositAmount: 10_000,
    depositToken: 'usd',
    feeTier: 500,
    days: 30,
    // Set useRealData: true to score against DeFi Llama volume + CoinGecko
    // prices instead of the default synthetic path.
  });

  const r = result.results;
  console.log('\n— Result —');
  console.log(`totalReturn:    ${(r.totalReturn * 100).toFixed(2)}%`);
  console.log(`hodlReturn:     ${(r.hodlReturn * 100).toFixed(2)}%`);
  console.log(`totalFees:      $${r.totalFees.toFixed(2)}`);
  console.log(`timeInRange:    ${(r.timeInRange * 100).toFixed(1)}%`);
  console.log(`periodsOOR:     ${r.periodsOutOfRange}`);
  console.log(`backtestId:     ${result.backtestId}`);
  console.log(`useRealData:    ${result.useRealData}`);
  console.log(`requestId:      ${result.requestId}`);
}

main().catch((err) => {
  console.error('Failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
