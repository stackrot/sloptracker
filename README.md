# sloptracker

Market caps, private valuations and news for the companies riding the AI boom. Live at <https://slop.stackrot.dev>.

A Cloudflare Worker renders the page from a D1 database. The Workers Free plan allows 10 ms of CPU per invocation, so a cron trigger runs every 2 minutes and each run handles one company and one news feed. Each company is repriced about every 34 minutes and each feed is fetched every 26.

Listed companies are priced with Finnhub's `/quote`. Share counts come from `/stock/profile2`, fetched alongside each quote, and market cap is price times shares. For ADRs, `adrRatio` converts the home-listing share count Finnhub reports into ADR-equivalent shares.

Private companies show their last reported valuation, kept by hand in `worker/companies.ts` with a link to the report.

News comes from the RSS feeds of BBC, The Guardian, Financial Times, Bloomberg, WSJ, CNBC, New York Times, Ars Technica, The Verge, TechCrunch, MIT Technology Review, Wired and 404 Media. Stories that don't mention a tracked company are dropped, and the rest are kept for 90 days. Only items published in the last 6 hours are parsed, since earlier fetches stored the older ones.

The combined market cap chart only plots days when every listed company has a value, so adding a company starts its history fresh. The cron keeps each day's total in the `totals` table and sums the whole year again once per pricing cycle, so after the listed companies change the chart catches up within about 34 minutes.

## Endpoints

```
curl https://slop.stackrot.dev                    # plain-text board
curl https://slop.stackrot.dev/api/companies
curl https://slop.stackrot.dev/api/news?c=nvidia  # c is any company id
curl https://slop.stackrot.dev/api/status         # deployed version, last quote and story
```

In `/api/status`, `priced_at` is the time of the newest quote's last trade, so it stands still while the market is closed. `oldest_quote` is when the cron last priced the listed company that has waited longest for it. It's about 34 minutes old at most whatever the market is doing, and 68 after one failed quote, so an uptime check can alert when it falls further behind. It's `null` while any listed company has no market cap, which such a check should treat as stale.

## Local dev

```bash
bun install
echo "FINNHUB_API_KEY=..." > .dev.vars
bunx wrangler d1 migrations apply DB --local
bun run dev
curl localhost:8787/cdn-cgi/handler/scheduled   # run one sync
bun run check                                   # types and tests
```

Each sync handles one company, so a fresh database needs 17 runs (about 34 minutes) before every company has a market cap. `?time=` picks which run it is, so this prices them all straight away:

```bash
for i in $(seq 0 16); do curl "localhost:8787/cdn-cgi/handler/scheduled?time=$((i * 120000))"; done
```

## Changing companies

Edit `worker/companies.ts`. `keywords` holds the one- or two-word names used to tag news stories. A lower-case keyword matches in any case, and one with capitals matches exactly, for names that are also ordinary words (`Meta`, `Arm Holdings`, `Perplexity`).

When a private company lists, move it to `LISTED` with its ticker. If Finnhub's profile reports the home listing rather than the ADR, set `adrRatio`.

## Deploy

Pushing to `main` runs `.github/workflows/deploy.yml`, which checks the Worker, applies any new D1 migrations from `migrations/` and deploys with `wrangler deploy`.

| Secret | Where | Purpose |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | GitHub Actions | `sloptracker-ci` account token: Workers Scripts and D1 write, plus Workers Routes write and Zone read on `stackrot.dev` |
| `FINNHUB_API_KEY` | Worker (`wrangler secret put`) | Finnhub free-tier key |

`styles.css`, `site.js` and `noise.svg` are served as immutable. Their `?v=` references in `worker/render.ts` and `public/404.html`, and the one to `noise.svg` in `styles.css`, must match the first 8 hex digits of the file's SHA-256, and `bun test` fails with the expected value when they don't.

The look comes from [stackrot.dev](https://stackrot.dev).

Not investment advice.
