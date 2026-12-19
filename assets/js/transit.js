/* U of C Transit: schedule-based trip options between Hyde Park and
 * downtown (Metra Electric, CTA, UGo), with one-transfer trips, live UGo
 * shuttle positions, and (when a live proxy is configured) live CTA and
 * Metra arrivals.
 * Schedule data: assets/transit/schedule.json, built by
 * scripts/transit/build_transit_data.py. Live arrivals: the Cloudflare
 * Worker in workers/transit-live. No build step; plain ES2017. */
(function () {
  'use strict';

  var TZ = 'America/Chicago';
  var WALK_MPS = 1.3;          // walking speed, m/s
  var DETOUR = 1.25;           // street grid vs straight line
  var MAX_WALK_S = 20 * 60;    // longest walk to/from a stop
  var HORIZON_S = 3 * 3600;    // how far ahead to look for departures
  var NEAR_M = 450;            // "departures near start" radius
  var XFER_M = 400;            // longest walk between stops when transferring
  var XFER_BUFFER_S = 120;     // slack to make a connection
  var MAX_XFER_OPTS = 4;       // transfer trips to list
  var XFER_WORTH_S = 5 * 60;   // a transfer must save this much to be listed
  var MAX_WALK_ONLY_S = 30 * 60; // offer "walk the whole way" only up to this
  // Phones, upright or on their side; matches the phone rules in transit.css.
  var PHONE_MQ = '(max-width: 600px), (max-height: 500px) and (pointer: coarse)';
  var PASSIO = 'https://passiogo.com/mapGetData.php';
  var PASSIO_SYSTEM = '1068';  // University of Chicago
  var LIVE_POLL_MS = 45000;    // CTA and Metra update about every 30 s
  // Live arrivals: refetch a stop at most this often. A little under
  // LIVE_POLL_MS, so the answer from one tick counts as old by the next.
  var RT_TTL_MS = LIVE_POLL_MS - 5000;
  var LIVE_URL = String(window.TRANSIT_LIVE_URL || '').replace(/\/+$/, '');
  var STORE = 'uoc-transit-v1';

  // short: the name used on phones, where the lists are narrow.
  var PLACES = [
    { group: 'Hyde Park', id: 'upc', short: 'UPC', name: 'UPC (University Park Condos, 55th St)', lat: 41.79530, lon: -87.58930 },
    { group: 'Hyde Park', id: 'jones', short: 'Jones Lab', name: 'Statistics (Jones Lab)', lat: 41.79020, lon: -87.60037 },
    { group: 'Hyde Park', id: 'ratner', short: 'Ratner', name: 'Ratner Athletics Center', lat: 41.79430, lon: -87.60150 },
    { group: 'Hyde Park', id: 'ida', name: 'Ida Noyes Hall', lat: 41.78800, lon: -87.59560 },
    { group: 'Hyde Park', id: 'logan', short: 'Logan', name: 'Logan Center for the Arts', lat: 41.78540, lon: -87.60380 },
    { group: 'Hyde Park', id: 'dsi', short: 'DSI', name: 'Data Science Institute (Suzuki Center)', lat: 41.79570, lon: -87.59870 },
    { group: 'Downtown', id: 'loop', short: 'The Loop', name: 'The Loop (Millennium Park)', lat: 41.88260, lon: -87.62260 },
    { group: 'Downtown', id: 'magmile', short: 'Mag Mile', name: 'Magnificent Mile (Michigan & Chicago)', lat: 41.89680, lon: -87.62440 },
    { group: 'Downtown', id: 'union', name: 'Union Station', lat: 41.87860, lon: -87.64030 },
    { group: 'Downtown', id: 'navy', name: 'Navy Pier', lat: 41.89170, lon: -87.60860 },
    { group: 'Downtown', id: 'chinatown', short: 'Chinatown', name: 'Chinatown (Wentworth & Cermak)', lat: 41.85260, lon: -87.63200 }
  ];

  var D = null;              // schedule data
  var state = {
    from: null, to: null,    // {id, name, lat, lon}
    tab: 'trip',
    selected: 0,
    selKey: null,            // identifies the selected option across re-plans
    focus: false,            // show only the selected trip on the map
    results: [],
    live: { ok: false, buses: [], byRoute: {}, at: null, err: null }
  };
  var hlRenderer, map, tiles, layers = {}, pins = {}, highlight, busLayer, ctaBusLayer, focusBusLayer, focusCtl, openStopPopup;
  var activeCache = {};
  var rt = {};               // live arrivals cache: key -> {at, busy, data, err}
  var rtUsed = {};           // keys asked for during the current render
  var $ = function (id) { return document.getElementById(id); };

  // ---------------------------------------------------------------- time --

  function chicagoNow() {
    var f = new Intl.DateTimeFormat('en-US', {
      timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
    });
    var p = {};
    f.formatToParts(new Date()).forEach(function (x) { p[x.type] = x.value; });
    return { y: +p.year, m: +p.month, d: +p.day, t: (+p.hour % 24) * 3600 + (+p.minute) * 60 + (+p.second) };
  }

  // A query moment: service-day key, previous day key, weekday indexes, secs.
  function moment(y, m, d, t) {
    var day = new Date(Date.UTC(y, m - 1, d));
    var prev = new Date(Date.UTC(y, m - 1, d - 1)), next = new Date(Date.UTC(y, m - 1, d + 1));
    return {
      key: dayKey(day), wd: (day.getUTCDay() + 6) % 7, prevKey: dayKey(prev), prevWd: (prev.getUTCDay() + 6) % 7,
      nextKey: dayKey(next), nextWd: (next.getUTCDay() + 6) % 7, t: t
    };
  }
  function dayKey(dt) {
    return '' + dt.getUTCFullYear() + pad(dt.getUTCMonth() + 1) + pad(dt.getUTCDate());
  }
  function pad(n) { return (n < 10 ? '0' : '') + n; }

  function isNow() { return $('tr-when-mode').value !== 'at' || !$('tr-when').value; }

  function queryMoment() {
    if (!isNow()) {
      var v = $('tr-when').value.match(/(\d+)-(\d+)-(\d+)T(\d+):(\d+)/);
      if (v) return moment(+v[1], +v[2], +v[3], +v[4] * 3600 + +v[5] * 60);
    }
    var n = chicagoNow();
    return moment(n.y, n.m, n.d, n.t);
  }

  // ---- typed "leave at" time and date ----
  function fmtDate(y, m, d) { return m + '/' + d + '/' + y; }
  // "11:30 pm", "1130p", "11.30", "23:30", "noon" -> secs after midnight, or
  // null. Without am/pm, 1-12 is the next time it comes round from now if the
  // date is today, else 7-11 morning and 12-6 afternoon.
  function parseTime(str, today) {
    var s = String(str || '').trim().toLowerCase().replace(/\s+/g, '').replace(/\./g, ':').replace(/:$/, '');
    if (s === 'noon') return 12 * 3600;
    if (s === 'midnight') return 0;
    var m = s.match(/^(\d{1,2})(?::?(\d{2}))?(a|p|am|pm|a:m|p:m)?$/);
    if (!m) return null;
    var h = +m[1], min = m[2] ? +m[2] : 0, ap = m[3] ? m[3][0] : '';
    if (min > 59 || h > 23 || (ap && (h < 1 || h > 12))) return null;
    if (ap) h = h % 12 + (ap === 'p' ? 12 : 0);
    else if (h >= 1 && h <= 12) {
      var am = (h % 12) * 3600 + min * 60, pm = am + 12 * 3600;
      if (today) {
        var now = chicagoNow().t - 30 * 60;   // a little in the past still counts
        h = am >= now ? h % 12 : pm >= now ? h % 12 + 12 : h % 12;
      } else h = h >= 7 && h <= 11 ? h : h % 12 + 12;
    }
    return h * 3600 + min * 60;
  }
  // "12/19", "12/19/26", "12-19-2026", "2026-12-19", "today", "tomorrow", or
  // empty (today) -> {y, m, d}, or null.
  function parseDate(str) {
    var s = String(str || '').trim().toLowerCase(), n = chicagoNow();
    var day = function (add) { var t = new Date(Date.UTC(n.y, n.m - 1, n.d + add)); return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() }; };
    if (!s || s === 'today') return day(0);
    if (/^(tomorrow|tmrw?|tom)$/.test(s)) return day(1);
    var y, mo, d, m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
    if (m) { y = +m[1]; mo = +m[2]; d = +m[3]; }
    else if ((m = s.match(/^(\d{1,2})[-/.](\d{1,2})(?:[-/.](\d{2}|\d{4}))?$/))) {
      mo = +m[1]; d = +m[2]; y = m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : n.y;
    } else return null;
    var t = new Date(Date.UTC(y, mo - 1, d));
    return t.getUTCMonth() === mo - 1 && t.getUTCDate() === d ? { y: y, m: mo, d: d } : null;
  }
  // Reads both boxes into #tr-when, tidies them, and flags what can't be read.
  function applyWhen() {
    var date = parseDate($('tr-date').value), n = chicagoNow();
    var today = date && date.y === n.y && date.m === n.m && date.d === n.d;
    var t = parseTime($('tr-time').value, today);
    $('tr-time').setAttribute('aria-invalid', String(t == null));
    $('tr-date').setAttribute('aria-invalid', String(!date));
    var err = t == null ? 'Type a time like 11:30 PM or 23:30.' : !date ? 'Type a date like 12/19, or leave it empty for today.' : '';
    $('tr-when-err').textContent = err;
    $('tr-when-err').hidden = !err;
    if (err) { $('tr-when').value = ''; return; }
    // No date and a time already past today: tomorrow, shown in the date box.
    var blank = !$('tr-date').value.trim();
    if (blank && t < n.t - 30 * 60) { date = parseDate('tomorrow'); blank = false; }
    $('tr-time').value = fmtTime(t);
    $('tr-date').value = blank ? '' : fmtDate(date.y, date.m, date.d);
    $('tr-when').value = date.y + '-' + pad(date.m) + '-' + pad(date.d) + 'T' + pad(Math.floor(t / 3600)) + ':' + pad(Math.floor(t % 3600 / 60));
  }

  function fmtTime(s) {
    s = ((s % 86400) + 86400) % 86400;
    var h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
    return ((h + 11) % 12 + 1) + ':' + pad(m) + (h < 12 ? ' AM' : ' PM');
  }
  function fmtMin(s) {
    var m = Math.max(0, Math.round(s / 60));
    if (m < 60) return m + ' min';
    return Math.floor(m / 60) + ' h ' + pad(m % 60) + ' min';
  }
  function fmtIn(s) {
    var m = Math.round(s / 60);
    if (m <= 0) return 'now';
    return 'in ' + fmtMin(s);
  }

  function activeServices(key, wd) {
    var ck = key;
    if (activeCache[ck]) return activeCache[ck];
    var set = new Set();
    D.services.forEach(function (s, i) {
      var days = s[0], start = s[1], end = s[2], add = s[3], rem = s[4];
      var on = start <= key && key <= end && days[wd] === '1' && rem.indexOf(key) < 0;
      if (add.indexOf(key) >= 0) on = true;
      if (on) set.add(i);
    });
    activeCache[ck] = set;
    return set;
  }

  // Service-day frames: yesterday's covers trips coded past 24:00; late in
  // the evening tomorrow's covers owl trips that start after midnight.
  function frames(q) {
    var fr = [
      { set: activeServices(q.key, q.wd), off: 0 },
      { set: activeServices(q.prevKey, q.prevWd), off: -86400 }
    ];
    if (q.t + HORIZON_S + 3600 > 86400) fr.push({ set: activeServices(q.nextKey, q.nextWd), off: 86400 });
    return fr;
  }

  // Trip encoding: [svc, dep0, (arr_i - dep_{i-1}, dep_i - arr_i)...]
  function decode(enc, n) {
    var dep = new Array(n), arr = new Array(n);
    dep[0] = arr[0] = enc[1];
    for (var i = 1, k = 2; i < n; i++, k += 2) {
      arr[i] = dep[i - 1] + enc[k];
      dep[i] = arr[i] + enc[k + 1];
    }
    // Metra trips add their GTFS trip_id and stop_sequence numbers.
    return { dep: dep, arr: arr, id: enc.length > 2 * n ? enc[2 * n] : null, seq: enc.length > 2 * n + 1 ? enc[2 * n + 1] : null };
  }
  // What a leg needs to find its own trip in a live feed, or null.
  function tripRef(tm, off) { return tm.id ? { id: tm.id, seq: tm.seq, off: off } : null; }
  // False for a trip its agency's live feed says is canceled (Metra may
  // announce those hours ahead): the planner then offers the next one.
  function runs(tm, off) {
    if (!tm.id || !liveOn()) return true;
    var rt = metraRT(), T = rt && !rt.stale && rt.byTrip[tm.id];
    if (!T || T.rel !== 3) return true;
    var sd = serviceDay(off);
    return !!(T.date && sd && T.date !== sd);
  }

  // Calls fn(times, offset) for each active trip of p that could matter
  // between T and T + horizon.
  function eachTrip(p, fr, T, horizon, fn) {
    var n = p.s.length;
    fr.forEach(function (f) {
      for (var t = 0; t < p.t.length; t++) {
        var enc = p.t[t];
        if (enc[1] + f.off > T + horizon) break;
        if (!f.set.has(enc[0])) continue;
        fn(decode(enc, n), f.off);
      }
    });
  }

  // ----------------------------------------------------------------- geo --

  function meters(aLat, aLon, bLat, bLon) {
    var R = 6371000, r = Math.PI / 180;
    var dLat = (bLat - aLat) * r, dLon = (bLon - aLon) * r;
    var x = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(aLat * r) * Math.cos(bLat * r) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.asin(Math.sqrt(x));
  }
  function walkSecs(a, lat, lon) {
    return Math.round(meters(a.lat, a.lon, lat, lon) * DETOUR / WALK_MPS);
  }
  function flag(p, i) { return p.f ? p.f[i] : 0; }

  // Stops within XFER_M of stop s (itself included), with walking time.
  var nbCache = [];
  function neighbors(s) {
    if (nbCache[s]) return nbCache[s];
    var a = D.stops[s], out = [[s, 0]];
    for (var k = 0; k < D.stops.length; k++) {
      if (k === s) continue;
      var b = D.stops[k], m = meters(a[1], a[2], b[1], b[2]);
      if (m <= XFER_M) out.push([k, Math.round(m * DETOUR / WALK_MPS)]);
    }
    return (nbCache[s] = out);
  }

  // Per stop index of pattern p: walking secs from point A (can board), or -1.
  function originWalks(p, A) {
    var w = new Array(p.s.length), any = false;
    for (var i = 0; i < p.s.length; i++) {
      w[i] = -1;
      if (i === p.s.length - 1 || (flag(p, i) & 1)) continue;
      var st = D.stops[p.s[i]], s = walkSecs(A, st[1], st[2]);
      if (s <= MAX_WALK_S) { w[i] = s; any = true; }
    }
    return any ? w : null;
  }
  // Per stop index: walking secs to point B (can get off), or -1.
  function destWalks(p, B) {
    var w = new Array(p.s.length), any = false;
    for (var i = 0; i < p.s.length; i++) {
      w[i] = -1;
      if (i === 0 || (flag(p, i) & 2)) continue;
      var st = D.stops[p.s[i]], s = walkSecs(B, st[1], st[2]);
      if (s <= MAX_WALK_S) { w[i] = s; any = true; }
    }
    return any ? w : null;
  }

  // ------------------------------------------------------------- planner --
  //
  // An option is { legs: [{pi, i, j, dep, arr}], wo, walks: [transfer walk
  // secs], wd, leave, arrive }: walk wo to the first leg, ride each leg,
  // walk between legs, then walk wd. arrive includes the final walk.

  // Direct (one-vehicle) options from A to B, grouped by route.
  function planDirect(A, B, q) {
    var T = q.t, fr = frames(q);
    var byRoute = {};
    D.patterns.forEach(function (p, pi) {
      var ow = originWalks(p, A), dw = ow && destWalks(p, B);
      if (!dw) return;
      eachTrip(p, fr, T, HORIZON_S, function (tm, off) {
        if (!runs(tm, off)) return;
        var best = null, bi = -1, bLeave = -Infinity;
        for (var k = 0; k < p.s.length; k++) {
          if (bi >= 0 && dw[k] >= 0) {
            var arrive = tm.arr[k] + off + dw[k];
            if (!best || arrive < best.arrive) {
              best = { legs: [{ pi: pi, i: bi, j: k, dep: tm.dep[bi] + off, arr: tm.arr[k] + off, trip: tripRef(tm, off) }], wo: ow[bi], walks: [], wd: dw[k], leave: bLeave, arrive: arrive };
            }
          }
          if (ow[k] >= 0) {
            var dep = tm.dep[k] + off;
            // Of the stops this bus passes, board where you can leave latest.
            if (dep >= T + ow[k] && dep <= T + HORIZON_S && dep - ow[k] > bLeave) { bi = k; bLeave = dep - ow[k]; }
          }
        }
        if (best) (byRoute[p.r] = byRoute[p.r] || []).push(best);
      });
    });

    return Object.keys(byRoute).map(function (r) {
      var opts = byRoute[r].sort(function (x, y) { return x.arrive - y.arrive || y.leave - x.leave; });
      var seen = {}, uniq = [];
      opts.forEach(function (o) { if (!seen[o.legs[0].dep]) { seen[o.legs[0].dep] = 1; uniq.push(o); } });
      var best = uniq[0];
      // Later departures, skipping any that a later-leaving trip beats (expresses overtake locals).
      var later = uniq.filter(function (o) { return o.leave > best.leave; })
        .sort(function (x, y) { return x.leave - y.leave; });
      later = later.filter(function (o, n) {
        return !later.slice(n + 1).some(function (x) { return x.arrive <= o.arrive; });
      });
      return { routes: [D.routes[r]], best: best, later: later.slice(0, 3) };
    });
  }

  // Trips with exactly one transfer: ride route r1, walk (up to XFER_M) to
  // a stop of another route r2, ride r2 to near B. Best per (r1, r2) pair.
  function planTransfers(A, B, q) {
    var T = q.t, fr = frames(q), HZ = HORIZON_S + 3600;

    // 1. Earliest arrival at every stop reachable by one ride from A, per route.
    var first = {};
    D.patterns.forEach(function (p, pi) {
      var ow = originWalks(p, A);
      if (!ow) return;
      var lab = first[p.r] = first[p.r] || {};
      eachTrip(p, fr, T, HORIZON_S, function (tm, off) {
        if (!runs(tm, off)) return;
        var bi = -1, bLeave = -Infinity;
        for (var k = 0; k < p.s.length; k++) {
          if (bi >= 0 && !(flag(p, k) & 2)) {
            var arr = tm.arr[k] + off, s = p.s[k], cur = lab[s];
            if (!cur || arr < cur.arr || (arr === cur.arr && bLeave > cur.leave)) {
              lab[s] = { pi: pi, i: bi, j: k, dep: tm.dep[bi] + off, arr: arr, wo: ow[bi], leave: bLeave, trip: tripRef(tm, off) };
            }
          }
          if (ow[k] >= 0) {
            var dep = tm.dep[k] + off;
            if (dep >= T + ow[k] && dep <= T + HORIZON_S && dep - ow[k] > bLeave) { bi = k; bLeave = dep - ow[k]; }
          }
        }
      });
    });

    // 2. When you could be ready to board at each stop, after a short walk.
    var ready = {};
    Object.keys(first).forEach(function (r1) {
      var rd = ready[r1] = {};
      Object.keys(first[r1]).forEach(function (s) {
        var lab = first[r1][s];
        neighbors(+s).forEach(function (nb) {
          var t = lab.arr + nb[1] + XFER_BUFFER_S, c = rd[nb[0]];
          if (!c || t < c.t) rd[nb[0]] = { t: t, lab: lab, w: nb[1] };
        });
      });
    });

    // 3. Second ride, on a different route, to near B.
    var combos = {};
    D.patterns.forEach(function (p, pi) {
      var dw = destWalks(p, B);
      if (!dw) return;
      Object.keys(ready).forEach(function (r1) {
        if (+r1 === p.r) return;
        var rd = ready[r1], can = false;
        for (var i = 0; i < p.s.length - 1; i++) if (rd[p.s[i]] && !(flag(p, i) & 1)) { can = true; break; }
        if (!can) return;
        eachTrip(p, fr, T, HZ, function (tm, off) {
          if (!runs(tm, off)) return;
          var bi = -1, bInfo = null;
          for (var k = 0; k < p.s.length; k++) {
            if (bi >= 0 && dw[k] >= 0) {
              var arrive = tm.arr[k] + off + dw[k], key = r1 + '|' + p.r, c = combos[key];
              if (!c || arrive < c.arrive || (arrive === c.arrive && bInfo.lab.leave > c.leave)) {
                combos[key] = {
                  r1: +r1, xs: p.s[bi], legs: [bInfo.lab, { pi: pi, i: bi, j: k, dep: tm.dep[bi] + off, arr: tm.arr[k] + off, trip: tripRef(tm, off) }],
                  wo: bInfo.lab.wo, walks: [bInfo.w], wd: dw[k], leave: bInfo.lab.leave, arrive: arrive
                };
              }
            }
            var rk = rd[p.s[k]];
            if (rk && k < p.s.length - 1 && !(flag(p, k) & 1) && tm.dep[k] + off >= rk.t &&
                (bi < 0 || rk.lab.leave > bInfo.lab.leave)) { bi = k; bInfo = rk; }
          }
        });
      });
    });

    // 4. The fastest first ride may then wait a long time; take the latest
    //    first ride that still makes the same connection.
    return Object.keys(combos).map(function (key) {
      var c = combos[key], l2 = c.legs[1];
      var later = latestFeeder(c.r1, c.xs, l2.dep, A, q);
      if (later && later.lab.leave > c.leave) {
        c.legs[0] = later.lab; c.walks = [later.w]; c.wo = later.lab.wo; c.leave = later.lab.leave;
      }
      return { routes: [D.routes[c.r1], D.routes[D.patterns[l2.pi].r]], best: c, later: [] };
    });
  }

  // Latest-leaving ride on route r1 from A that reaches a stop near xs by
  // `deadline` (the connecting departure from xs).
  function latestFeeder(r1, xs, deadline, A, q) {
    var T = q.t, fr = frames(q), near = {}, best = null;
    neighbors(xs).forEach(function (nb) { near[nb[0]] = nb[1]; });
    D.patterns.forEach(function (p, pi) {
      if (p.r !== r1) return;
      var ow = originWalks(p, A);
      if (!ow) return;
      eachTrip(p, fr, T, HORIZON_S, function (tm, off) {
        if (!runs(tm, off)) return;
        var bi = -1, bLeave = -Infinity;
        for (var k = 0; k < p.s.length; k++) {
          var w = near[p.s[k]];
          if (bi >= 0 && w !== undefined && !(flag(p, k) & 2) && tm.arr[k] + off + w + XFER_BUFFER_S <= deadline) {
            if (!best || bLeave > best.lab.leave || (bLeave === best.lab.leave && w < best.w)) {
              best = { lab: { pi: pi, i: bi, j: k, dep: tm.dep[bi] + off, arr: tm.arr[k] + off, wo: ow[bi], leave: bLeave, trip: tripRef(tm, off) }, w: w };
            }
          }
          if (ow[k] >= 0) {
            var dep = tm.dep[k] + off;
            if (dep >= T + ow[k] && dep <= T + HORIZON_S && dep - ow[k] > bLeave) { bi = k; bLeave = dep - ow[k]; }
          }
        }
      });
    });
    return best;
  }

  // All options: direct routes, plus transfer trips that no simpler or
  // better option beats (leaves no earlier and arrives no later).
  function plan(A, B, q) {
    var T = q.t, walkOnly = walkSecs(A, B.lat, B.lon);
    var direct = planDirect(A, B, q).filter(function (g) { return g.best.arrive < T + walkOnly; });
    var xfer = planTransfers(A, B, q).filter(function (g) { return g.best.arrive < T + walkOnly; });
    direct.concat(xfer).forEach(function (g) {
      g.status = g.routes.map(function (r, n) { return liveStatus(r, g.best.legs[n].dep - T); });
      g.off = g.status.indexOf('off') >= 0;
    });
    // A shuttle the tracker shows is not running (e.g. on a break) is not an option.
    direct = direct.filter(function (g) { return !g.off; });
    xfer = xfer.filter(function (g) { return !g.off; });
    var running = direct.filter(function (g) { return !g.off; });
    // x beats y if it leaves no earlier and arrives no later; an option with
    // more transfers also has to win by XFER_WORTH_S to be worth listing.
    var beats = function (x, y) {
      var a = x.best, b = y.best, slack = x.routes.length < y.routes.length ? XFER_WORTH_S : 0;
      return x.routes.length <= y.routes.length && a.leave + slack >= b.leave && a.arrive <= b.arrive + slack &&
        (slack > 0 || a.leave > b.leave || a.arrive < b.arrive);
    };
    // Transfer trips that arrive much later than the fastest option are noise.
    var fastest = Math.min.apply(null, running.concat(xfer.filter(function (g) { return !g.off; }))
      .map(function (g) { return g.best.arrive; }).concat([T + walkOnly]));
    // Direct rides to compare against: each route's first trip and its later
    // departures, so a transfer is dropped when simply catching a later
    // direct trip does as well (e.g. a short ride to a station you can walk to).
    var directTrips = [];
    running.forEach(function (x) {
      [x.best].concat(x.later).forEach(function (o) { directTrips.push({ routes: x.routes, best: o }); });
    });
    xfer = xfer.filter(function (g) { return g.best.arrive <= fastest + 30 * 60 && !directTrips.some(function (x) { return beats(x, g); }); })
      .sort(function (x, y) { return x.off - y.off || x.best.arrive - y.best.arrive; });
    xfer = xfer.filter(function (g, n) {
      return !xfer.slice(0, n).some(function (x) { return !x.off && beats(x, g); });
    }).slice(0, MAX_XFER_OPTS);
    var groups = direct.concat(xfer);
    groups.sort(function (x, y) { return x.off - y.off || x.best.arrive - y.best.arrive || x.routes.length - y.routes.length; });
    return { groups: groups, walk: walkOnly, T: T };
  }

  // UGo schedules in the feed ignore breaks, so lean on the live tracker:
  // a shuttle route with no tracked bus in the next hour is marked off.
  // Only a recent tracker answer counts; without one, trust the schedule.
  function liveStatus(route, wait) {
    if (!liveFresh() || route.mode === 'rail') return 'sched';
    var n = state.live.byRoute[route.agency + ':' + norm(route.long)] || 0;
    if (n > 0) return route.agency === 'ugo' ? 'live' : 'live-cta';
    return route.agency === 'ugo' && wait < 3600 && !state.live.unmatched ? 'off' : 'sched';
  }
  function norm(s) { return (s || '').toLowerCase().replace(/[^a-z0-9]/g, ''); }

  // Next departures from stops near a point, one row per route+headsign.
  function nearby(A, q, radius) {
    var T = q.t, fr = frames(q), rows = {};
    D.patterns.forEach(function (p) {
      var bestI = -1, bestD = Infinity;
      for (var i = 0; i < p.s.length - 1; i++) {
        if (flag(p, i) & 1) continue;
        var st = D.stops[p.s[i]], d = meters(A.lat, A.lon, st[1], st[2]);
        if (d < radius && d < bestD) { bestD = d; bestI = i; }
      }
      if (bestI < 0) return;
      var key = p.r + '|' + p.h, row = rows[key];
      if (!row) row = rows[key] = { route: D.routes[p.r], head: p.h, stop: p.s[bestI], dist: bestD, deps: [] };
      else if (bestD < row.dist) { row.stop = p.s[bestI]; row.dist = bestD; }
      collectDeps(p, bestI, fr, T, row.deps);
    });
    return Object.keys(rows).map(function (k) {
      var r = rows[k];
      r.deps = uniqSorted(r.deps).slice(0, 4);
      return r;
    }).filter(function (r) { return r.deps.length; })
      .sort(function (a, b) { return a.deps[0] - b.deps[0]; });
  }

  function collectDeps(p, i, fr, T, out, horizon) {
    horizon = horizon || HORIZON_S;
    eachTrip(p, fr, T, horizon, function (tm, off) {
      var dep = tm.dep[i] + off;
      if (dep >= T && dep <= T + horizon) out.push(dep);
    });
  }
  function uniqSorted(a) {
    a.sort(function (x, y) { return x - y; });
    return a.filter(function (x, i) { return i === 0 || x !== a[i - 1]; });
  }

  // ------------------------------------------------------ live arrivals --
  //
  // Via the transit-live Worker (window.TRANSIT_LIVE_URL). Each stop is
  // fetched on demand, at most every RT_TTL_MS, and only for "Leave: Now".

  function liveOn() { return !!LIVE_URL && isNow() && D && D.stops[0] && D.stops[0].length > 4; }

  // The UGo tracker's last answer, if it is recent enough to act on. After a
  // run of failed polls the old answer is no longer used for planning or the map.
  var LIVE_STALE_MS = 3 * 60000;
  function liveFresh() { return state.live.ok && Date.now() - (state.live.okAt || 0) < LIVE_STALE_MS; }

  // Each feed (CTA bus, CTA train, Metra) fails on its own: a failed request
  // leaves its stops schedule-only, keeps a recent answer for up to RT_KEEP_MS,
  // and is retried later and later (RT_RETRY_MS doubling up to RT_RETRY_MAX_MS).
  // A feed the Worker says is not set up (missing key) is not asked again.
  var RT_KEEP_MS = 3 * 60000, RT_RETRY_MS = 90000, RT_RETRY_MAX_MS = 10 * 60000, RT_TIMEOUT_MS = 12000, RT_PAUSED_RETRY_MS = 30 * 60000;
  var rtOff = {};            // feed -> reason, for feeds that are not set up
  var rtPausedUntil = {};    // feed -> time; the Worker paused it for the day
  var rtPausedWhy = {};      // feed -> the Worker's reason
  var RT_FEEDS = { 'cta-bus': 'CTA bus times', 'cta-train': 'CTA train times', metra: 'Metra delays', 'ugo-eta': 'UGo shuttle times' };
  function rtFeed(key) { return key.split(':')[0]; }

  function rtEntry(key) {
    rtUsed[key] = 1;
    return rt[key] || (rt[key] = { at: 0, okAt: 0, wait: 0, busy: false, data: null, err: null });
  }
  function rtStale(key, e) {
    var f = rtFeed(key);
    if (rtOff[f] || Date.now() < (rtPausedUntil[f] || 0)) return false;
    return !e.busy && Date.now() - e.at > (e.err ? e.wait : RT_TTL_MS);
  }
  function rtDone(key, e, data, err) {
    var now = Date.now();
    e.at = now;
    e.busy = false;
    if (!err) { e.data = data; e.err = null; e.okAt = now; e.wait = 0; delete rtPausedUntil[rtFeed(key)]; return; }
    e.err = errMsg(err);
    if (err.off) rtOff[rtFeed(key)] = e.err;
    // The whole feed is paused, not just this stop.
    if (err.paused) { rtPausedUntil[rtFeed(key)] = now + RT_PAUSED_RETRY_MS; rtPausedWhy[rtFeed(key)] = e.err; }
    if (now - e.okAt > RT_KEEP_MS) e.data = null;
    // Paused for the day to stay within CTA's limit: look again now and then.
    e.wait = Math.min(Math.max(2 * e.wait, RT_RETRY_MS), RT_RETRY_MAX_MS);
  }
  function liveFetch(path) {
    var ctl = window.AbortController ? new AbortController() : null;
    var timer = ctl && setTimeout(function () { ctl.abort(); }, RT_TIMEOUT_MS);
    return fetch(LIVE_URL + path, ctl ? { signal: ctl.signal } : {}).then(function (r) {
      return r.text().then(function (t) {
        var j = null;
        try { j = JSON.parse(t); } catch (e) { /* not JSON: an error page */ }
        if (!r.ok || !j) {
          var err = new Error((j && j.error) || 'HTTP ' + r.status);
          err.off = !!(j && j.off);
          err.paused = !!(j && j.paused);
          throw err;
        }
        return j;
      });
    }, function (e) {
      throw new Error(e && e.name === 'AbortError' ? 'no answer in time' : 'could not reach the live server');
    }).then(function (j) { clearTimeout(timer); return j; }, function (e) { clearTimeout(timer); throw e; });
  }
  function errMsg(err) { return (err && err.message) || 'network error'; }

  function rtGet(key, path, parse) {
    if (!liveOn()) return null;
    var e = rtEntry(key);
    if (rtStale(key, e)) {
      e.busy = true;
      liveFetch(path).then(parse)
        .then(function (d) { rtDone(key, e, d, null); }, function (err) { rtDone(key, e, null, err); })
        .then(rtChanged);
    }
    return e.data;
  }

  // Bus Tracker answers up to 10 stops per request, so the bus stops one
  // render asks about are gathered and fetched together just after it.
  var busWant = {}, busTimer = null;
  function busGet(id) {
    if (!liveOn()) return null;
    var key = 'cta-bus:' + id, e = rtEntry(key);
    if (rtStale(key, e)) {
      e.busy = true;
      busWant[id] = 1;
      if (!busTimer) busTimer = setTimeout(busFlush, 0);
    }
    return e.data;
  }
  function busFlush() {
    busTimer = null;
    var ids = Object.keys(busWant);
    busWant = {};
    for (var i = 0; i < ids.length; i += 10) busBatch(ids.slice(i, i + 10));
  }
  function busBatch(ids) {
    liveFetch('/cta/bus?stop=' + ids.map(encodeURIComponent).join(',')).then(function (j) {
      var by = {};
      arr(j && j.prd).forEach(function (p) { if (p) (by[p.stp] = by[p.stp] || []).push(p); });
      return ids.map(function (id) { return ctaParse({ prd: by[id] || [] }); });
    }).then(function (lists) {
      ids.forEach(function (id, k) { rtDone('cta-bus:' + id, rt['cta-bus:' + id], lists[k], null); });
    }, function (err) {
      ids.forEach(function (id) { rtDone('cta-bus:' + id, rt['cta-bus:' + id], null, err); });
    }).then(rtChanged);
  }

  // UGo shuttle arrival times from Passio GO: the request its own app uses
  // (undocumented; found by testing in Dec 2026). Passio's stop ids and
  // route group ids are the ones in our timetable (its GTFS). Every UGo stop
  // a render asks about goes in one request, straight from the browser, as
  // the shuttle positions already do. Answers: { ETAs: { stopId: [{ etaUtc,
  // secondsSpent, routeGroupId, routeId, busName, outdated, OOS }] } }; a stop
  // with nothing coming may be missing or listed under "0000".
  var ugoWant = {}, ugoTimer = null;
  function ugoGet(id) {
    if (!liveOn()) return null;
    var key = 'ugo-eta:' + id, e = rtEntry(key);
    if (rtStale(key, e)) {
      e.busy = true;
      ugoWant[id] = 1;
      if (!ugoTimer) ugoTimer = setTimeout(ugoFlush, 0);
    }
    return e.data;
  }
  function ugoFlush() {
    ugoTimer = null;
    var ids = Object.keys(ugoWant);
    ugoWant = {};
    for (var i = 0; i < ids.length; i += 10) ugoBatch(ids.slice(i, i + 10));
  }
  function ugoBatch(ids) {
    var ctl = window.AbortController ? new AbortController() : null;
    var timer = ctl && setTimeout(function () { ctl.abort(); }, RT_TIMEOUT_MS);
    fetch(PASSIO + '?eta=3&deviceId=0&stopIds=' + ids.map(encodeURIComponent).join(',') + '&userId=' + PASSIO_SYSTEM, ctl ? { signal: ctl.signal } : {})
      .then(function (r) { clearTimeout(timer); if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (j) {
        var E = (j && j.ETAs) || {}, by = {};
        Object.keys(E).forEach(function (sid) {
          arr(E[sid]).forEach(function (x) {
            if (!x || typeof x !== 'object' || +x.OOS === 1 || +x.outdated === 1) return;
            var t = num(x.etaUtc != null ? x.etaUtc : x.arrivalTimestamp), left = num(x.secondsSpent);
            if (t == null && left != null && left < 86400) t = Date.now() / 1000 + left;
            if (t == null) return;
            (by[sid] = by[sid] || []).push({ group: String(x.routeGroupId == null ? '' : x.routeGroupId), route: String(x.routeId == null ? '' : x.routeId), secs: epochSecs(t), bus: x.busName || '' });
          });
        });
        return ids.map(function (id) { return (by[id] || []).sort(function (a, b) { return a.secs - b.secs; }); });
      })
      .then(function (lists) {
        ids.forEach(function (id, k) { rtDone('ugo-eta:' + id, rt['ugo-eta:' + id], lists[k], null); });
      }, function (err) {
        clearTimeout(timer);
        var e = new Error(err && err.name === 'AbortError' ? 'no answer in time' : errMsg(err));
        ids.forEach(function (id) { rtDone('ugo-eta:' + id, rt['ugo-eta:' + id], null, e); });
      }).then(rtChanged);
  }

  // Rough UGo arrival estimates (assets/js/ugo-estimate.js) for shuttles
  // Passio reports a position for but predicts nothing about: from where the
  // shuttle is on its route and the timetable's travel times between stops.
  // Made once per position update; shown with an asterisk.
  var EST_NOTE = 'Rough estimate: Passio predicts nothing for this shuttle, so the time comes from its position on the route and the timetable\u2019s travel times between stops.';
  var ugoEst = { at: 0, by: {} }, ugoEstShown = false;
  function ugoEstimates(route, si) {
    var L = state.live;
    if (!window.UgoEstimate || !L.ok || Date.now() - L.okAt > 3 * 60000) return [];
    if (ugoEst.at !== L.okAt) {
      ugoEst = { at: L.okAt, by: {} };
      L.buses.forEach(function (b) {
        if (b.cta || !b.ugoRoute) return;
        var e = soft(function () { return window.UgoEstimate.forBus(D, b, L.okAt); });
        if (!e) return;
        e.stops.forEach(function (x) {
          (ugoEst.by[x.si] = ugoEst.by[x.si] || []).push({ route: D.routes[e.route].id, secs: epochSecs(L.okAt / 1000 + x.inS) });
        });
      });
    }
    return (ugoEst.by[si] || []).filter(function (x) { return x.route === route.id; }).sort(function (a, b) { return a.secs - b.secs; });
  }

  // Notes on the feeds the current render used that have no live data: one
  // line per feed, so a failing feed never hides the others.
  function rtNotes() {
    if (!liveOn()) return '';
    var seen = {}, paused = {};   // paused: reason -> [feed names]
    Object.keys(rtUsed).forEach(function (k) {
      var f = rtFeed(k), e = rt[k];
      if (f in seen || !e) return;
      if (rtOff[f]) seen[f] = '<p class="tr-muted">Live ' + RT_FEEDS[f] + ' are not set up (' + esc(rtOff[f]) + '), so those are schedule-only.</p>';
      else if (rtPausedUntil[f] && !e.data) { seen[f] = ''; (paused[pauseReason(rtPausedWhy[f])] = paused[pauseReason(rtPausedWhy[f])] || []).push(RT_FEEDS[f]); }
      else if (e.err && !e.data) seen[f] = '<p class="tr-warn">Live ' + RT_FEEDS[f] + ' unavailable right now (' + esc(e.err) + '); showing schedules and trying again.</p>';
    });
    // Feeds paused for the same reason share one note.
    var notes = Object.keys(paused).map(function (why) {
      var l = paused[why], list = l.length < 3 ? l.join(' and ') : l.slice(0, -1).join(', ') + ' and ' + l[l.length - 1];
      return '<p class="tr-muted">Live ' + list + ' are paused ' + esc(why) + ', so those are schedule-only.</p>';
    });
    if (ugoEstShown) notes.push('<p class="tr-muted">* ' + esc(EST_NOTE) + ' Usually within a few minutes.</p>');
    return Object.keys(seen).map(function (f) { return seen[f]; }).join('') + notes.join('');
  }
  // A short reason for a pause, from the Worker's message.
  function pauseReason(msg) {
    if (/WORKER_DAILY_CAP/.test(msg || '')) return 'until tomorrow (the transit server reached its daily request cap)';
    if (/CTA/.test(msg || '')) return 'until midnight to stay within CTA\u2019s daily request limit';
    return 'for today';
  }

  // Runs fn; if live data trips it up, shows nothing instead of breaking the
  // schedule it would have been added to.
  function soft(fn) {
    try { return fn(); } catch (e) {
      if (window.console) console.warn('transit live data:', e);
      return '';
    }
  }

  var rtTimer = null;
  function rtChanged() {
    clearTimeout(rtTimer);
    rtTimer = setTimeout(function () {
      if (state.tab !== 'ugo') soft(render);
      soft(refreshPopup);
    }, 150);
  }
  function refreshPopup() {
    if (openStopPopup && openStopPopup.popup.isOpen()) openStopPopup.popup.setContent(stopPopup(openStopPopup.stop));
  }

  // Chicago wall-clock "YYYYMMDD HH:MM" / "YYYY-MM-DDTHH:MM:SS" -> secs
  // relative to today's Chicago midnight (the frame schedule times use).
  function wallSecs(s) {
    var m = String(s || '').match(/(\d{4})-?(\d\d)-?(\d\d)[ T](\d\d):(\d\d)(?::(\d\d))?/);
    if (!m) return null;
    var n = chicagoNow();
    var days = (Date.UTC(+m[1], +m[2] - 1, +m[3]) - Date.UTC(n.y, n.m - 1, n.d)) / 86400000;
    return days * 86400 + (+m[4]) * 3600 + (+m[5]) * 60 + (+(m[6] || 0));
  }
  function epochSecs(e) { return chicagoNow().t + (e - Date.now() / 1000); }

  // Live predictions for a CTA stop: [{rt, des, secs, dly, sch, app}] or null.
  function ctaPreds(route, si) {
    var id = String(D.stops[si][4]);
    if (route.mode !== 'rail') return busGet(id);
    return rtGet('cta-train:' + id, '/cta/train?stop=' + encodeURIComponent(id), ctaParse);
  }
  // A list from the Worker, or [] if it is not one.
  function arr(a) { return Array.isArray(a) ? a : []; }
  // Rows that are not usable are skipped one by one; the rest still count.
  function ctaParse(j) {
    return arr(j && j.prd).filter(function (x) { return x && typeof x === 'object'; })
      .map(function (x) { return { rt: String(x.rt), des: x.des, secs: wallSecs(x.t), dly: !!x.dly, sch: !!x.sch, app: !!x.app }; })
      .filter(function (x) { return x.secs != null; })
      .sort(function (a, b) { return a.secs - b.secs; });
  }

  // Metra live data (GTFS-realtime trip updates, via the Worker), read as the
  // GTFS-realtime reference says: updates belong to a trip (trip_id and
  // start_date); a CANCELED trip does not run; a stop's delay comes from its
  // own update, or else is carried forward from the nearest earlier stop that
  // has one; a SKIPPED stop is not served and passes no delay on; NO_DATA
  // stops the carrying forward. A feed older than METRA_STALE_S is ignored.
  var METRA_STALE_S = 15 * 60;
  function metraRT() {
    return rtGet('metra', '/metra', function (j) {
      var out = { byTrip: {}, byStop: {}, stale: false };
      if (j && j.feed_time && Date.now() / 1000 - j.feed_time > METRA_STALE_S) { out.stale = true; return out; }
      arr(j && j.trips).forEach(function (t) {
        if (!t || typeof t !== 'object') return;
        var ups = [];
        arr(t.stops).forEach(function (u) {
          if (!Array.isArray(u)) return;
          var x = { stop: u[0] || null, arr: num(u[1]), arrDelay: num(u[2]), dep: num(u[3]), depDelay: num(u[4]), seq: num(u[5]), rel: num(u[6]) || 0 };
          ups.push(x);
          // For views that don't know the trip (Departures near start): by stop.
          var time = x.dep != null ? x.dep : x.arr, delay = x.dep != null ? x.depDelay : x.arrDelay;
          if (x.stop && time != null && delay != null && x.rel === 0 && !t.rel) {
            var pred = epochSecs(time);
            (out.byStop[x.stop] = out.byStop[x.stop] || []).push({ pred: pred, sched: pred - delay });
          }
        });
        if (t.id) out.byTrip[t.id] = { rel: num(t.rel) || 0, date: t.date || null, ups: ups };
      });
      return out;
    });
  }
  function num(v) { return v == null || !isFinite(v) ? null : +v; }

  // Live state of a Metra departure from stop si scheduled at `sched`:
  // { delay } (secs), { canceled: true }, { skipped: true }, or null.
  // ref = { trip: tripRef, p: pattern, i: index of si in p } when known.
  function metraLive(si, sched, ref) {
    var rt = metraRT();
    if (!rt || rt.stale) return null;
    if (ref && ref.trip && ref.trip.id) {
      var T = rt.byTrip[ref.trip.id];
      if (!T) return null;
      var sd = serviceDay(ref.trip.off);
      if (T.date && sd && T.date !== sd) return null;
      if (T.rel === 3) return { canceled: true };
      var stopId = D.stops[si][4], mySeq = ref.trip.seq ? ref.trip.seq[ref.i] : null, prev = null;
      for (var k = 0; k < T.ups.length; k++) {
        var u = T.ups[k];
        var same = u.stop === stopId || (mySeq != null && u.seq != null && u.seq === mySeq);
        if (same) {
          if (u.rel === 1) return { skipped: true };
          if (u.rel === 2) return null;
          var d = u.depDelay != null ? u.depDelay : u.arrDelay != null ? u.arrDelay
            : u.dep != null ? epochSecs(u.dep) - sched : u.arr != null ? epochSecs(u.arr) - sched : null;
          return d == null ? null : { delay: d };
        }
        var before = mySeq != null && u.seq != null ? u.seq < mySeq
          : u.stop && ref.p ? ref.p.s.slice(0, ref.i).some(function (x) { return D.stops[x][4] === u.stop; }) : false;
        if (before && u.rel !== 1) prev = u;
      }
      if (!prev || prev.rel === 2) return null;
      var pd = prev.depDelay != null ? prev.depDelay : prev.arrDelay;
      return pd == null ? null : { delay: pd };
    }
    // Without the trip, take an update at this stop whose scheduled time matches.
    var list = rt.byStop[D.stops[si][4]], best = null;
    (list || []).forEach(function (x) { if (Math.abs(x.sched - sched) <= 90) best = x.pred - x.sched; });
    return best == null ? null : { delay: best };
  }
  // Service day (YYYYMMDD) of a trip in frame `off` (see frames()).
  function serviceDay(off) {
    var q = queryMoment();
    return off < 0 ? q.prevKey : off > 0 ? q.nextKey : q.key;
  }

  function fmtWait(s) { var m = Math.round(s / 60); return m <= 0 ? 'due' : m + ' min'; }

  // One line of live info for boarding `route` at stop si at scheduled `dep`.
  function liveLine(route, si, dep, compact, ref) { return soft(function () { return liveLineRaw(route, si, dep, compact, ref); }); }
  function liveLineRaw(route, si, dep, compact, ref) {
    if (!liveOn()) return '';
    var now = chicagoNow().t;
    if (route.agency === 'metra') {
      var m = metraLive(si, dep, ref);
      if (!m) return '';
      if (m.canceled) return '<span class="tr-rt late">Live: Metra says this train is canceled</span>';
      if (m.skipped) return '<span class="tr-rt late">Live: this train will not stop here</span>';
      return m.delay >= 120 ? '<span class="tr-rt late">Live: Metra ' + Math.round(m.delay / 60) + ' min late</span>'
        : '<span class="tr-rt">Live: Metra on time</span>';
    }
    if (route.agency === 'ugo') {
      // Passio predicts about the next hour; match by route group (our route id).
      if (dep - now > 60 * 60) return '';
      var u = ugoGet(String(D.stops[si][4]));
      if (!u) return '';
      var g = route.id.split(':')[1];
      var next = u.filter(function (x) { return (x.group === g || x.route === g) && x.secs >= now - 60; }).slice(0, 2);
      if (!next.length) {
        // Passio predicts nothing here: our rough estimate from a shuttle's position, if any.
        var est = ugoEstimates(route, si).filter(function (x) { return x.secs >= now - 60; }).slice(0, 2);
        if (!est.length) return '<span class="tr-rt none">Live: no shuttle predicted at this stop</span>';
        ugoEstShown = true;
        return '<span class="tr-rt" title="' + esc(EST_NOTE) + '">' + (compact ? 'Est.*: ' : 'Estimated* ' + esc(routeShort(route)) + ' at ' + esc(stopName(si)) + ': ') +
          est.map(function (x) { return '~' + fmtWait(x.secs - now); }).join(', ') + '</span>';
      }
      return '<span class="tr-rt">' + (compact ? 'Live: ' : 'Live ' + esc(routeShort(route)) + ' at ' + esc(stopName(si)) + ': ') +
        next.map(function (x) { return fmtWait(x.secs - now); }).join(', ') + '</span>';
    }
    if (route.agency !== 'cta') return '';
    // Bus and Train Tracker only predict about 30 minutes ahead.
    if (dep - now > 30 * 60) return '';
    var list = ctaPreds(route, si);
    if (!list) return '';
    var code = route.id.split(':')[1];
    var from = Math.max(now - 60, dep - 15 * 60);
    var mine = list.filter(function (x) { return x.rt === code && x.secs >= from; }).slice(0, 3);
    var what = route.mode === 'rail' ? 'trains' : 'buses';
    if (!mine.length) return '<span class="tr-rt none">Live: no ' + what + ' predicted at this stop</span>';
    return '<span class="tr-rt' + (mine[0].dly ? ' late' : '') + '">' + (compact ? 'Live: ' : 'Live ' + routeShort(route) + ' at ' + esc(stopName(si)) + ': ') +
      mine.map(function (x) {
        // app: Train Tracker says "Due"; sch: a timetable time, not tracked live.
        return (x.app ? 'due' : fmtWait(x.secs - now)) + (x.dly ? ' (delayed)' : x.sch ? ' (scheduled)' : '');
      }).join(', ') + '</span>';
  }

  // -------------------------------------------------------------- render --

  function optKey(g) {
    return g ? g.routes.map(function (r) { return r.id; }).join('>') + '@' + g.best.legs[0].dep : null;
  }

  function routeShort(route) {
    if (route.agency === 'cta' && route.mode === 'bus') return '#' + route.short;
    if (route.agency === 'ugo') return 'UGo ' + route.long;
    return route.short;
  }
  function tag(route) {
    return '<span class="tr-tag" style="background:' + route.color + ';color:' + route.text + '">' + esc(routeShort(route)) + '</span>';
  }
  function routeTitle(route) {
    if (route.agency === 'cta' && route.mode === 'bus') return '#' + route.short + ' ' + route.long;
    if (route.agency === 'ugo') return 'UGo ' + route.long;
    return route.long || route.short;
  }
  function esc(s) {
    return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; });
  }
  function stopName(i) { return D.stops[i][0]; }
  // "<b>stop</b>" + "." without doubling a stop name's own final period.
  function bStop(i) { var n = stopName(i); return '<b>' + esc(n) + '</b>' + (/\.$/.test(n) ? '' : '.'); }
  function badges(g) {
    var html = '', ugo = false;
    g.routes.forEach(function (route, n) {
      var status = g.status[n], who = g.routes.length > 1 ? esc(routeShort(route)) + ': ' : '';
      if (route.agency === 'ugo') ugo = true;
      if (status === 'live') html += '<span class="tr-badge live">' + who + 'shuttle running now</span>';
      else if (status === 'live-cta') html += '<span class="tr-badge live">' + who + 'buses tracked live</span>';
      else if (status === 'off') html += '<span class="tr-badge off">' + who + 'no shuttle tracked now</span>';
    });
    if (g.routes.length > 1) html = '<span class="tr-badge xfer">1 transfer</span>' + html;
    if (ugo && !g.off) html += '<span class="tr-badge sched approx" title="The university publishes only rough shuttle timetables">times approximate</span>';
    if (!html) html = '<span class="tr-badge sched">scheduled</span>';
    return html;
  }

  function render() {
    if (!D) return;
    var out = $('tr-out');
    rtUsed = {};
    ugoEstShown = false;
    if (state.tab === 'trip') out.innerHTML = renderTrip();
    else if (state.tab === 'near') out.innerHTML = renderNear();
    else if (state.tab === 'metra') out.innerHTML = renderMetra();
    else out.innerHTML = renderLive();
    if (state.tab === 'trip') {
      Array.prototype.forEach.call(out.querySelectorAll('.tr-opt[data-i]'), function (el) {
        el.addEventListener('click', function () {
          var i = +el.getAttribute('data-i');
          if (state.focus && state.selected === i) { setFocus(false); return; }
          state.selected = i;
          state.selKey = optKey(state.results[i]);
          state.focus = true;
          render();
          fitSelected();
        });
      });
      drawSelected();
    } else {
      clearHighlight();
    }
    applyFocus();
  }

  // One option as timed steps: walk to the stop, each ride (with transfers in
  // between), the walk at the end, and arrival.
  function itinerary(o, T) {
    var html = '<ol class="tr-itin">';
    var step = function (kind, t, body, color) {
      html += '<li class="tr-step tr-step-' + kind + '"' + (color ? ' style="--c:' + esc(color) + '"' : '') + '>' +
        '<span class="tr-step-t">' + fmtTime(t) + '</span><div class="tr-step-d">' + body + '</div></li>';
    };
    var name = function (si) { return '<b>' + esc(stopName(si)) + '</b>'; };
    o.legs.forEach(function (lg, n) {
      var p = D.patterns[lg.pi], route = D.routes[p.r], from = p.s[lg.i];
      if (n === 0) {
        step('walk', o.leave, 'Leave <b>' + fmtIn(o.leave - T) + '</b>. ' +
          (o.wo >= 60 ? 'Walk ' + fmtMin(o.wo) + ' to ' + name(from) : 'Go to ' + name(from)));
      } else {
        var prev = o.legs[n - 1], prevStop = D.patterns[prev.pi].s[prev.j];
        var wait = lg.dep - (prev.arr + o.walks[n - 1]);
        step('walk', prev.arr, (from === prevStop ? 'Transfer at ' + name(from) : 'Walk ' + fmtMin(o.walks[n - 1]) + ' to ' + name(from)) +
          (wait >= 60 ? '<div class="tr-step-sub">Wait about ' + fmtMin(wait) + '</div>' : ''));
      }
      var ln = liveLine(route, from, lg.dep, true, { trip: lg.trip, p: p, i: lg.i });
      step('ride', lg.dep, tag(route) + ' toward ' + esc(p.h) +
        '<div class="tr-step-sub">Ride ' + fmtMin(lg.arr - lg.dep) + ', get off at ' + name(p.s[lg.j]) + ' <span class="tr-nw">(' + fmtTime(lg.arr) + ')</span></div>' +
        (ln ? '<div class="tr-step-sub">' + ln + '</div>' : ''), route.color);
    });
    var last = o.legs[o.legs.length - 1];
    if (o.wd >= 60) step('walk', last.arr, 'Walk ' + fmtMin(o.wd) + ' to ' + '<b>' + esc(pointLabel(state.to)) + '</b>');
    step('end', o.arrive, '<b>Arrive</b>');
    return html + '</ol>';
  }

  function renderTrip() {
    if (!state.from || !state.to) return '<p class="tr-muted">Choose where you are starting and where you are going.</p>';
    var q = queryMoment();
    var r = plan(state.from, state.to, q);
    state.results = r.groups;
    // Re-plans can reorder options; keep the one the user picked, or let go.
    var keep = state.selKey ? r.groups.map(optKey).indexOf(state.selKey) : -1;
    if (keep >= 0) state.selected = keep;
    else { state.selected = 0; state.selKey = null; state.focus = false; }
    var html = '';
    if (!r.groups.length) {
      html += '<p class="tr-muted">' + (r.walk <= MAX_WALK_ONLY_S ? 'No ride beats walking' : 'No trips found') + ' in the next ' + HORIZON_S / 3600 + ' hours.</p>';
    } else {
      html += '<p class="tr-muted tr-tip">' + (!networkOn() ? 'Click an option to see it on the map.'
        : state.focus ? 'Showing only the selected trip on the map. Click it again (or “Show all lines”) to see every line.'
        : 'Click an option to show just that trip on the map.') + '</p>';
    }
    r.groups.forEach(function (g, k) {
      var o = g.best;
      html += '<div class="tr-opt' + (k === 0 ? ' is-best' : '') + (k === state.selected ? ' is-selected' : '') + '" data-i="' + k + '">' +
        '<div class="tr-opt-head"><span>' + g.routes.map(tag).join('<span class="tr-arrow">›</span>') + badges(g) + '</span>' +
        '<span><span class="tr-opt-arr">' + fmtTime(o.arrive) + '</span> <span class="tr-opt-dur">' + fmtMin(o.arrive - r.T) + '</span></span></div>' +
        itinerary(o, r.T) +
        (g.later.length ? '<div class="tr-opt-next">Later: ' + g.later.map(function (x) { return fmtTime(x.legs[0].dep); }).join(', ') + '</div>' : '') +
        '</div>';
    });
    if (r.walk <= MAX_WALK_ONLY_S) {
      html += '<div class="tr-opt tr-opt-walk"><div class="tr-opt-head"><span><span class="tr-tag" style="background:#555;color:#fff">Walk</span></span>' +
        '<span><span class="tr-opt-arr">' + fmtTime(r.T + r.walk) + '</span> <span class="tr-opt-dur">' + fmtMin(r.walk) + '</span></span></div>' +
        '<div class="tr-opt-body">Walk the whole way (about ' + (meters(state.from.lat, state.from.lon, state.to.lat, state.to.lon) * DETOUR / 1609).toFixed(1) + ' mi).</div></div>';
    }
    if (state.live.err && !liveFresh()) html += '<p class="tr-warn">Live UGo tracker unavailable, so shuttle times are schedule-only.</p>';
    return html + rtNotes();
  }

  function renderNear() {
    if (!state.from) return '<p class="tr-muted">Choose a starting point.</p>';
    var q = queryMoment();
    var rows = nearby(state.from, q, NEAR_M);
    if (!rows.length) return '<p class="tr-muted">Nothing departs within ' + NEAR_M + ' m of ' + esc(state.from.name) + ' in the next few hours.</p>';
    var html = '<div class="tr-board"><p class="tr-muted">Within about ' + Math.round(NEAR_M * DETOUR / WALK_MPS / 60) + ' minutes’ walk of ' + esc(state.from.name) + '.</p><table><tr><th>Route</th><th>Stop</th><th>Next</th></tr>';
    rows.forEach(function (r, n) {
      var ln = n < 8 ? liveLine(r.route, r.stop, r.deps[0]) : '';   // live for the first few rows only
      html += '<tr><td>' + tag(r.route) + '<br><span class="tr-muted">to ' + esc(r.head) + '</span></td><td>' + esc(stopName(r.stop)) +
        '</td><td class="t">' + r.deps.map(function (d) { return fmtTime(d) + ' <span class="tr-muted">(' + fmtIn(d - q.t) + ')</span>'; }).join('<br>') +
        (ln ? '<br>' + ln : '') + '</td></tr>';
    });
    return html + '</table>' + rtNotes() + '</div>';
  }

  function renderMetra() {
    var q = queryMoment(), fr = frames(q);
    var stations = ['51st/53rd St. (Hyde Park)', '55th - 56th - 57th St.', '59th St. (U. of Chicago)'];
    var html = '<div class="tr-board">';
    stations.forEach(function (name) {
      var si = D.stops.findIndex(function (s) { return s[3] === 'metra' && s[0] === name; });
      if (si < 0) return;
      var inb = [], outb = [];
      D.patterns.forEach(function (p) {
        if (D.routes[p.r].agency !== 'metra') return;
        var i = p.s.indexOf(si);
        if (i < 0) return;
        var inbound = /millennium/i.test(p.h);
        if (inbound && !(flag(p, i) & 1) && i < p.s.length - 1) {
          var mi = p.s.length - 1;
          collectTrips(p, i, mi, fr, q.t, inb);
        } else if (!inbound && !(flag(p, i) & 2) && i > 0) {
          collectTrips(p, i, i, fr, q.t, outb, true);
        }
      });
      var sortDep = function (a, b) { return a.dep - b.dep; };
      inb = dedupeDep(inb.sort(sortDep)).slice(0, 6);
      outb = dedupeDep(outb.sort(sortDep)).slice(0, 4);
      html += '<h3>' + esc(name) + '</h3><table><tr><th>To downtown</th><th>Arrives Millennium</th><th>From downtown</th></tr>';
      for (var k = 0; k < Math.max(inb.length, outb.length); k++) {
        var a = inb[k], b = outb[k];
        html += '<tr><td class="t">' + (a ? fmtTime(a.dep) + ' <span class="tr-muted">(' + fmtIn(a.dep - q.t) + ')</span>' + delayTag(si, a.dep, a.ref) : '') + '</td>' +
          '<td class="t">' + (a ? fmtTime(a.arr) : '') + '</td>' +
          '<td class="t">' + (b ? fmtTime(b.dep) + delayTag(si, b.dep, b.ref) + ' <span class="tr-muted">leaves Millennium ' + fmtTime(b.origin) + '</span>' : '') + '</td></tr>';
      }
      if (!inb.length && !outb.length) html += '<tr><td colspan="3" class="tr-muted">No trains in the next few hours.</td></tr>';
      html += '</table>';
    });
    return html + rtNotes() + '<p class="tr-muted">' + (liveOn() ? 'Scheduled times, with live delays where Metra reports them.' : 'Scheduled times.') +
      ' See also <a href="https://metra.com/train-tracker">Metra Train Tracker</a>.</p></div>';
  }
  function delayTag(si, dep, ref) { return soft(function () { return delayTagRaw(si, dep, ref); }); }
  function delayTagRaw(si, dep, ref) {
    if (!liveOn()) return '';
    var m = metraLive(si, dep, ref);
    if (!m) return '';
    if (m.canceled) return ' <span class="tr-rt late">canceled</span>';
    if (m.skipped) return ' <span class="tr-rt late">skips this stop</span>';
    return m.delay >= 120 ? ' <span class="tr-rt late">+' + Math.round(m.delay / 60) + ' min</span>' : ' <span class="tr-rt">on time</span>';
  }

  // For Metra: trips from stop i (dep) to stop j (arr); outbound records the
  // downtown origin time instead.
  function collectTrips(p, i, j, fr, T, out, outbound) {
    eachTrip(p, fr, T, HORIZON_S + 3600, function (tm, off) {
      var dep = (outbound ? tm.arr[i] : tm.dep[i]) + off;
      if (dep < T || dep > T + HORIZON_S + 3600) return;
      out.push({ dep: dep, arr: tm.arr[j] + off, origin: tm.dep[0] + off, ref: { trip: tripRef(tm, off), p: p, i: i } });
    });
  }
  function dedupeDep(a) { return a.filter(function (x, i) { return i === 0 || x.dep !== a[i - 1].dep; }); }

  function renderLive() {
    var L = state.live;
    if (L.err && !L.ok) return '<p class="tr-warn">Couldn’t reach the UGo live tracker (' + esc(L.err) + ').</p>';
    if (!L.ok) return '<p class="tr-muted">Loading live shuttle positions…</p>';
    var names = Object.keys(L.named);
    var html = '<div class="tr-board">' + (liveFresh() ? '' : '<p class="tr-warn">The UGo tracker has not answered since ' + L.at +
      (L.err ? ' (' + esc(L.err) + ')' : '') + ', so this list is out of date and the map shows no shuttles.</p>') +
      '<p class="tr-muted">Updated ' + L.at + '. Refreshes every ' + LIVE_POLL_MS / 1000 + ' s.</p>';
    [['UGo shuttles', false], ['CTA buses', true]].forEach(function (sec) {
      var list = names.filter(function (n) { return L.named[n].cta === sec[1]; }).sort();
      html += '<h3>' + sec[0] + '</h3>';
      if (!list.length) { html += '<p class="tr-muted">None being tracked right now.</p>'; return; }
      html += '<table><tr><th>Route</th><th>Vehicles</th></tr>';
      list.forEach(function (n) {
        var g = L.named[n];
        html += '<tr><td><span class="tr-tag" style="background:' + esc(g.color) + ';color:#fff">' + esc(n) + '</span></td><td>' + g.count + '</td></tr>';
      });
      html += '</table>';
    });
    return html + '<p class="tr-muted">From the university’s Passio GO tracker, which also follows the CTA routes around campus.</p></div>';
  }

  // ----------------------------------------------------------------- map --

  function isDark() { return document.documentElement.getAttribute('data-theme') === 'dark'; }
  // Dark route colors (e.g. #414145) vanish on the dark basemap: lighten them.
  function lineColor(hex) {
    var m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
    if (!isDark() || !m) return hex;
    var n = parseInt(m[1], 16), c = [n >> 16, (n >> 8) & 255, n & 255];
    var lum = (0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]) / 255;
    if (lum >= 0.45) return hex;
    var k = 0.55 - lum;
    return '#' + c.map(function (v) { return pad2(Math.round(v + (255 - v) * k).toString(16)); }).join('');
  }
  function pad2(x) { return x.length < 2 ? '0' + x : x; }
  var netLines = [];        // [polyline, route color, isRail] to restyle on theme change
  function netStyle(color, rail) {
    return { color: lineColor(color), weight: rail ? 3.5 : 2, opacity: rail ? 0.75 : (isDark() ? 0.8 : 0.5) };
  }
  // Esri's gray canvas basemap: no API key, few colors, so the transit lines
  // stand out. Base and labels are separate layers.
  function tileUrl(part) {
    return 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_' + (isDark() ? 'Dark' : 'Light') +
      '_Gray_' + part + '/MapServer/tile/{z}/{y}/{x}';
  }

  function initMap() {
    // No +/- buttons: zoom with the scroll wheel, a pinch, a double click or
    // the +/- keys. The full credits are at the bottom of the page; Esri and
    // OpenStreetMap ask for theirs to stay visible on the map, so a one-line
    // version stays in its corner.
    // zoomSnap 0.25: fitting a trip can use in-between zoom levels, so it fills
    // the map instead of leaving it half empty at the next whole level.
    map = L.map('tr-map', { zoomControl: false, attributionControl: false, preferCanvas: true, zoomSnap: 0.25, zoomDelta: 0.5 }).setView([41.835, -87.605], 12);
    L.control.attribution({ prefix: false, position: 'bottomright' }).addTo(map);
    // A muted basemap that follows the site's light/dark theme.
    var tileOpts = { maxZoom: 19, maxNativeZoom: 16 };
    tiles = [
      L.tileLayer(tileUrl('Base'), L.extend({
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &middot; Esri, HERE, Garmin &middot; Powered by <a href="https://www.esri.com/">Esri</a>'
      }, tileOpts)).addTo(map),
      L.tileLayer(tileUrl('Reference'), tileOpts).addTo(map)
    ];
    new MutationObserver(function () {
      tiles[0].setUrl(tileUrl('Base'));
      tiles[1].setUrl(tileUrl('Reference'));
      netLines.forEach(function (x) { x[0].setStyle(netStyle(x[1], x[2])); });
      if (state.tab === 'trip') drawSelected();
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

    // Every line and stop goes in one pane, so a selected trip can hide them all.
    map.createPane('network').style.zIndex = 350;

    // The map starts empty, so it is easy to click a start and a destination;
    // lines and stops can be turned on in "Show on map" under the map.
    var groups = { metra: ['Metra', false], rail: ['CTA trains', false], ugo: ['UGo shuttle routes', false], bus: ['CTA bus routes', false] };
    Object.keys(groups).forEach(function (k) { layers[k] = L.layerGroup(); if (groups[k][1]) layers[k].addTo(map); });
    var smallStops = { bus: L.layerGroup(), ugo: L.layerGroup() };
    var modeKey = function (r) { return r.agency === 'metra' ? 'metra' : r.agency === 'ugo' ? 'ugo' : r.mode === 'rail' ? 'rail' : 'bus'; };

    var drawn = {};
    D.patterns.forEach(function (p) {
      var r = D.routes[p.r];
      if (p.shape == null || drawn[p.shape]) return;
      drawn[p.shape] = 1;
      var rail = r.mode === 'rail';
      D.shapes[p.shape].forEach(function (line) {
        var pl = L.polyline(line, L.extend({ pane: 'network', interactive: false }, netStyle(r.color, rail)))
          .addTo(layers[modeKey(r)]);
        netLines.push([pl, r.color, rail]);
      });
    });

    var stopMode = {};
    D.patterns.forEach(function (p) {
      var k = modeKey(D.routes[p.r]);
      p.s.forEach(function (s) { if (!stopMode[s] || k === 'metra' || k === 'rail') stopMode[s] = k; });
    });
    Object.keys(stopMode).forEach(function (s) {
      var st = D.stops[s], k = stopMode[s], big = k === 'metra' || k === 'rail';
      var m = L.circleMarker([st[1], st[2]], {
        // bubblingMouseEvents: false, or the map's own click popup replaces this one.
        pane: 'network', bubblingMouseEvents: false, radius: big ? 4 : 3, weight: 1.5, color: '#fff', fillOpacity: 1,
        fillColor: k === 'metra' ? '#EB5C00' : k === 'rail' ? '#333' : k === 'ugo' ? '#800000' : '#5b6b7b'
      });
      m.on('click', function () {
        m.bindPopup(stopPopup(+s)).openPopup();
        openStopPopup = { popup: m.getPopup(), stop: +s };
      });
      m.addTo(big ? layers[k] : smallStops[k]);
    });
    // Bus and shuttle stops only once zoomed in, and only with their lines.
    var syncStops = function () {
      ['bus', 'ugo'].forEach(function (k) {
        if (map.getZoom() >= 15 && map.hasLayer(layers[k])) smallStops[k].addTo(map); else smallStops[k].remove();
      });
    };
    map.on('zoomend', syncStops);

    // Live vehicles are off by default too; the selected trip's own vehicles
    // (focusBusLayer) still show.
    busLayer = L.layerGroup();
    ctaBusLayer = L.layerGroup();
    focusBusLayer = L.layerGroup().addTo(map);   // the selected trip's vehicles

    // "Show on map" checkboxes under the map, remembered in this browser.
    var shown = [
      { id: 'metra', label: groups.metra[0], layer: layers.metra, color: '#EB5C00' },
      { id: 'rail', label: groups.rail[0], layer: layers.rail, color: '#c60c30' },
      { id: 'bus', label: groups.bus[0], layer: layers.bus, color: '#5b6b7b' },
      { id: 'ugo', label: groups.ugo[0], layer: layers.ugo, color: '#800000' },
      { id: 'live-ugo', label: 'Live UGo shuttles', layer: busLayer, color: '#1f6f3a' },
      { id: 'live-cta', label: 'Live CTA buses', layer: ctaBusLayer, color: '#0b5fa5' }
    ];
    var savedLayers = {};
    try { savedLayers = JSON.parse(localStorage.getItem(STORE + '-layers')) || {}; } catch (e) { /* private mode */ }
    shown.forEach(function (x) {
      if (savedLayers[x.id] === true) x.layer.addTo(map);
      else if (savedLayers[x.id] === false) x.layer.remove();
    });
    var box = $('tr-layers');
    if (box) {
      box.insertAdjacentHTML('beforeend', shown.map(function (x) {
        return '<label class="tr-layer"><input type="checkbox" data-id="' + x.id + '"' + (map.hasLayer(x.layer) ? ' checked' : '') + '>' +
          '<span class="tr-layer-dot" style="background:' + x.color + '"></span>' + esc(x.label) + '</label>';
      }).join(''));
      box.addEventListener('change', function (e) {
        var x = shown.find(function (y) { return y.id === e.target.getAttribute('data-id'); });
        if (!x) return;
        if (e.target.checked) x.layer.addTo(map); else x.layer.remove();
        syncStops();
        applyFocus();
        if (state.tab === 'trip') render();
        var keep = {};
        shown.forEach(function (y) { keep[y.id] = map.hasLayer(y.layer); });
        try { localStorage.setItem(STORE + '-layers', JSON.stringify(keep)); } catch (err) { /* private mode */ }
      });
    }
    syncStops();

    // "Show all lines" button, visible while a single trip is shown.
    var FocusCtl = L.Control.extend({
      options: { position: 'topright' },
      onAdd: function () {
        var b = L.DomUtil.create('button', 'tr-focus-btn');
        b.type = 'button';
        b.textContent = 'Show all lines';
        L.DomEvent.disableClickPropagation(b);
        L.DomEvent.on(b, 'click', function () { setFocus(false); });
        return b;
      }
    });
    focusCtl = new FocusCtl().addTo(map);

    map.on('click', function (e) {
      var near = nearestStop(e.latlng.lat, e.latlng.lng), pt = mapPoint(e.latlng.lat, e.latlng.lng, near);
      var div = document.createElement('div');
      div.innerHTML = '<div class="tr-pick-where">' + pickWhere(near) + '</div><div class="tr-pick-btns">' +
        pickBtn('from', 'A', '#1f6f3a', 'Start here') + pickBtn('to', 'B', '#800000', 'Go here') + '</div>';
      var pop = L.popup({ className: 'tr-pick-pop', closeButton: false, minWidth: 200, autoPanPadding: [20, 20] })
        .setLatLng(e.latlng).setContent(div).openOn(map);
      Array.prototype.forEach.call(div.querySelectorAll('button'), function (b) {
        b.addEventListener('click', function () {
          setPoint(b.getAttribute('data-k'), pt);
          map.closePopup(pop);
        });
      });
    });
    applyFocus();
  }

  // A clicked or dragged-to point, named after the nearest stop.
  function mapPoint(lat, lon, near) {
    near = near || nearestStop(lat, lon);
    return { id: 'map', name: near ? 'Map point near ' + stopName(near.si) : 'Point on map', lat: lat, lon: lon };
  }
  function nearestStop(lat, lon) {
    var best = null;
    D.stops.forEach(function (st, si) {
      var m = meters(lat, lon, st[1], st[2]);
      if (!best || m < best.m) best = { si: si, m: m };
    });
    return best;
  }
  function pickWhere(n) {
    if (!n) return 'This spot';
    var mins = Math.max(1, Math.round(n.m * DETOUR / WALK_MPS / 60));
    if (mins * 60 > MAX_WALK_S) return 'No stop within a ' + MAX_WALK_S / 60 + '-minute walk of here, so trips from here may not be found.';
    return 'Nearest stop: <b>' + esc(stopName(n.si)) + '</b>, about ' + mins + ' min walk.';
  }
  function pickBtn(k, letter, color, label) {
    return '<button type="button" class="tr-pick-btn" data-k="' + k + '" style="--c:' + color + '">' +
      '<span class="tr-pick-dot" aria-hidden="true">' + letter + '</span>' + label + '</button>';
  }

  function stopPopup(si) {
    var st = D.stops[si], q = queryMoment(), fr = frames(q), rows = {};
    D.patterns.forEach(function (p) {
      var i = p.s.indexOf(si);
      if (i < 0 || i === p.s.length - 1 || (flag(p, i) & 1)) return;
      var key = p.r + '|' + p.h;
      var row = rows[key] = rows[key] || { route: D.routes[p.r], head: p.h, deps: [] };
      collectDeps(p, i, fr, q.t, row.deps);
    });
    var html = '<b>' + esc(st[0]) + '</b><table>';
    var list = Object.keys(rows).map(function (k) { rows[k].deps = uniqSorted(rows[k].deps).slice(0, 3); return rows[k]; })
      .filter(function (r) { return r.deps.length; }).sort(function (a, b) { return a.deps[0] - b.deps[0]; });
    var liveDone = {};
    list.forEach(function (r) {
      var ln = '';
      if (!liveDone[r.route.id]) { liveDone[r.route.id] = 1; ln = liveLine(r.route, si, r.deps[0]); }
      html += '<tr><td>' + tag(r.route) + '</td><td>to ' + esc(r.head) + '</td><td>' + r.deps.map(fmtTime).join(', ') +
        (ln ? '<br>' + ln : '') + '</td></tr>';
    });
    if (!list.length) html += '<tr><td class="tr-muted">No departures in the next few hours.</td></tr>';
    return html + '</table>';
  }

  function pinIcon(letter, color) {
    return L.divIcon({ className: '', html: '<div class="tr-pin" style="background:' + color + ';width:24px;height:24px">' + letter + '</div>', iconSize: [24, 24], iconAnchor: [12, 12] });
  }

  function drawPins() {
    ['from', 'to'].forEach(function (k) {
      var pt = state[k];
      if (pins[k]) { pins[k].remove(); pins[k] = null; }
      if (!pt) return;
      pins[k] = L.marker([pt.lat, pt.lon], { draggable: true, icon: pinIcon(k === 'from' ? 'A' : 'B', k === 'from' ? '#1f6f3a' : '#800000'), zIndexOffset: 1000 })
        .addTo(map)
        .on('dragend', function (e) {
          var ll = e.target.getLatLng();
          setPoint(k, mapPoint(ll.lat, ll.lng));
        });
    });
  }

  function clearHighlight() { if (highlight) { highlight.remove(); highlight = null; } }

  // The route's own shape between two stops, else straight stop-to-stop lines.
  function legPoints(lg) {
    var p = D.patterns[lg.pi];
    var stops = p.s.slice(lg.i, lg.j + 1).map(function (s) { return [D.stops[s][1], D.stops[s][2]]; });
    if (p.shape == null) return stops;
    var a = stops[0], b = stops[stops.length - 1], best = null;
    D.shapes[p.shape].forEach(function (line) {
      var ia = nearestPt(line, a, 0);
      if (ia.d > 150) return;
      var ib = nearestPt(line, b, ia.i);
      if (ib.d > 150 || ib.i <= ia.i) return;
      if (!best || ia.d + ib.d < best.d) best = { line: line, i: ia.i, j: ib.i, d: ia.d + ib.d };
    });
    if (!best) return stops;
    return [a].concat(best.line.slice(best.i, best.j + 1), [b]);
  }
  function nearestPt(line, pt, from) {
    var bi = -1, bd = Infinity;
    for (var i = from; i < line.length; i++) {
      var d = meters(line[i][0], line[i][1], pt[0], pt[1]);
      if (d < bd) { bd = d; bi = i; }
    }
    return { i: bi, d: bd };
  }

  function drawSelected() {
    clearHighlight();
    var g = state.results[state.selected];
    if (!g || !state.from || !state.to) return;
    var o = g.best, parts = [], prev = [state.from.lat, state.from.lon];
    // SVG, not canvas: a full-map canvas above the stop markers would swallow their clicks.
    hlRenderer = hlRenderer || L.svg();
    var dark = isDark();
    var dot = function (ll, text) {
      return L.circleMarker(ll, { renderer: hlRenderer, bubblingMouseEvents: false, radius: 6, color: dark ? '#fff' : '#000', weight: 2, fillColor: dark ? '#222' : '#fff', fillOpacity: 1 }).bindTooltip(text);
    };
    var walk = function (a, b) {
      return L.polyline([a, b], { renderer: hlRenderer, interactive: false, color: dark ? '#ddd' : '#555', weight: 3, dashArray: '4 6' });
    };
    o.legs.forEach(function (lg, n) {
      var p = D.patterns[lg.pi], route = D.routes[p.r], pts = legPoints(lg);
      parts.push(walk(prev, pts[0]));
      parts.push(L.polyline(pts, { renderer: hlRenderer, interactive: false, color: dark ? '#111' : '#fff', weight: 10, opacity: 0.8 }));
      parts.push(L.polyline(pts, { renderer: hlRenderer, interactive: false, color: lineColor(route.color), weight: 6, opacity: 0.95 }));
      parts.push(dot(pts[0], (n ? 'Transfer to ' : 'Board ') + routeTitle(route) + ': ' + stopName(p.s[lg.i])));
      parts.push(dot(pts[pts.length - 1], 'Get off ' + routeTitle(route) + ': ' + stopName(p.s[lg.j])));
      prev = pts[pts.length - 1];
    });
    parts.push(walk(prev, [state.to.lat, state.to.lon]));
    highlight = L.layerGroup(parts).addTo(map);
  }

  function fitSelected() {
    if (highlight && state.focus) {
      var b = L.latLngBounds([]);
      highlight.eachLayer(function (l) { b.extend(l.getBounds ? l.getBounds() : l.getLatLng()); });
      if (b.isValid()) map.fitBounds(b.pad(0.15));
    }
  }

  // While a trip is selected (focus), hide every other line, stop and
  // vehicle; live vehicles on the trip's own routes stay.
  function focused() { return state.focus && state.tab === 'trip' && !!state.results[state.selected]; }
  function setFocus(on) {
    state.focus = on;
    render();
  }
  // Whether any lines or stops are turned on in "Show on map".
  function networkOn() {
    return !!map && ['metra', 'rail', 'bus', 'ugo'].some(function (k) { return layers[k] && map.hasLayer(layers[k]); });
  }
  function applyFocus() {
    if (!map) return;
    var f = focused();
    map.getPane('network').style.display = f ? 'none' : '';
    var el = focusCtl && focusCtl.getContainer();
    // "Show all lines" only means something when some lines are turned on.
    if (el) el.style.display = f && networkOn() ? '' : 'none';
    drawBuses();
  }

  // Fit the map to the start, the destination and the trip drawn between
  // them, with a small margin, so the trip fills the map.
  function fitPins() {
    if (!state.from || !state.to) return;
    var b = L.latLngBounds([[state.from.lat, state.from.lon], [state.to.lat, state.to.lon]]);
    if (highlight) highlight.eachLayer(function (l) { b.extend(l.getBounds ? l.getBounds() : l.getLatLng()); });
    var pad = map.getSize().x < 600 ? 28 : 48;
    map.fitBounds(b, { padding: [pad, pad] });
  }

  // ---------------------------------------------------------------- live --

  function pollLive() {
    if (document.hidden) return;
    var body = 'json=' + encodeURIComponent(JSON.stringify({ s0: PASSIO_SYSTEM, sA: 1 }));
    var ctl = window.AbortController ? new AbortController() : null;
    var timer = ctl && setTimeout(function () { ctl.abort(); }, RT_TIMEOUT_MS);
    fetch(PASSIO + '?getBuses=2', {
      method: 'POST', body: body, signal: ctl ? ctl.signal : undefined,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
    }).then(function (r) { clearTimeout(timer); return r.json(); }).then(function (j) {
      var buses = [];
      Object.keys(j.buses || {}).forEach(function (k) {
        (j.buses[k] || []).forEach(function (b) {
          // Skip vehicles without a usable position rather than fail the map.
          if (b && isFinite(+b.latitude) && isFinite(+b.longitude) && +b.latitude && !+b.outOfService && String(b.userId) === PASSIO_SYSTEM) buses.push(b);
        });
      });
      buses.forEach(function (b) {
        var raw = String(b.route || '');
        b.cta = /\(CTA\)/.test(raw);
        b.name = raw.replace(/\(CTA\)/g, '').trim();
        b.ctaRoute = b.cta ? D.routes.find(function (r) { return r.agency === 'cta' && norm(r.long) === norm(b.name); }) : null;
        b.ugoRoute = b.cta ? null : D.routes.find(function (r) { return r.agency === 'ugo' && norm(r.long) === norm(b.name); });
      });
      // Only show CTA buses on routes this page has schedules for.
      buses = buses.filter(function (b) { return !b.cta || b.ctaRoute; });
      // The university's Passio system also tracks the CTA routes it funds
      // or that serve campus; those come through as "Name (CTA) (CTA)".
      var byRoute = {}, named = {};
      buses.forEach(function (b) {
        var key = (b.cta ? 'cta:' : 'ugo:') + norm(b.name);
        byRoute[key] = (byRoute[key] || 0) + 1;
        var label = b.cta ? (b.ctaRoute ? '#' + b.ctaRoute.short + ' ' : 'CTA ') + b.name : 'UGo ' + b.name;
        named[label] = named[label] || { count: 0, color: b.ctaRoute ? b.ctaRoute.color : (b.color || '#800000'), cta: b.cta };
        named[label].count++;
      });
      // Tracked shuttles whose route name matches no scheduled UGo route.
      var unmatched = buses.filter(function (b) { return !b.cta && !b.ugoRoute; }).length;
      state.live = { ok: true, okAt: Date.now(), buses: buses, byRoute: byRoute, named: named, unmatched: unmatched, at: fmtTime(chicagoNow().t), err: null };
      soft(render);
    }).catch(function (e) {
      clearTimeout(timer);
      state.live.err = e && e.name === 'AbortError' ? 'no answer in time' : (e && e.message) || 'network error';
      if (state.tab === 'ugo') soft(render);
    });
  }

  function drawBuses() {
    if (!busLayer) return;
    busLayer.clearLayers();
    ctaBusLayer.clearLayers();
    focusBusLayer.clearLayers();
    var only = null;
    if (focused()) {
      only = {};
      state.results[state.selected].routes.forEach(function (r) { only[r.id] = 1; });
    }
    if (!liveFresh()) return;   // old positions would mislead
    (state.live.buses || []).forEach(function (b) { soft(function () { drawBus(b, only); }); });
  }
  function drawBus(b, only) {
    var route = b.ctaRoute || b.ugoRoute;
    if (only && !(route && only[route.id])) return;
    var color = b.ctaRoute ? b.ctaRoute.color : (b.color || '#800000');
    var label = b.ctaRoute ? esc(b.ctaRoute.short) : '&#9650;';
    var size = b.cta ? 18 : 16;
    L.marker([+b.latitude, +b.longitude], {
      icon: L.divIcon({ className: '', html: '<div class="tr-bus-icon" style="background:' + esc(color) + ';width:' + size + 'px;height:' + size + 'px;line-height:' + (size - 4) + 'px">' + label + '</div>', iconSize: [size, size], iconAnchor: [size / 2, size / 2] }),
      zIndexOffset: b.cta ? 400 : 500
    }).bindTooltip((b.cta ? 'CTA ' + (b.ctaRoute ? '#' + esc(b.ctaRoute.short) + ' ' : '') : 'UGo ') + esc(b.name) + ' (bus ' + esc(String(b.busName || b.bus || '').replace(/\(CTA\)/g, '').trim()) + ')')
      .addTo(only ? focusBusLayer : b.cta ? ctaBusLayer : busLayer);
  }

  // ---------------------------------------------------------------- form --

  function fillSelect(sel) {
    var html = '<option value="geo">📍 My location</option>';
    ['Hyde Park', 'Downtown'].forEach(function (g) {
      html += '<optgroup label="' + g + '">' + PLACES.filter(function (p) { return p.group === g; })
        .map(function (p) { return '<option value="' + p.id + '">' + esc(placeLabel(p)) + '</option>'; }).join('') + '</optgroup>';
    });
    sel.innerHTML = html;
  }
  function isPhone() { return !!(window.matchMedia && window.matchMedia(PHONE_MQ).matches); }
  // A place's name as shown here: its short name on phones.
  function placeLabel(p) { return isPhone() && p.short ? p.short : p.name; }
  // The name to show for a chosen start or destination.
  function pointLabel(pt) {
    var p = pt && PLACES.find(function (x) { return x.id === pt.id; });
    return p ? placeLabel(p) : (pt ? pt.name : '');
  }
  // After a switch between phone and larger-screen layouts.
  function relabelPlaces() {
    ['tr-from', 'tr-to'].forEach(function (id) {
      Array.prototype.forEach.call($(id).options, function (o) {
        var p = PLACES.find(function (x) { return x.id === o.value; });
        if (p) o.textContent = placeLabel(p);
      });
    });
  }

  function setPoint(k, pt, quiet) {
    state[k] = pt;
    var sel = $('tr-' + k);
    // A point picked on the map is listed (right after "My location") only
    // while it is the chosen one.
    var opt = sel.querySelector('option[value="map"]');
    if (pt && pt.id === 'map') {
      if (!opt) {
        opt = document.createElement('option');
        opt.value = 'map';
        var geo = sel.querySelector('option[value="geo"]');
        if (geo) geo.after(opt); else sel.prepend(opt);
      }
      opt.textContent = pt.name && pt.name !== 'Point on map' ? pt.name :
        'Point on map (' + pt.lat.toFixed(4) + ', ' + pt.lon.toFixed(4) + ')';
    } else if (opt) {
      opt.remove();
    }
    if (pt) sel.value = pt.id;
    state.selected = 0;
    state.selKey = null;
    state.focus = false;
    save();
    drawPins();
    if (!quiet) render();
  }

  function onSelect(k) {
    var v = $('tr-' + k).value;
    if (v === 'geo') {
      if (!navigator.geolocation) return alert('Location is not available in this browser.');
      navigator.geolocation.getCurrentPosition(function (pos) {
        setPoint(k, { id: 'geo', name: 'My location', lat: pos.coords.latitude, lon: pos.coords.longitude });
        map.setView([pos.coords.latitude, pos.coords.longitude], Math.max(map.getZoom(), 14));
      }, function (err) {
        alert('Could not get your location: ' + err.message);
      }, { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 });
      return;
    }
    var p = PLACES.find(function (x) { return x.id === v; });
    if (p) { setPoint(k, p); fitPins(); }
  }

  function save() {
    try { localStorage.setItem(STORE, JSON.stringify({ from: state.from, to: state.to })); } catch (e) { /* private mode */ }
  }
  function load() {
    try { return JSON.parse(localStorage.getItem(STORE)) || {}; } catch (e) { return {}; }
  }

  function initForm() {
    fillSelect($('tr-from'));
    fillSelect($('tr-to'));
    $('tr-from').addEventListener('change', function () { onSelect('from'); });
    $('tr-to').addEventListener('change', function () { onSelect('to'); });
    $('tr-swap').addEventListener('click', function () {
      var a = state.from, b = state.to;
      setPoint('from', b, true);
      setPoint('to', a);
    });
    // "Leave at": typed time first, then date (no picker). Both are checked
    // and tidied when the box is left or Enter is pressed; #tr-when holds the
    // result as YYYY-MM-DDTHH:MM for queryMoment().
    $('tr-when-mode').addEventListener('change', function () {
      var at = this.value === 'at';
      $('tr-at').hidden = !at;
      if (at) {
        if (!$('tr-time').value) {
          var n = chicagoNow();
          $('tr-time').value = fmtTime(n.t - n.t % 60);
          $('tr-date').value = fmtDate(n.y, n.m, n.d);
        }
        applyWhen();
        $('tr-time').focus();
        $('tr-time').select();
      } else $('tr-when-err').hidden = true;
      render();
    });
    ['tr-time', 'tr-date'].forEach(function (id) {
      $(id).addEventListener('change', function () { applyWhen(); render(); });
      $(id).addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); applyWhen(); render(); } });
    });
    Array.prototype.forEach.call(document.querySelectorAll('.tr-tab'), function (b) {
      b.addEventListener('click', function () {
        state.tab = b.getAttribute('data-tab');
        Array.prototype.forEach.call(document.querySelectorAll('.tr-tab'), function (x) {
          x.classList.toggle('is-active', x === b);
          x.setAttribute('aria-selected', x === b ? 'true' : 'false');
        });
        render();
      });
    });
    // Phones show only "Best options" (the tab row is hidden by CSS there);
    // if the screen becomes phone-sized on another tab, go back to it.
    var phone = window.matchMedia ? window.matchMedia(PHONE_MQ) : null;
    var toTrip = function () {
      relabelPlaces();
      if (D) render();
      if (!phone || !phone.matches || state.tab === 'trip') return;
      var t = document.querySelector('.tr-tab[data-tab="trip"]');
      if (t) t.click();
    };
    if (phone) {
      if (phone.addEventListener) phone.addEventListener('change', toTrip); else if (phone.addListener) phone.addListener(toTrip);
    }
  }

  function start() {
    initForm();
    fetch(window.TRANSIT_DATA_URL || '/assets/transit/schedule.json')
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (data) {
        D = data;
        $('tr-built').textContent = 'Schedules updated ' + D.generated.slice(0, 10) + '.' +
          (LIVE_URL ? ' Live CTA and Metra arrivals on.' : '');
        initMap();
        var saved = load();
        var byId = function (id) { return PLACES.find(function (p) { return p.id === id; }); };
        // A saved map point, or a saved place still on the list; otherwise the default.
        var usable = function (pt) { return pt && isFinite(pt.lat) && isFinite(pt.lon) && (pt.id === 'map' || byId(pt.id)); };
        setPoint('from', usable(saved.from) ? saved.from : byId('jones'), true);
        setPoint('to', usable(saved.to) ? saved.to : byId('loop'), true);
        render();
        fitPins();     // after render(), so the drawn trip is part of the fit
        pollLive();
        // One timer: refresh live vehicles and recompute times every 45 s.
        setInterval(function () {
          if (document.hidden) return;
          pollLive();
          if (isNow()) { render(); refreshPopup(); }
        }, LIVE_POLL_MS);
        document.addEventListener('visibilitychange', function () { if (!document.hidden) { pollLive(); render(); refreshPopup(); } });
      })
      .catch(function (e) {
        $('tr-out').innerHTML = '<p class="tr-warn">Could not load schedules: ' + esc(e.message) + '</p>';
      });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
