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
`/metra` should list Metra Electric trips with their stop updates.

## How many requests

Buses use Bus Tracker API v3, which takes up to 10 stops per call; the page
sends all the bus stops it is showing in one request, at most every 45 s, and
only while the tab is visible and "Leave: Now" is set. The Worker remembers
each stop for 40 s, so viewers of the same stop usually share one call. One
open tab costs about 80 Bus Tracker calls an hour; a key's default cap is
100,000 a day.

## When something fails

Each feed (CTA bus, CTA train, Metra) fails on its own; the page keeps
showing schedules, the map and the other feeds.

- A missing key answers `503 {"error": "CTA_BUS_KEY not set", "off": true}`.
  The page notes that feed is not set up and stops asking for it until the
  page is reloaded.
- If CTA or Metra is down, slow (8 s timeout) or sends something unreadable,
  the Worker serves its last answer if it is under 3 minutes old, and
  otherwise answers `502 {"error": ...}`. The page keeps a live answer up to
  3 minutes, then shows that feed as unavailable and retries after 90 s,
  doubling the wait up to 10 minutes while it keeps failing.
- Unusable rows in an answer are skipped one by one, and a Metra feed damaged
  partway through still yields the trips read before the damage.
