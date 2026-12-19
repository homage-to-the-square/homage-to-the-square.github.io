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
 *   GET /metra                          Metra Electric and Rock Island trip
 *                                       updates (GTFS-realtime), as JSON
 *   GET /usage                          today's CTA request counts and the cap
 *   GET /status                         health check of every feed, for the
 *                                       status dashboard; needs the password
 *                                       (Authorization: Bearer STATUS_PASSWORD)
 *   GET /history?days=N                 requests per UTC hour over the last N
 *                                       days, for the status chart; same password
 *
 * Secrets (wrangler secret put ...): CTA_BUS_KEY, CTA_TRAIN_KEY, METRA_TOKEN.
 * Vars (wrangler.toml): ALLOWED_ORIGINS, METRA_TRIPUPDATES_URL (default
 * https://gtfspublic.metrarr.com/gtfs/public/tripupdates; the token is sent
 * as "Authorization: Bearer", per Metra's developer page).
 * Optional secret STATUS_PASSWORD: enables /status (off without it).
 * Optional vars CTA_DAILY_CAP (default 90000) and WORKER_DAILY_CAP (default
 * none): see "Daily budgets" below.
 * Optional D1 binding USAGE_DB: shares the daily CTA request count between
 * all copies of the Worker (see "Daily CTA budget" below).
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
// A feed paused until a daily allowance resets (CTA's or the Worker's own).
class Paused extends Error {}

// ---------------------------------------------------------------------------
// Daily budgets.
//
// CTA: each CTA key may make 100,000 requests a day (Bus Tracker and Train
// Tracker guides), reset at midnight Chicago time. Every request this Worker
// sends to CTA is counted per key, and at CTA_DAILY_CAP (a variable; default
// 90,000, i.e. 90%) it stops asking CTA until midnight. Cached answers cost
// nothing and are not counted.
//
// Worker: Cloudflare's free plan allows 100,000 Worker requests a day for the
// whole account (all Workers together), reset at midnight UTC. If the
// variable WORKER_DAILY_CAP is set, this Worker counts every request it gets
// and, once the day's count reaches the cap, answers the feeds with "paused"
// (the transit page then stops asking until the next day), so it can't use up
// the allowance other Workers share. /status and /usage keep answering.
// Requests are counted by Cloudflare before any code runs, so this bounds the
// transit page's own use; it can't stop someone calling the Worker directly.
//
// Cloudflare runs several copies of the Worker, each with its own memory, so
// with a D1 database bound as USAGE_DB each copy adds its counts to a shared
// table every FLUSH_MS (or FLUSH_EVERY requests) and reads back the totals.
// Without USAGE_DB each copy only knows its own counts: a much weaker guard.
const CTA_DAILY_LIMIT = 100000;
const DEFAULT_CTA_CAP = Math.floor(CTA_DAILY_LIMIT * 0.9);
const FLUSH_MS = 15000, FLUSH_EVERY = 25;

// A whole-number variable, or the fallback when it's missing or not usable.
function intVar(v, fallback, max) {
  const n = Number(String(v == null ? '' : v).replace(/[,_\s]/g, ''));
  return Number.isInteger(n) && n > 0 && n <= max ? n : fallback;
}
const ctaCap = (env) => intVar(env.CTA_DAILY_CAP, DEFAULT_CTA_CAP, CTA_DAILY_LIMIT);
// Set, but not a usable number (so the default is used): shown on /status.
const badVar = (v, max) => v != null && String(v).trim() !== '' && intVar(v, -1, max) === -1;
const workerCap = (env) => intVar(env.WORKER_DAILY_CAP, 0, 10000000);   // 0: no cap

function chicagoParts(now) {
  const p = {};
  for (const x of new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(now)) p[x.type] = x.value;
  return p;
}
function chicagoDay(now = Date.now()) { const p = chicagoParts(now); return p.year + '-' + p.month + '-' + p.day; }
function utcDay(now = Date.now()) { return new Date(now).toISOString().slice(0, 10); }
function secsToChicagoMidnight(now = Date.now()) {
  const p = chicagoParts(now);
  return 86400 - (+p.hour * 3600 + +p.minute * 60 + +p.second);
}
function secsToUtcMidnight(now = Date.now()) { return 86400 - Math.floor((now % 86400000) / 1000); }

// Counters and the day each one runs by.
const COUNTERS = { bus: chicagoDay, train: chicagoDay, worker: utcDay };
const usage = { c: {}, syncedAt: 0, syncing: null, tableReady: false };
for (const k of Object.keys(COUNTERS)) usage.c[k] = { day: '', total: 0, pending: 0 };
function roll(k) {
  const c = usage.c[k], day = COUNTERS[k]();
  if (c.day !== day) { c.day = day; c.total = 0; c.pending = 0; usage.syncedAt = 0; }
  return c;
}
const used = (k) => { const c = roll(k); return c.total + c.pending; };
const pendingAll = () => Object.values(usage.c).reduce((n, c) => n + c.pending, 0);
function flushSoon(env, ctx) {
  if (!env.USAGE_DB) return;
  if (pendingAll() >= FLUSH_EVERY || Date.now() - usage.syncedAt > FLUSH_MS) {
    const p = sync(env).catch(() => {});
    if (ctx && ctx.waitUntil) ctx.waitUntil(p);
  }
}

// Call before each request to CTA: throws Paused once the day's budget is
// used up, otherwise counts the request.
async function spend(api, env, ctx) {
  roll(api);
  // Make sure this copy has heard the shared total recently before deciding.
  if (env.USAGE_DB && Date.now() - usage.syncedAt > FLUSH_MS) await sync(env).catch(() => {});
  if (used(api) >= ctaCap(env)) {
    const h = Math.ceil(secsToChicagoMidnight() / 3600);
    throw new Paused('paused for today to stay within CTA\'s daily request limit; back after midnight, in about ' + h + ' h');
  }
  usage.c[api].pending++;
  flushSoon(env, ctx);
}

// Called for every request the Worker gets. Returns a reason to refuse it
// when WORKER_DAILY_CAP is set and reached, else null.
function countRequest(env, ctx) {
  roll('worker');
  const cap = workerCap(env), over = cap > 0 && used('worker') >= cap;
  usage.c.worker.pending++;
  flushSoon(env, ctx);
  if (!over) return null;
  return 'paused for today: this Worker has used its daily request allowance (WORKER_DAILY_CAP ' + cap +
    '); back after midnight UTC, in about ' + Math.ceil(secsToUtcMidnight() / 3600) + ' h';
}

// Adds this copy's pending counts to the shared table and reads the totals.
// The table keeps one row per UTC hour and counter (`day` is the counter's own
// day: Chicago for the CTA keys, UTC for the Worker), so the same rows give
// today's totals and the usage chart on /status (via /history). It holds
// HISTORY_DAYS days, about 2,600 rows.
const HISTORY_DAYS = 35;
const utcHour = (now = Date.now()) => new Date(now).toISOString().slice(0, 13);   // 2026-12-19T04
function sync(env) {
  if (usage.syncing) return usage.syncing;
  usage.syncing = (async () => {
    const db = env.USAGE_DB;
    const keys = Object.keys(COUNTERS);
    keys.forEach(roll);
    if (!usage.tableReady) await setUpTable(db);
    const hour = utcHour();
    const snap = keys.map((k) => ({ k, day: usage.c[k].day, add: usage.c[k].pending }));
    const stmts = [];
    for (const x of snap) {
      if (x.add > 0) stmts.push(db.prepare('INSERT INTO usage_hourly (hour, api, day, n) VALUES (?, ?, ?, ?) ON CONFLICT (hour, api) DO UPDATE SET n = n + excluded.n').bind(hour, x.k, x.day, x.add));
      stmts.push(db.prepare('SELECT COALESCE(SUM(n), 0) AS n FROM usage_hourly WHERE api = ? AND day = ?').bind(x.k, x.day));
    }
    const res = await db.batch(stmts);
    let i = 0;
    snap.forEach((x) => {
      if (x.add > 0) i++;                    // skip the INSERT's result
      const row = res[i] && res[i].results && res[i].results[0];
      i++;
      const c = usage.c[x.k];
      if (c.day !== x.day) return;          // the day changed while we waited
      c.pending -= x.add;
      c.total = row ? Number(row.n) || 0 : c.total + x.add;
    });
    usage.syncedAt = Date.now();
  })().finally(() => { usage.syncing = null; });
  return usage.syncing;
}

// Once per copy: make the table, drop rows past HISTORY_DAYS, and carry over
// the counts of the old one-row-per-day table (cta_usage), if it is still
// there, so today's totals survive the switch. The carry-over and the DROP
// run in one batch, which D1 runs as a single transaction.
async function setUpTable(db) {
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS usage_hourly (hour TEXT NOT NULL, api TEXT NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (hour, api))'),
    db.prepare('CREATE INDEX IF NOT EXISTS usage_hourly_day ON usage_hourly (api, day)'),
    db.prepare('DELETE FROM usage_hourly WHERE hour < ?').bind(utcHour(Date.now() - HISTORY_DAYS * 86400000)),
  ]);
  const old = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'cta_usage'").first();
  if (old) {
    await db.batch([
      // Old totals go in the first hour of their day (UTC midnight for the
      // Worker, 06 UTC, Chicago's midnight in winter, for CTA); INSERT OR IGNORE
      // so a second copy doing this at the same time can't count them twice.
      db.prepare("INSERT OR IGNORE INTO usage_hourly (hour, api, day, n) SELECT day || CASE api WHEN 'worker' THEN 'T00' ELSE 'T06' END, api, day, n FROM cta_usage WHERE day >= ?").bind(utcDay(Date.now() - 2 * 86400000)),
      db.prepare('DROP TABLE IF EXISTS cta_usage'),
    ]);
  }
  usage.tableReady = true;
}

// /history?days=N: requests per UTC hour for each counter over the last N
// days (default 7, at most HISTORY_DAYS), for the chart on /status. Needs the
// status password. A read of at most ~2,600 rows; no upstream requests.
async function history(request, env, cors) {
  const noStore = 'no-store';
  const denied = await checkPassword(request, env, cors);
  if (denied) return denied;
  if (!env.USAGE_DB) return json({ error: 'USAGE_DB not bound', off: true }, 503, cors, noStore);
  await sync(env).catch(() => {});
  const days = intVar(new URL(request.url).searchParams.get('days'), 7, HISTORY_DAYS);
  const from = utcHour(Date.now() - days * 86400000);
  const r = await env.USAGE_DB.prepare('SELECT hour, api, n FROM usage_hourly WHERE hour >= ? ORDER BY hour').bind(from).all();
  return json({ at: Date.now(), from, now: utcHour(), days, rows: (r.results || []).map((x) => [x.hour, x.api, Number(x.n) || 0]) }, 200, cors, noStore);
}

async function usageReport(env) {
  if (env.USAGE_DB) await sync(env).catch(() => {});
  const cap = ctaCap(env), wcap = workerCap(env);
  const out = { day: roll('bus').day, limit: CTA_DAILY_LIMIT, stop_at: cap, shared_count: !!env.USAGE_DB };
  for (const a of ['bus', 'train']) out[a] = { used: used(a), paused: used(a) >= cap };
  out.worker = { day: roll('worker').day, used: used('worker'), cap: wcap || null, paused: wcap > 0 && used('worker') >= wcap };
  return out;
}
function needKey(env, name) {
  if (!env[name]) throw new Off(name + ' not set');
  return env[name];
}

export default {
  async fetch(request, env, ctx) {
    const overCap = countRequest(env, ctx);
    const origin = request.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
    const cors = {
      'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : (allowed[0] || '*'),
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization',
      'Vary': 'Origin',
    };
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== 'GET') return json({ error: 'GET only' }, 405, cors);
    // Browsers send Origin on cross-site fetches; refuse other sites' pages.
    if (origin && allowed.length && !allowed.includes(origin)) return json({ error: 'origin not allowed' }, 403, cors);

    const url = new URL(request.url);
    // Over WORKER_DAILY_CAP: the feeds pause; /status, /history and /usage still answer.
    if (overCap && !['/status', '/history', '/usage'].includes(url.pathname)) return json({ error: overCap, paused: true }, 503, cors);
    try {
      if (url.pathname === '/cta/bus') return json(await ctaBus(url, env, ctx), 200, cors);
      if (url.pathname === '/cta/train') return json(await ctaTrain(url, env, ctx), 200, cors);
      if (url.pathname === '/metra') return json(await metra(env), 200, cors);
      if (url.pathname === '/usage') return json(await usageReport(env), 200, cors);
      if (url.pathname === '/status') return await status(request, env, ctx, cors);
      if (url.pathname === '/history') return await history(request, env, cors);
      return json({ error: 'not found' }, 404, cors);
    } catch (e) {
      const error = String((e && e.message) || e);
      if (e instanceof Off) return json({ error, off: true }, 503, cors);
      if (e instanceof Paused) return json({ error, paused: true }, 503, cors);
      return json({ error }, 502, cors);
    }
  },
};

function json(obj, status, headers, cache = 'public, max-age=15') {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...headers, 'Content-Type': 'application/json', 'Cache-Control': cache },
  });
}

// ---------------------------------------------------------------------------
// /status: one health check of every feed, for the owner's dashboard. Needs
// "Authorization: Bearer <STATUS_PASSWORD>" (a Worker secret); never cached.
// Each check is one real request upstream (CTA ones count toward the daily
// budget), run side by side, each failing on its own.
const STATUS_CTA_TRAIN_STOP = '30212';   // Monroe, Red Line (southbound platform)

function sameSecret(a, b) {               // compare without an early exit
  a = String(a); b = String(b);
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

// A response refusing the request, or null when the status password is right.
async function checkPassword(request, env, cors) {
  const noStore = 'no-store';
  if (!env.STATUS_PASSWORD) return json({ error: 'STATUS_PASSWORD not set', off: true }, 503, cors, noStore);
  const given = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!sameSecret(given, env.STATUS_PASSWORD)) {
    await new Promise((r) => setTimeout(r, 500));   // slow down guessing
    return json({ error: 'wrong password' }, 401, cors, noStore);
  }
  return null;
}

async function status(request, env, ctx, cors) {
  const noStore = 'no-store';
  const denied = await checkPassword(request, env, cors);
  if (denied) return denied;
  const check = async (fn) => {
    const t0 = Date.now();
    try { const r = await fn(); return { ok: true, ...r, ms: Date.now() - t0 }; }
    catch (e) { return { ok: false, ms: Date.now() - t0, error: String((e && e.message) || e), off: e instanceof Off, paused: e instanceof Paused }; }
  };
  const [bus, train, metraFeed, budget] = await Promise.all([
    check(async () => {
      const key = needKey(env, 'CTA_BUS_KEY');
      await spend('bus', env, ctx);
      const j = await upstreamGet('https://www.ctabustracker.com/bustime/api/v3/gettime?format=json&key=' + encodeURIComponent(key));
      const res = j['bustime-response'] || {};
      if (!res.tm) throw new Error('CTA Bus Tracker: ' + ((res.error || []).map((e) => e.msg).join('; ') || 'no time in answer'));
      return { detail: 'CTA Bus Tracker clock: ' + res.tm };
    }),
    check(async () => {
      const key = needKey(env, 'CTA_TRAIN_KEY');
      await spend('train', env, ctx);
      const j = await upstreamGet('https://lapi.transitchicago.com/api/1.0/ttarrivals.aspx?outputType=JSON&key=' + encodeURIComponent(key) + '&stpid=' + STATUS_CTA_TRAIN_STOP);
      const tt = j.ctatt || {};
      if (tt.errCd != null && String(tt.errCd) !== '0') throw new Error('CTA Train Tracker: ' + (tt.errNm || 'error ' + tt.errCd));
      const n = Array.isArray(tt.eta) ? tt.eta.length : tt.eta ? 1 : 0;
      return { detail: n + ' Red Line arrivals predicted at Monroe' };
    }),
    check(async () => {
      const m = await metra(env);
      const age = m.feed_time ? Math.round(Date.now() / 1000 - m.feed_time) : null;
      return { detail: m.trips.length + ' Metra Electric / Rock Island trips reporting', feed_age_s: age, stale: age != null && age > 15 * 60 };
    }),
    usageReport(env).catch((e) => ({ error: String(e && e.message || e) })),
  ]);
  return json({
    at: Date.now(),
    checks: { cta_bus: bus, cta_train: train, metra: metraFeed },
    budget,
    settings: {
      CTA_BUS_KEY: !!env.CTA_BUS_KEY, CTA_TRAIN_KEY: !!env.CTA_TRAIN_KEY, METRA_TOKEN: !!env.METRA_TOKEN,
      USAGE_DB: !!env.USAGE_DB, ALLOWED_ORIGINS: env.ALLOWED_ORIGINS || '',
      CTA_DAILY_CAP: ctaCap(env), CTA_DAILY_CAP_invalid: badVar(env.CTA_DAILY_CAP, CTA_DAILY_LIMIT),
      WORKER_DAILY_CAP: workerCap(env) || null, WORKER_DAILY_CAP_invalid: badVar(env.WORKER_DAILY_CAP, 10000000),
      METRA_TRIPUPDATES_URL: env.METRA_TRIPUPDATES_URL || '(default)',
    },
  }, 200, cors, noStore);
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
async function upstreamGet(upstream, kind, headers) {
  const host = new URL(upstream).hostname;
  let r;
  try {
    r = await fetch(upstream, { headers: { 'User-Agent': 'transit-live-proxy/1.0', ...headers }, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
  } catch (e) {
    throw new Error(host + (e && e.name === 'TimeoutError' ? ' did not answer in time' : ' unreachable'));
  }
  if (!r.ok) throw new Error(host + ' answered HTTP ' + r.status);
  if (kind === 'bytes') return new Uint8Array(await r.arrayBuffer());
  try { return await r.json(); } catch (e) { throw new Error(host + ' sent an unreadable answer'); }
}

// Fetch with a short shared cache, so many page views cost one upstream call.
// If the upstream call fails, an answer up to STALE_MS old is used instead.
async function cached(upstream, kind, beforeUpstream, headers) {
  const hit = fresh(upstream);
  if (hit) return hit.body;
  try {
    if (beforeUpstream) await beforeUpstream();
    const body = await upstreamGet(upstream, kind, headers);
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
async function ctaBus(url, env, ctx) {
  const key = needKey(env, 'CTA_BUS_KEY');
  const stops = stopList(url, 10);
  const stale = stops.filter((s) => !fresh('bus:' + s));
  if (stale.length) {
    let j;
    try {
      await spend('bus', env, ctx);
      j = await upstreamGet('https://www.ctabustracker.com/bustime/api/v3/getpredictions?format=json&key=' +
        encodeURIComponent(key) + '&stpid=' + stale.join(','));
    } catch (e) {
      // CTA unreachable (or paused): fall back to recent answers if every stop has one.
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

async function ctaTrain(url, env, ctx) {
  const key = needKey(env, 'CTA_TRAIN_KEY');
  const stop = stopParam(url);
  const j = await cached('https://lapi.transitchicago.com/api/1.0/ttarrivals.aspx?outputType=JSON&key=' +
    encodeURIComponent(key) + '&stpid=' + stop, 'json', () => spend('train', env, ctx));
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
  // Metra accepts the key as a bearer token or an api_token parameter; the
  // header keeps it out of URLs. Metra updates this feed every 30 seconds.
  const url = env.METRA_TRIPUPDATES_URL || 'https://gtfspublic.metrarr.com/gtfs/public/tripupdates';
  const bytes = await cached(url, 'bytes', null, { Authorization: 'Bearer ' + token });
  let feed;
  try { feed = decodeFeed(bytes); } catch (e) { throw new Error('Metra sent an unreadable feed'); }
  // Only the lines in the planner's area; keeps the answer small.
  const lines = ['ME', 'RI'];
  return {
    at: Date.now(),
    feed_time: feed.time,     // FeedHeader.timestamp (POSIX s), for staleness
    trips: feed.trips.filter((t) => lines.includes(t.route) || lines.some((l) => t.id.startsWith(l + '_'))),
  };
}

// ---------------------------------------------------------------------------
// Minimal GTFS-realtime protobuf decoder (FeedMessage -> header timestamp and
// trip updates). Field numbers from gtfs-realtime.proto. Each trip comes out
// as { id, route, date, rel, stops }: date is TripDescriptor.start_date
// (YYYYMMDD), rel its schedule_relationship (0 SCHEDULED, 1 ADDED,
// 2 UNSCHEDULED, 3 CANCELED, ...), and each stop is [stop_id, arrival time,
// arrival delay, departure time, departure delay, stop_sequence, rel] with
// rel the StopTimeUpdate schedule_relationship (0 SCHEDULED, 1 SKIPPED,
// 2 NO_DATA). Missing values are null.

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
  let time = null;
  const r = reader(buf, 0, buf.length);
  try {
    while (r.more()) {
      const [f, wt] = r.tag();
      if (f === 1 && wt === 2) {                   // header
        const h = reader(buf, ...r.bytes());
        while (h.more()) {
          const [g, w] = h.tag();
          if (g === 3 && w === 0) time = int64(h.varint());   // timestamp
          else h.skip(w);
        }
      } else if (f === 2 && wt === 2) {            // entity
        const t = decodeEntity(buf, r.bytes());
        if (t) out.push(t);
      } else r.skip(wt);
    }
  } catch (e) {
    if (!out.length) throw e;
  }
  return { time, trips: out };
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
  const t = { id: '', route: '', date: null, rel: 0, stops: [] };
  while (r.more()) {
    const [f, wt] = r.tag();
    if (f === 1 && wt === 2) {                     // trip descriptor
      const d = reader(buf, ...r.bytes());
      while (d.more()) {
        const [g, w] = d.tag();
        if (g === 1 && w === 2) t.id = str(buf, d.bytes());
        else if (g === 5 && w === 2) t.route = str(buf, d.bytes());
        else if (g === 3 && w === 2) t.date = str(buf, d.bytes());          // start_date
        else if (g === 4 && w === 0) t.rel = Number(d.varint());           // schedule_relationship
        else d.skip(w);
      }
    } else if (f === 2 && wt === 2) {              // stop_time_update
      const u = reader(buf, ...r.bytes());
      // [stop_id, arrival time, arrival delay, departure time, departure delay, stop_sequence, rel]
      const row = ['', null, null, null, null, null, 0];
      while (u.more()) {
        const [g, w] = u.tag();
        if (g === 4 && w === 2) row[0] = str(buf, u.bytes());
        else if (g === 1 && w === 0) row[5] = Number(u.varint());           // stop_sequence
        else if (g === 5 && w === 0) row[6] = Number(u.varint());           // schedule_relationship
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
      if (row[0] || row[5] != null) t.stops.push(row);
    } else r.skip(wt);
  }
  return t;
}
