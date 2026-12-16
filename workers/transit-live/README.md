# transit-live: live arrivals for /transit/

A small Cloudflare Worker that holds your CTA and Metra API keys and gives the
transit page live arrivals. The free Workers plan (100,000 requests a day) is
plenty; the page asks it at most about every 30 seconds per open tab, and the
Worker reuses each upstream answer for 20 seconds.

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
sends all the bus stops it is showing in one request, at most every 30 s, and
only while the tab is visible and "Leave: Now" is set. The Worker remembers
each stop for 20 s, so viewers of the same stop usually share one call. One
open tab costs about 120 Bus Tracker calls an hour; a key's default cap is
100,000 a day.
