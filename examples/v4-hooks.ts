/**
 * @ticklab/sdk — example 3: V4 hook discovery + LP-score ranking.
 *
 * Walks the V4 hook discovery endpoint and prints the top 5 hooks by LP score.
 *
 *     npx tsx examples/v4-hooks.ts
 */

import { TicklabClient } from '../packages/sdk/src/index.js';

const baseUrl = process.env.TICKLAB_BASE_URL ?? 'https://univ3-strategy-lab-psi.vercel.app';
const client = new TicklabClient({ baseUrl });

async function main(): Promise<void> {
  console.log(`→ Discovering V4 hooks on Ethereum`);

  const res = await client.v4.hooks.discover({ chainId: 1 });

  const ranked = [...res.hooks]
    .sort((a, b) => (b.score?.score ?? 0) - (a.score?.score ?? 0))
    .slice(0, 5);

  console.log(`\n— Top ${ranked.length} of ${res.count} hooks by LP score —\n`);
  console.log(['Hook', 'Category', 'Address', 'Score'].map((s) => s.padEnd(24)).join(''));
  console.log('-'.repeat(96));
  for (const h of ranked) {
    console.log(
      [
        h.name.padEnd(24),
        h.category.padEnd(24),
        h.address.padEnd(24),
        (h.score?.score ?? 0).toFixed(2),
      ].join(''),
    );
  }
  console.log(`\nrequestId: ${res.requestId}`);
}

main().catch((err) => {
  console.error('Failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
