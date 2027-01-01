[![Hero](./marketing/hero-banner.png)](https://univ3-strategy-lab-psi.vercel.app)

# Ticklab

**Backtest and risk-analyse Uniswap V3 concentrated-liquidity LP strategies against real market data — no API keys, no signup, no paid tier.**

[![CI](https://github.com/Mine-FNL/ticklab/actions/workflows/ci.yml/badge.svg)](https://github.com/Mine-FNL/ticklab/actions/workflows/ci.yml)
[![E2E](https://github.com/Mine-FNL/ticklab/actions/workflows/e2e.yml/badge.svg)](https://github.com/Mine-FNL/ticklab/actions/workflows/e2e.yml)
[![TypeScript](https://img.shields.io/badge/typescript-strict-blue)](./tsconfig.json)
[![Node](https://img.shields.io/badge/node-20%2B-339933)](./package.json)
[![License](https://img.shields.io/badge/license-MIT-yellow)](./LICENSE)
[![North-Star](https://img.shields.io/badge/north_star-1.55pp_median_err_2026--09--17-ff007a)](./docs/NORTH_STAR_REPORT.md)
[![Release](https://img.shields.io/github/v/release/Mine-FNL/ticklab)](https://github.com/Mine-FNL/ticklab/releases/latest)
[![Docs](https://img.shields.io/badge/docs-site-blue)](https://mine-fnl.github.io/ticklab/)

**Live demo → [univ3-strategy-lab-psi.vercel.app](https://univ3-strategy-lab-psi.vercel.app)**

```bash
git clone https://github.com/Mine-FNL/ticklab.git && cd ticklab
npm install
npm run dev        # → http://localhost:3000
```

> ⭐ **Star this repo** if Ticklab is useful — [github.com/Mine-FNL/ticklab](https://github.com/Mine-FNL/ticklab).
> Stars are how other people find it.

---

## What it does

Ticklab is a simulator and analytics workbench for Uniswap V3 concentrated-liquidity
positions. It backtests a strategy against historical market data, scores it with
institutional risk metrics, and — unusually for this category — measures how far its
own projections land from a ground-truth LP P&L replay.

- **Backtest** — point-in/point-out historical simulation with P5/P50/P95 bands
- **Risk** — VaR/CVaR at 95 & 99, Sharpe, Sortino, Calmar, max drawdown, Ulcer, Burke
- **Validate** — a harness that replays real pool-days and reports its own error
- **Monitor** — import a wallet and track live positions
- **V4** — hook discovery and recommendation

Everything runs on free public endpoints — no account or key required to use it,
and no paid tier.

## Live demo

**→ [univ3-strategy-lab-psi.vercel.app](https://univ3-strategy-lab-psi.vercel.app)** —
the full simulator, risk analytics, the live `/validation` page, and `/pricing`.

> The older `univ3-strategy-lab.vercel.app` alias sits behind Vercel SSO and redirects
> to a login page. Use the `-psi` URL.

## Quick start

Requires **Node 20+** (CI runs Node 20).

```bash
git clone https://github.com/Mine-FNL/ticklab.git
cd ticklab
npm install
npm run dev                   # http://localhost:3000
```

The rest of the commands:

```bash
npm test                      # unit tests
npm run typecheck             # tsc --noEmit
npm run lint                  # next lint
npm run build                 # production build
npm run validate:northstar    # re-measure simulator accuracy (needs network)
npm run perf:bench            # API latency benchmark (needs a running server)

cd packages/sdk && npm install && npm test    # SDK
cd e2e && npm install && npx playwright install chromium && npm test    # browser E2E
```

## What's verified

Every number below was produced by running the command, not by reading a config.
Measured **2026-12-27** on Node 26.15.1 after a clean `npm ci`:

| Check | Result |
|---|---|
| `npm test` | **314 passed**, 21 files |
| `npm run typecheck` | clean |
| `npm run lint` | 0 errors, 142 warnings (unused symbols) |
| `npm run build` | succeeds — 17 API routes, 15 pages |
| SDK `npm test` | **35 passed**, 6 integration tests skipped |
| E2E `npx playwright test` | **7 passed, 1 skipped** |
| `npm run validate:northstar` | runs end-to-end against live data |

The 6 skipped SDK tests are live-API integration tests, skipped unless
`TICKLAB_TEST_BASE_URL` is set. The 1 skipped E2E test soft-skips when CoinGecko
rate-limits the run — it is not a failure.

## Data sources

No key is required for any of these:

| Source | Used for |
|---|---|
| DeFi Llama | pool TVL, volume, APR |
| CoinGecko | token price history (backtest UI, and `/api/backtests` with `useRealData: true`) |
| Binance | daily OHLC (the validation harness only) |
| Public RPCs | live pool state, wallet positions |

Two optional keys exist and are **off by default**: `COVALENT_API_KEY` (per-swap data
for the harness) and a WalletConnect project id (wallet import).

**How much of this is real data?** The backtest UI always uses real CoinGecko prices and
errors out if it cannot fetch them. `POST /api/backtests`, however, **defaults to a
synthetic price path** — pass `useRealData: true` for DeFi Llama volume + CoinGecko
prices. On that path a token with no CoinGecko ID falls back to a modelled
Brownian-motion path, flagged in the response as `source: 'defillama+modeled'`. Check it
before trusting a result. Forward-looking scenario and Monte Carlo simulations are
synthetic by design.

## Features

- **Backtest engine** — point-in/point-out, with type-7 (numpy-compatible) empirical
  percentile bands; a nonparametric bootstrap supplies the spread estimate when the
  sample is under 30 windows
- **Risk analytics** — VaR 95/99, CVaR 95/99, Sharpe, Sortino, Calmar, max drawdown
  (with peak / trough / recovery index), Ulcer Index, Burke Ratio
- **Portfolio mode** — multi-position aggregation plus mean inter-position Pearson correlation
- **V3 in-range simulator** — token0/token1 rebalance through the LP range
- **Pre-deposit checklist** — 10 red-flag rules with a severity ladder
- **Live monitoring** — import a wallet (RainbowKit), track real positions
- **V4 hooks** — discovery + recommendation engine
- **OpenAPI 3.1** — spec at `/api/openapi.json`, generated from a route inventory
- **Performance baseline** — `npm run perf:bench` measures p50/p95/p99 latency
- **Container** — multi-stage `node:20-alpine` Dockerfile, runs as non-root uid 1001

## Accuracy — measured, not claimed

The simulator is validated against a ground-truth LP P&L replay. The published run
(**2026-09-17**, 18 pools attempted, 15 scored):

```
Median abs error  :  1.55 pp   (30-day cumulative return)
Mean abs error    :  3.31 pp
Max abs error     : 13.16 pp
% within ±20% rel :   0/15
```

Two things to know before relying on this:

1. **These figures are a dated measurement, not a standing property.** The harness scores
   a rolling 30-day window of live data, so re-running it does not reproduce them. A
   re-run on **2026-12-27** measured **4.22 pp median / 10.94 pp mean / 73.15 pp max**,
   with 1 of 15 pools inside ±20% relative error. The pool set reproduced exactly:
   18 attempted, 15 scored, and ENS / SUSHI / PEPE still missing from DeFi Llama.
2. **Relative error is unsolved.** 0/15 within ±20% on the published run. Closing it
   needs per-swap history (The Graph or Covalent GoldRush) — see
   [`docs/NORTH_STAR_REPORT.md`](./docs/NORTH_STAR_REPORT.md) for the full gap analysis.

The repo's own north-star target (80% of pool-days within ±20%) has **not** been reached.

### Honest limitations

- **V3 in-range simulator** uses a stable-base convention that misbehaves on non-stable
  pairs (ETH/USDC works; altcoin/altcoin needs manual ratio config).
- **3 pools skipped** for DeFi Llama coverage gaps: ENS, SUSHI, PEPE.
- **Ground truth is itself an approximation** — daily fees × liquidity share ×
  time-in-range, with a 50/50-style IL model. See the report.

## Architecture

```
Client (Next.js App Router, dark/zinc-900, Uniswap pink)
    │
    ▼
API layer (17 routes) — /api/health · /api/metrics · /api/openapi.json
    │
    ▼
Engines — simulation · backtest · risk · portfolio · V4 hooks
    │
    ▼
Data — DeFi Llama · CoinGecko · Binance OHLC · public RPCs  (free, no keys)
    │
    ▼
Validation harness  →  docs/NORTH_STAR_REPORT.md  (ground-truth LP P&L)
```

## Stack

- **Framework** — Next.js 14 (App Router) · TypeScript 5 strict · Tailwind CSS 3.4
- **UI** — shadcn/ui · Recharts · Zustand · TanStack Query
- **Wallets** — RainbowKit · wagmi · viem 2+
- **Math** — Uniswap V3 core (price/tick/liquidity) · concentrated-LP IL · fee model
- **SDK** — `packages/sdk/` (TypeScript, zero runtime dependencies)
- **Observability** — Prometheus exposition · K8s-friendly `/api/health`

## API surface

17 route handlers; 16 of them are described by the OpenAPI 3.1 spec at
`/api/openapi.json`.

| Route | Purpose |
|-------|---------|
| `GET  /api/health` | Liveness + 3 dependency smoke checks (DeFi Llama, Binance, RPC) |
| `GET  /api/metrics` | Prometheus exposition |
| `GET  /api/openapi.json` | OpenAPI 3.1 spec |
| `POST /api/backtests` | Historical backtest (confidence bands + checklist) |
| `POST /api/backtests/confidence` | P5/P50/P95 confidence bands |
| `POST /api/backtests/checklist` | 10-rule pre-deposit checklist |
| `POST /api/analytics/risk` | Full `RiskReport` from any equity curve |
| `POST /api/simulations` | Forward scenario simulator |
| `GET  /api/pools` · `/api/pools/[address]` | Pool discovery + details |
| `GET  /api/tokens/resolve` | Token resolution (RPC) |
| `GET  /api/wallet/positions` | Live position import |
| `GET  /api/positions/[id]/analytics` | Per-position analytics |
| `GET  /api/v4/pools` · `/api/v4/hooks` · `/api/v4/hooks/recommend` | V4 discovery + recommendation |
| `POST /api/v4/simulate` | V4 simulation |

## SDK

`packages/sdk/` is a standalone TypeScript client — zero runtime dependencies, native
`fetch`, typed errors, retries with jitter, `AbortSignal` on every method.

> **Not yet published to npm.** `npm install @ticklab/sdk` will 404. Build it from the
> repo instead:

```bash
cd packages/sdk && npm install && npm run build
```

See [`packages/sdk/README.md`](./packages/sdk/README.md).

## One-pager

Need the 30-second pitch for a cold email or newsletter?
**[`marketing/one-pager/ticklab-one-pager.pdf`](./marketing/one-pager/ticklab-one-pager.pdf)** —
a single-page PDF with the headline, four KPIs, the validation-harness loop, the per-pool
error chart, and the quickstart. Letter-size, designed to attach as-is.

![One-pager preview](./marketing/one-pager/one-pager-preview.png)

## See it in 2 minutes

**Two flavors** — pick whichever fits the medium.

### Hero clips (4.9–5.8 s each, autoplay-friendly)

Cinematic short clips for social posts, where a punchy beat with sound is what converts.

| # | Title | Beat | Watch |
|---|---|---|---|
| 01 | **The Pain** | Glowing pink projection chart shatters into reality | [MP4](./marketing/videos/hero-clips/01-the-pain.mp4) · [GIF](./marketing/videos/hero-clips/01-the-pain.gif) |
| 02 | **The Magic** | Data streams converge into Ticklab, lock on 1.55 pp | [MP4](./marketing/videos/hero-clips/02-the-magic.mp4) · [GIF](./marketing/videos/hero-clips/02-the-magic.gif) |
| 03 | **The Proof** | Terminal streams, three KPIs highlight at the end | [MP4](./marketing/videos/hero-clips/03-the-proof.mp4) · [GIF](./marketing/videos/hero-clips/03-the-proof.gif) |
| 04 | **The Path** | Five commands type in, browser window reveals with glow | [MP4](./marketing/videos/hero-clips/04-the-path.mp4) · [GIF](./marketing/videos/hero-clips/04-the-path.gif) |

Each MP4 carries synced narration, h264 + AAC (~126 kbps audio), rendered at 1366×768
(16:9). Open [`marketing/videos/hero-clips/index.html`](./marketing/videos/hero-clips/index.html)
to play all four in-page. Text rendered inside the cinematic clips is approximate — use
the explainers below for pixel-perfect type.

### Long-form explainers (25–48 s each, narrated, pixel-perfect)

Full narrated walkthroughs with hand-tuned CSS animations, for in-product embeds, blog
posts, and anywhere legible typography matters.

| # | Title | What it answers | Watch |
|---|---|---|---|
| 01 | **The Pain** | Why is the LP simulator status quo broken? | [MP4](./marketing/videos/01-the-pain.mp4) · [GIF](./marketing/videos/01-the-pain.gif) |
| 02 | **The Magic** | What does the validation harness actually do? | [MP4](./marketing/videos/02-the-magic.mp4) · [GIF](./marketing/videos/02-the-magic.gif) |
| 03 | **The Proof** | Show me it really runs. | [MP4](./marketing/videos/03-the-proof.mp4) · [GIF](./marketing/videos/03-the-proof.gif) |
| 04 | **The Path** | How do I run this on my laptop? | [MP4](./marketing/videos/04-the-path.mp4) · [GIF](./marketing/videos/04-the-path.gif) |

Total runtime: 2 min 20 s. 1600×900, h264 + AAC. Open
[`marketing/videos/index.html`](./marketing/videos/index.html) to play all four in-page.

Source HTML for each video lives in [`marketing/videos/source/`](./marketing/videos/source/).
To re-render:

```bash
cd marketing/videos
python3 narrate.py   # regenerate the 4 narration MP3s
python3 render.py    # record + mux audio + encode MP4 + export GIF
```

Playwright + ffmpeg are open-source.

## Deployment

```bash
docker build -t ticklab .
docker run --rm -p 3000:3000 ticklab
```

Or deploy to Vercel (`vercel.json` pins regions `iad1` and `fra1`). For self-hosted /
systemd / nginx, see [`docs/DEPLOY.md`](./docs/DEPLOY.md).

**Production wiring:**
- K8s liveness → `GET /api/health` (200)
- Alerting → read the `status` field (`ok` | `degraded`)
- Scraping → `GET /api/metrics` (Prometheus)

## Contributing

Open an issue or PR: [github.com/Mine-FNL/ticklab/issues](https://github.com/Mine-FNL/ticklab/issues).
Setup and standards: [`CONTRIBUTING.md`](./CONTRIBUTING.md).

**Security issues:** do not open a public issue — follow [`SECURITY.md`](./SECURITY.md)
(private advisory or `security@ticklab.dev`).

## License

MIT — see [`LICENSE`](./LICENSE).

## ⭐ Star this repo

> If you run LP strategies on Uniswap V3, Ticklab tells you honestly whether the
> simulator agrees with reality.
> If it doesn't help — close the tab.
> If it does — **[star the repo](https://github.com/Mine-FNL/ticklab)** so other people
> find it.

## More from Mine-FNL

Other public, MIT-licensed projects from [Mine-FNL](https://github.com/Mine-FNL):

- **[skillmd-lint](https://github.com/Mine-FNL/skillmd-lint)** — lint and validate `SKILL.md` files against the open SKILL.md spec: 34 rules + JSON Schema, CLI, LSP server, pre-commit hook. Offline, no API key.
- **[skillmd-lint-action](https://github.com/Mine-FNL/skillmd-lint-action)** — the official GitHub Action for skillmd-lint: lints every `SKILL.md` in CI before it reaches `main`.
- **[skillmd-lint-vscode](https://github.com/Mine-FNL/skillmd-lint-vscode)** — VS Code extension that runs the real skillmd-lint CLI as you type, with findings in the Problems panel and a live status-bar tally.
- **[LLM-Skill-Factory-Tool](https://github.com/Mine-FNL/LLM-Skill-Factory-Tool)** — author, evaluate and run `SKILL.md` files end-to-end: Streamlit UI + CLI, with an offline eval harness that measures base model vs. base + skill.
- **[qstocks-filing-tool](https://github.com/Mine-FNL/qstocks-filing-tool)** — jurisdiction-agnostic PDF → lossless filing JSON with math-identity gates and stable SHA-256 text fingerprints.
- **[firm-bot](https://github.com/Mine-FNL/firm-bot)** — multi-tenant, local-first RAG chatbot for professional services firms: every factual claim must carry a `[file:page]` citation. Runs on Ollama.
- **[staylocal](https://github.com/Mine-FNL/staylocal)** — open-book extraction benchmark: 140 rows across seven subsets and four difficulty levels, with a dependency-free scorer.
- **[clinchflow-launchpad](https://github.com/Mine-FNL/clinchflow-launchpad)** — BD AI: multi-tenant outreach + onboarding for SaaS teams — cold-email sequences that pause on reply, bounce or unsubscribe. Next.js 16 + Supabase + Resend.
- **[scoop-bucket](https://github.com/Mine-FNL/scoop-bucket)** — Scoop bucket for Mine-FNL tools: `scoop bucket add Mine-FNL https://github.com/Mine-FNL/scoop-bucket` installs skillmd-lint on Windows.
