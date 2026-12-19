# transit-live: live arrivals for /transit/

A small Cloudflare Worker that holds your CTA and Metra API keys and gives the
transit page live arrivals. The free Workers plan (100,000 requests a day) is
plenty; the page asks it at most about every 45 seconds per open tab, and the
Worker reuses each upstream answer for 40 seconds.

## 1. Get the free API keys

- CTA Bus Tracker: <https://www.transitchicago.com/developers/bustracker/>
- CTA Train Tracker: <https://www.transitchicago.com/developers/traintracker/>
- Metra GTFS-realtime: <https://metra.com/developers> (gives an API token)

## 2. Deploy

```powershell
cd workers/transit-live
npx wrangler login
npx wrangler secret put CTA_BUS_KEY
npx wrangler secret put CTA_TRAIN_KEY
npx wrangler secret put METRA_TOKEN
npx wrangler deploy
```

`wrangler deploy` prints the Worker's URL, like
`https://transit-live.<your-subdomain>.workers.dev`.

If Metra gives you a different endpoint than the one in `wrangler.toml`, change
`METRA_TRIPUPDATES_URL` there and deploy again.

## Metra's developer terms, and how this follows them

From <https://metra.com/developers>:

- Apps must serve Metra data from their own host: browsers only ever call
  this Worker, never Metra.
- Realtime feeds are at `https://gtfspublic.metrarr.com` and take the key as a
  bearer token or an `api_token` parameter; the Worker sends
  `Authorization: Bearer <METRA_TOKEN>`, which keeps the key out of URLs.
- The feeds update every 30 seconds, "no need to check any more frequently":
  the Worker reuses an answer for 40 seconds and the page asks every 45.
- Trip updates follow the GTFS-realtime reference: the page matches them to
  a trip by trip_id and start_date; a CANCELED trip is left out of trip
  plans and marked canceled on the Metra board; a SKIPPED stop shows as
  not served; a stop without its own update takes the delay of the nearest
  earlier stop that has one (by stop_sequence), stopping at NO_DATA; a feed
  older than 15 minutes is ignored. With no update for a trip, it is assumed
  to run to schedule, as Metra says.
- The schedule (static GTFS) is rebuilt when Metra's `published.txt` changes:
  the "Update transit schedules" workflow checks it every hour.

## 3. Point the page at it

In `_config.yml`, set

```yaml
transit_live_url: "https://transit-live.<your-subdomain>.workers.dev"
```

and push. Until this is set, the page shows schedules only.

## Check it

Open `https://transit-live.<your-subdomain>.workers.dev/cta/train?stop=30212`
(Monroe, Red Line) in a browser: you should get JSON with a `prd` list.
`/cta/bus?stop=1515,2501` should list buses at both stops (each has `stp`).
`/metra` should give `{"at": ..., "feed_time": ..., "trips": [...]}`: Metra
Electric and Rock Island trip updates. `feed_time` is when Metra built the
feed (Unix seconds) and should be within the last minute or so. `trips` can
be empty when no trains are reporting, e.g. late at night.

## How many requests

Buses use Bus Tracker API v3, which takes up to 10 stops per call; the page
sends all the bus stops it is showing in one request, at most every 45 s, and
only while the tab is visible and "Leave: Now" is set. The Worker remembers
each stop for 40 s, so viewers of the same stop usually share one call. One
open tab costs about 80 Bus Tracker calls an hour; a key's default cap is
100,000 a day.

## Daily caps (variables)

Two optional **Text** variables (Settings → Variables and Secrets), changeable
without touching the code; both need the D1 database below to count across all
copies of the Worker:

| Variable | Default | What it does |
|---|---|---|
| `CTA_DAILY_CAP` | `90000` | Requests per CTA key per Chicago day before the Worker stops asking CTA until midnight (CTA's own limit is 100,000). |
| `WORKER_DAILY_CAP` | none | Requests to this Worker per UTC day before its feeds answer "paused" until midnight UTC. Cloudflare's free plan allows 100,000 a day for **all** your Workers together, so this keeps transit from using up what other Workers share. `/status` and `/usage` keep answering. |

Values must be whole numbers (e.g. `20000`); anything else falls back to the
default, and `/status` says so. A cap only bounds the transit page's own use:
Cloudflare counts a request before any code runs, so it can't stop someone
calling the Worker directly (a separate Cloudflare account, or the paid plan,
does).

## Daily CTA budget (stops at CTA_DAILY_CAP, 90% by default)

Each CTA key may make 100,000 requests a day, reset at midnight Chicago
time. The Worker counts every request it sends to CTA, per key (answers it
reuses from its 40-second memory are free), and once a key reaches 90,000
for the day it stops asking CTA until midnight. The page then says live
times for that feed are paused for the rest of the day and keeps showing
schedules; it checks again every 30 minutes.

Cloudflare runs several copies of the Worker, so the count is shared through
a small D1 database. Set it up once in the Cloudflare dashboard:

1. **Storage & databases → D1 SQL database → Create**, name it
   `transit-live-usage`.
2. Open the `transit-live` Worker: **Settings → Bindings → Add → D1
   database**. Variable name `USAGE_DB`, database `transit-live-usage`.
   Deploy.

The Worker creates its table itself. Without the binding each copy only
counts its own requests, which is a much weaker guard.

The table (`usage_hourly`) keeps one row per UTC hour per counter (bus key,
train key, Worker) for 35 days, about 2,600 rows. The same rows give today's
totals and the **Requests over time** chart on the status page, which reads
them from `/history?days=N` (needs `STATUS_PASSWORD`, makes no CTA requests).
Upgrading from the older one-row-per-day table (`cta_usage`) is automatic:
the Worker copies today's counts over and drops the old table.

Cost on D1's free plan (5 million rows read and 100,000 rows written a day):
each sync writes at most one row per counter, as before; opening the chart
reads at most ~2,600 rows.

Check the count at `/usage`, e.g.
`https://transit-live.<your-subdomain>.workers.dev/usage`:
`shared_count: true` means the database is in use.

## When something fails

Each feed (CTA bus, CTA train, Metra) fails on its own; the page keeps
showing schedules, the map and the other feeds.

- A missing key answers `503 {"error": "CTA_BUS_KEY not set", "off": true}`.
- Past the daily budget the Worker answers `503 {"error": ..., "paused": true}`
  (or a cached answer under 3 minutes old).
  The page notes that feed is not set up and stops asking for it until the
  page is reloaded.
- If CTA or Metra is down, slow (8 s timeout) or sends something unreadable,
  the Worker serves its last answer if it is under 3 minutes old, and
  otherwise answers `502 {"error": ...}`. The page keeps a live answer up to
  3 minutes, then shows that feed as unavailable and retries after 90 s,
  doubling the wait up to 10 minutes while it keeps failing.
- Unusable rows in an answer are skipped one by one, and a Metra feed damaged
  partway through still yields the trips read before the damage.
