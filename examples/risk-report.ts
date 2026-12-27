/**
 * @ticklab/sdk — example 2: full risk report.
 *
 * Runs a backtest and pipes its equity curve into the risk analytics endpoint
 * to produce VaR, CVaR, Sharpe, Sortino, max drawdown, and Calmar.
 *
 *     npx tsx examples/risk-report.ts
 */

import { TicklabClient } from '../packages/sdk/src/index.js';

const baseUrl = process.env.TICKLAB_BASE_URL ?? 'https://univ3-strategy-lab-psi.vercel.app';
const client = new TicklabClient({ baseUrl });

async function main(): Promise<void> {
  console.log(`→ Running backtest on USDC/WETH 0.05% (30d, $10k)`);

  const backtest = await client.backtests.run({
    poolAddress: '0x88e6a0c2ddd26feeb64f039a2c4122fcb7f78a72',
    chainId: 1,
    lowerPrice: 0.0003,
    upperPrice: 0.00037,
    depositAmount: 10_000,
    depositToken: 'usd',
    feeTier: 500,
    days: 30,
  });

  // The risk endpoint takes { timestamp, lpValue } points. In a real
  // integration, swap in equity points from your own telemetry source.
  const equityCurve = backtest.results.equityCurve.map((p) => ({
    timestamp: p.timestamp,
    lpValue: p.lpValue,
  }));

  console.log(`→ Computing risk report over ${equityCurve.length} points`);

  const report = await client.risk.compute({
    equityCurve,
    riskFreeRate: 0.04, // 4% annualised
    annualizationFactor: 365, // crypto trades every day
  });

  const pct = (x: number | null | undefined): string =>
    x == null ? 'n/a' : `${(x * 100).toFixed(2)}%`;

  console.log('\n— Risk Report —');
  console.log(`Annualised return:         ${pct(report.annualizedReturn)}`);
  console.log(`Annualised volatility:     ${pct(report.annualizedVolatility)}`);
  console.log(`Sharpe ratio:              ${report.sharpeRatio.toFixed(2)}`);
  console.log(`Sortino ratio:             ${report.sortinoRatio.toFixed(2)}`);
  console.log(`Calmar ratio:              ${report.calmarRatio.toFixed(2)}`);
  console.log(`Max drawdown:              ${pct(report.maxDrawdown)}`);
  console.log(`VaR 95%:                   ${pct(report.valueAtRisk95)}`);
  console.log(`CVaR 95%:                  ${pct(report.conditionalVaR95)}`);
  console.log(`Ulcer index:               ${report.ulcerIndex.toFixed(4)}`);
  console.log(`Burke ratio:               ${report.burkeRatio.toFixed(2)}`);
  console.log(`Sample size:               ${report.sampleSize}`);
  console.log(`requestId:                 ${report.requestId}`);
}

main().catch((err) => {
  console.error('Failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
