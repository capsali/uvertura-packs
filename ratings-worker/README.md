# Match ratings service

The small Cloudflare Worker behind Uvertura's "Share my ratings" (off by default). Uvertura ADR-0026 §3–5 is the
design; this folder is the code. No dependencies.

## What it does
- `POST /v1/ratings`: up to 50 ratings `{appid, ref, stars, startMs?, endMs?, ratedAt}` from one install.
  Answers `{accepted, rejected: [{i, reason}]}`; 400 for a wrong body, 413 above 16 KiB, 429 with `Retry-After`.
- `GET /v1/export` (bearer token): per `(appid, ref)` the number of counted installs `n`, the mean stars and the
  median shared start and end. The daily index bot reads it and maps appid to the entry's gameKey.
- A daily cron clears IP hashes older than 7 days and old counters.

## What it keeps
- One row per (install, appid, ref); a re-rating overwrites it.
- The install ID and the IP prefix (IPv4 /32, IPv6 /64) only as HMAC-SHA-256 under a server secret. The IP hash is
  cleared after 7 days. No accounts, names, Steam IDs, user agents or request logs.

## Limits (IP first, before the body is read)
| Limit | Value |
|---|---|
| Requests per IP prefix | 30 an hour (token bucket) |
| Ratings per IP prefix | 300 a day |
| New install IDs per IP prefix | 3 a day; more are stored but not counted |
| Ratings per install | 200 a day |
| Installs counted per IP prefix for one song | 2 |

## Test
```
node --test "ratings-worker/test/*.test.js"
```
Node 22.5 or newer; the tests run the Worker against `node:sqlite` in place of D1.

## Deploy (owner only)
```
npx wrangler d1 create uvertura-ratings            # put the id in wrangler.toml
npx wrangler d1 execute uvertura-ratings --remote --file=schema.sql
npx wrangler secret put HMAC_KEY
npx wrangler secret put EXPORT_TOKEN
npx wrangler deploy
```
Then add a route (for example `ratings.<domain>/v1/*`) and put the address in Uvertura's `app.RatingsEndpoint`.
