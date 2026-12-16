/* Live arrivals proxy for the /transit/ page.
 *
 * The CTA Bus Tracker, CTA Train Tracker and Metra GTFS-realtime APIs all
 * need a personal key and do not allow calls from a web page (no CORS), so
 * the static site asks this Cloudflare Worker instead. The keys live in the
 * Worker's secrets and never reach the browser.
 *
 *   GET /cta/bus?stop=<id>[,<id>...]    CTA Bus Tracker v3 predictions, up to
 *                                       10 stops per call; each has `stp`
 *   GET /cta/train?stop=<GTFS stop_id>  CTA Train Tracker arrivals (platform id)
 *   GET /metra                          Metra Electric trip updates, as JSON
 *
 * Secrets (wrangler secret put ...): CTA_BUS_KEY, CTA_TRAIN_KEY, METRA_TOKEN.
 * Vars (wrangler.toml): ALLOWED_ORIGINS, METRA_TRIPUPDATES_URL.
 * See README.md for setup. Free plan: 100,000 requests a day.
 *
 * Each feed fails on its own. A missing key answers 503 {error, off: true}
 * (the page then stops asking for that feed); an upstream failure answers
 * 502 {error}, unless an answer under STALE_MS old is on hand, which is
 * served instead. Upstream calls give up after UPSTREAM_TIMEOUT_MS.
 */

// Reuse an upstream answer this long. The page asks every 45 s; a little
// under that, so one tab's next request gets a fresh answer, while other
// tabs asking in between share it.
const TTL_MS = 40000;
const STALE_MS = 3 * 60000;    // on upstream failure, serve an answer this old
const UPSTREAM_TIMEOUT_MS = 8000;
const memo = new Map();        // per-isolate cache: url -> {at, body}

// A feed that is not set up (its key is missing): not worth retrying.
class Off extends Error {}
function needKey(env, name) {
  if (!env[name]) throw new Off(name + ' not set');
  return env[name];
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
    const cors = {
      'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : (allowed[0] || '*'),
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Vary': 'Origin',
    };
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== 'GET') return json({ error: 'GET only' }, 405, cors);
    // Browsers send Origin on cross-site fetches; refuse other sites' pages.
    if (origin && allowed.length && !allowed.includes(origin)) return json({ error: 'origin not allowed' }, 403, cors);

    const url = new URL(request.url);
    try {
      if (url.pathname === '/cta/bus') return json(await ctaBus(url, env), 200, cors);
      if (url.pathname === '/cta/train') return json(await ctaTrain(url, env), 200, cors);
      if (url.pathname === '/metra') return json(await metra(env), 200, cors);
      return json({ error: 'not found' }, 404, cors);
    } catch (e) {
      const error = String((e && e.message) || e);
      if (e instanceof Off) return json({ error, off: true }, 503, cors);
      return json({ error }, 502, cors);
    }
  },
};

function json(obj, status, headers) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...headers, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=15' },
  });
}

function stopParam(url) {
  return stopList(url, 1)[0];
}

// "?stop=a,b,c" -> ['a', 'b', 'c'], at most `max` distinct ids.
function stopList(url, max) {
  const list = [...new Set((url.searchParams.get('stop') || '').split(',').map((s) => s.trim()).filter(Boolean))];
  if (!list.length || list.length > max || !list.every((s) => /^[A-Za-z0-9_-]{1,20}$/.test(s))) throw new Error('bad stop');
  return list;
}

// The remembered answer for key if under maxAge ms old, else null.
const fresh = (key, maxAge = TTL_MS) => { const h = memo.get(key); return h && Date.now() - h.at < maxAge ? h : null; };
function remember(key, body) {
  memo.delete(key);
  memo.set(key, { at: Date.now(), body });
  if (memo.size > 500) memo.delete(memo.keys().next().value);
}
async function upstreamGet(upstream, kind) {
  const host = new URL(upstream).hostname;
  let r;
  try {
    r = await fetch(upstream, { headers: { 'User-Agent': 'transit-live-proxy/1.0' }, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
  } catch (e) {
    throw new Error(host + (e && e.name === 'TimeoutError' ? ' did not answer in time' : ' unreachable'));
  }
  if (!r.ok) throw new Error(host + ' answered HTTP ' + r.status);
  if (kind === 'bytes') return new Uint8Array(await r.arrayBuffer());
  try { return await r.json(); } catch (e) { throw new Error(host + ' sent an unreadable answer'); }
}

// Fetch with a short shared cache, so many page views cost one upstream call.
// If the upstream call fails, an answer up to STALE_MS old is used instead.
async function cached(upstream, kind) {
  const hit = fresh(upstream);
  if (hit) return hit.body;
  try {
    const body = await upstreamGet(upstream, kind);
    remember(upstream, body);
    return body;
  } catch (e) {
    const old = fresh(upstream, STALE_MS);
    if (old) return old.body;
    throw e;
  }
}

// Bus Tracker v3 answers up to 10 stops in one call. Each stop's answer is
// remembered on its own, so a request asks CTA only about the stops not
// asked about in the last TTL_MS, and all of those in a single call.
async function ctaBus(url, env) {
  const key = needKey(env, 'CTA_BUS_KEY');
  const stops = stopList(url, 10);
  const stale = stops.filter((s) => !fresh('bus:' + s));
  if (stale.length) {
    let j;
    try {
      j = await upstreamGet('https://www.ctabustracker.com/bustime/api/v3/getpredictions?format=json&key=' +
        encodeURIComponent(key) + '&stpid=' + stale.join(','));
    } catch (e) {
      // CTA unreachable: fall back to recent answers if every stop has one.
      if (stale.every((s) => fresh('bus:' + s, STALE_MS))) return busAnswer(stops, STALE_MS);
      throw e;
    }
    const res = j['bustime-response'] || {};
    // An error naming a stop ("No arrival times", "No service scheduled",
    // "Invalid parameter provided") just means no buses there. One that names
    // no stop (bad key, daily limit exceeded) is about the whole request.
    const errs = (res.error || []).filter((e) => !e.stpid && !/no (service|arrival|data)/i.test(e.msg || ''));
    if (!res.prd && errs.length) throw new Error('CTA Bus Tracker: ' + errs.map((e) => e.msg).join('; '));
    const by = {};
    stale.forEach((s) => { by[s] = []; });
    (res.prd || []).forEach((p) => {
      // dyn: 1 canceled, 4 drop-off only, 12 canceled (not shown to riders).
      if ([1, 4, 12].includes(Number(p.dyn))) return;
      const s = String(p.stpid);
      (by[s] = by[s] || []).push({ stp: s, rt: p.rt, des: p.des, t: p.prdtm, dly: p.dly === true || p.dly === 'true' });
    });
    stale.forEach((s) => remember('bus:' + s, by[s]));
  }
  return busAnswer(stops, TTL_MS);
}
function busAnswer(stops, maxAge) {
  return { at: Date.now(), prd: stops.flatMap((s) => (fresh('bus:' + s, maxAge) || { body: [] }).body) };
}

async function ctaTrain(url, env) {
  const key = needKey(env, 'CTA_TRAIN_KEY');
  const stop = stopParam(url);
  const j = await cached('https://lapi.transitchicago.com/api/1.0/ttarrivals.aspx?outputType=JSON&key=' +
    encodeURIComponent(key) + '&stpid=' + stop);
  const tt = j.ctatt || {};
  // errCd 0 is OK; others: 101 bad key, 102 daily limit, 108 bad stop, ...
  if (tt.errCd != null && String(tt.errCd) !== '0') throw new Error('CTA Train Tracker: ' + (tt.errNm || 'error ' + tt.errCd));
  const flag = (v) => String(v) === '1';
  const eta = Array.isArray(tt.eta) ? tt.eta : tt.eta ? [tt.eta] : [];
  return {
    at: Date.now(),
    prd: eta
      // isSch + isFlt: a schedule-based time CTA thinks can no longer be met
      // (that train never left its terminal), so not worth showing.
      .filter((e) => !(flag(e.isSch) && flag(e.isFlt)))
      // isApp: Train Tracker shows "Due" for this train.
      .map((e) => ({ rt: e.rt, des: e.destNm, t: e.arrT, dly: flag(e.isDly), sch: flag(e.isSch), app: flag(e.isApp) })),
  };
}

async function metra(env) {
  const token = needKey(env, 'METRA_TOKEN');
  const base = env.METRA_TRIPUPDATES_URL || 'https://gtfspublic.metrarr.com/gtfs/public/tripupdates';
  const bytes = await cached(base + (base.includes('?') ? '&' : '?') + 'api_token=' + encodeURIComponent(token), 'bytes');
  let feed;
  try { feed = decodeFeed(bytes); } catch (e) { throw new Error('Metra sent an unreadable feed'); }
  // Only Metra Electric serves Hyde Park; keeps the answer small.
  return { at: Date.now(), trips: feed.filter((t) => /^ME/i.test(t.route) || /^ME[_-]/i.test(t.id)) };
}

// ---------------------------------------------------------------------------
// Minimal GTFS-realtime protobuf decoder (FeedMessage -> trip updates only).
// Field numbers from gtfs-realtime.proto.

// Every read is checked against `end`, so a cut-off or corrupt feed throws
// at once instead of reading past its end.
function reader(buf, start, end) {
  let pos = start;
  if (end > buf.length) throw new Error('protobuf field runs past the end');
  const need = (n) => { if (pos + n > end) throw new Error('protobuf data cut off'); };
  return {
    more: () => pos < end,
    varint() {
      let v = 0n, shift = 0n, b;
      do {
        need(1);
        if (shift > 63n) throw new Error('protobuf varint too long');
        b = buf[pos++]; v |= BigInt(b & 0x7f) << shift; shift += 7n;
      } while (b & 0x80);
      return v;
    },
    tag() { const t = Number(this.varint()); return [t >>> 3, t & 7]; },
    bytes() { const n = Number(this.varint()); need(n); const s = pos; pos += n; return [s, pos]; },
    skip(wt) {
      if (wt === 0) this.varint();
      else if (wt === 1) { need(8); pos += 8; }
      else if (wt === 2) this.bytes();
      else if (wt === 5) { need(4); pos += 4; }
      else throw new Error('bad protobuf wire type ' + wt);
    },
  };
}
const utf8 = new TextDecoder();
const str = (buf, [s, e]) => utf8.decode(buf.subarray(s, e));
const int64 = (v) => Number(BigInt.asIntN(64, v));

// Trip updates read before any damage in the feed are kept; a feed with no
// readable trip update throws.
function decodeFeed(buf) {
  const out = [];
  const r = reader(buf, 0, buf.length);
  try {
    while (r.more()) {
      const [f, wt] = r.tag();
      if (f === 2 && wt === 2) {                   // entity
        const t = decodeEntity(buf, r.bytes());
        if (t) out.push(t);
      } else r.skip(wt);
    }
  } catch (e) {
    if (!out.length) throw e;
  }
  return out;
}

function decodeEntity(buf, [s, e]) {
  const r = reader(buf, s, e);
  let tu = null;
  while (r.more()) {
    const [f, wt] = r.tag();
    if (f === 3 && wt === 2) tu = decodeTripUpdate(buf, r.bytes());  // trip_update
    else r.skip(wt);
  }
  return tu;
}

function decodeTripUpdate(buf, [s, e]) {
  const r = reader(buf, s, e);
  const t = { id: '', route: '', stops: [] };
  while (r.more()) {
    const [f, wt] = r.tag();
    if (f === 1 && wt === 2) {                     // trip descriptor
      const d = reader(buf, ...r.bytes());
      while (d.more()) {
        const [g, w] = d.tag();
        if (g === 1 && w === 2) t.id = str(buf, d.bytes());
        else if (g === 5 && w === 2) t.route = str(buf, d.bytes());
        else d.skip(w);
      }
    } else if (f === 2 && wt === 2) {              // stop_time_update
      const u = reader(buf, ...r.bytes());
      // [stop_id, arrival time, arrival delay, departure time, departure delay]
      const row = ['', null, null, null, null];
      while (u.more()) {
        const [g, w] = u.tag();
        if (g === 4 && w === 2) row[0] = str(buf, u.bytes());
        else if ((g === 2 || g === 3) && w === 2) {
          const ev = reader(buf, ...u.bytes()), k = g === 2 ? 1 : 3;
          while (ev.more()) {
            const [h, x] = ev.tag();
            if (h === 1 && x === 0) row[k + 1] = int64(ev.varint());       // delay (s)
            else if (h === 2 && x === 0) row[k] = int64(ev.varint());      // time (epoch s)
            else ev.skip(x);
          }
        } else u.skip(w);
      }
      if (row[0]) t.stops.push(row);
    } else r.skip(wt);
  }
  return t;
}
