/* U of C Transit: schedule-based trip options between Hyde Park and
 * downtown (Metra Electric, CTA, UGo), plus live UGo shuttle positions.
 * Schedule data: assets/transit/schedule.json, built by
 * scripts/transit/build_transit_data.py. No build step; plain ES2017. */
(function () {
  'use strict';

  var TZ = 'America/Chicago';
  var WALK_MPS = 1.3;          // walking speed, m/s
  var DETOUR = 1.25;           // street grid vs straight line
  var MAX_WALK_S = 20 * 60;    // longest walk to/from a stop
  var HORIZON_S = 3 * 3600;    // how far ahead to look for departures
  var NEAR_M = 450;            // "departures near start" radius
  var PASSIO = 'https://passiogo.com/mapGetData.php';
  var PASSIO_SYSTEM = '1068';  // University of Chicago
  var LIVE_POLL_MS = 15000;
  var STORE = 'uoc-transit-v1';

  var PLACES = [
    { group: 'Hyde Park', id: 'quad', name: 'Main Quad (Reynolds Club)', lat: 41.79126, lon: -87.59864 },
    { group: 'Hyde Park', id: 'jones', name: 'Statistics (Jones Lab)', lat: 41.79020, lon: -87.60037 },
    { group: 'Hyde Park', id: 'reg', name: 'Regenstein Library', lat: 41.79210, lon: -87.59993 },
    { group: 'Hyde Park', id: 'ratner', name: 'Ratner Athletics Center', lat: 41.79430, lon: -87.60150 },
    { group: 'Hyde Park', id: 'booth', name: 'Booth (Harper Center)', lat: 41.78912, lon: -87.59563 },
    { group: 'Hyde Park', id: 'ucmc', name: 'UChicago Medicine', lat: 41.78860, lon: -87.60430 },
    { group: 'Hyde Park', id: 'logan', name: 'Logan Center for the Arts', lat: 41.78540, lon: -87.60380 },
    { group: 'Hyde Park', id: 'woodlawn', name: 'Woodlawn Commons (61st & Ellis)', lat: 41.78440, lon: -87.60120 },
    { group: 'Hyde Park', id: 'harper', name: 'Harper Court (53rd St)', lat: 41.79970, lon: -87.58850 },
    { group: 'Hyde Park', id: 'msi', name: 'Museum of Science & Industry', lat: 41.79060, lon: -87.58310 },
    { group: 'Hyde Park', id: 'point', name: 'Promontory Point', lat: 41.79530, lon: -87.57760 },
    { group: 'Downtown', id: 'loop', name: 'The Loop (Millennium Park)', lat: 41.88260, lon: -87.62260 },
    { group: 'Downtown', id: 'gleacher', name: 'Gleacher Center', lat: 41.88930, lon: -87.62190 },
    { group: 'Downtown', id: 'magmile', name: 'Magnificent Mile (Michigan & Chicago)', lat: 41.89680, lon: -87.62440 },
    { group: 'Downtown', id: 'union', name: 'Union Station', lat: 41.87860, lon: -87.64030 },
    { group: 'Downtown', id: 'ogilvie', name: 'Ogilvie Transportation Center', lat: 41.88260, lon: -87.64060 },
    { group: 'Downtown', id: 'museum', name: 'Museum Campus (Field Museum)', lat: 41.86630, lon: -87.61700 },
    { group: 'Downtown', id: 'navy', name: 'Navy Pier', lat: 41.89170, lon: -87.60860 }
  ];

  var D = null;              // schedule data
  var state = {
    from: null, to: null,    // {id, name, lat, lon}
    pick: null,              // 'from' | 'to' while waiting for a map click
    tab: 'trip',
    selected: 0,
    results: [],
    live: { ok: false, buses: [], byRoute: {}, at: null, err: null }
  };
  var map, layers = {}, pins = {}, highlight, busLayer, ctaBusLayer;
  var activeCache = {};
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
    var prev = new Date(Date.UTC(y, m - 1, d - 1));
    return { key: dayKey(day), wd: (day.getUTCDay() + 6) % 7, prevKey: dayKey(prev), prevWd: (prev.getUTCDay() + 6) % 7, t: t };
  }
  function dayKey(dt) {
    return '' + dt.getUTCFullYear() + pad(dt.getUTCMonth() + 1) + pad(dt.getUTCDate());
  }
  function pad(n) { return (n < 10 ? '0' : '') + n; }

  function queryMoment() {
    if ($('tr-when-mode').value === 'at' && $('tr-when').value) {
      var v = $('tr-when').value.match(/(\d+)-(\d+)-(\d+)T(\d+):(\d+)/);
      if (v) return moment(+v[1], +v[2], +v[3], +v[4] * 3600 + +v[5] * 60);
    }
    var n = chicagoNow();
    return moment(n.y, n.m, n.d, n.t);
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

  // Two service-day frames cover after-midnight trips (times past 24:00).
  function frames(q) {
    return [
      { set: activeServices(q.key, q.wd), off: 0 },
      { set: activeServices(q.prevKey, q.prevWd), off: -86400 }
    ];
  }

  // Trip encoding: [svc, dep0, (arr_i - dep_{i-1}, dep_i - arr_i)...]
  function decode(enc, n) {
    var dep = new Array(n), arr = new Array(n);
    dep[0] = arr[0] = enc[1];
    for (var i = 1, k = 2; i < n; i++, k += 2) {
      arr[i] = dep[i - 1] + enc[k];
      dep[i] = arr[i] + enc[k + 1];
    }
    return { dep: dep, arr: arr };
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

  // ------------------------------------------------------------- planner --

  // Direct (one-vehicle) options from A to B, grouped by route.
  function plan(A, B, q) {
    var T = q.t, fr = frames(q);
    var byRoute = {};
    D.patterns.forEach(function (p, pi) {
      var oc = [], dc = [];
      for (var i = 0; i < p.s.length; i++) {
        var st = D.stops[p.s[i]];
        var wo = walkSecs(A, st[1], st[2]);
        if (wo <= MAX_WALK_S && !(flag(p, i) & 1) && i < p.s.length - 1) oc.push([i, wo]);
        var wd = walkSecs(B, st[1], st[2]);
        if (wd <= MAX_WALK_S && !(flag(p, i) & 2) && i > 0) dc.push([i, wd]);
      }
      if (!oc.length || !dc.length) return;
      if (oc[0][0] >= dc[dc.length - 1][0]) return;
      var n = p.s.length;
      fr.forEach(function (f) {
        for (var t = 0; t < p.t.length; t++) {
          var enc = p.t[t];
          if (enc[1] + f.off > T + HORIZON_S) break;
          if (!f.set.has(enc[0])) continue;
          var tm = decode(enc, n), best = null;
          for (var a = 0; a < oc.length; a++) {
            var i = oc[a][0], wo = oc[a][1], dep = tm.dep[i] + f.off;
            if (dep < T + wo || dep > T + HORIZON_S) continue;
            for (var b = 0; b < dc.length; b++) {
              var j = dc[b][0];
              if (j <= i) continue;
              var total = tm.arr[j] + f.off + dc[b][1];
              var walk = wo + dc[b][1];
              if (!best || total < best.total || (total === best.total && walk < best.walk)) {
                best = { pi: pi, i: i, j: j, dep: dep, arr: tm.arr[j] + f.off, wo: wo, wd: dc[b][1], total: total, walk: walk };
              }
            }
          }
          if (best) (byRoute[p.r] = byRoute[p.r] || []).push(best);
        }
      });
    });

    var walkOnly = walkSecs(A, B.lat, B.lon);
    var groups = Object.keys(byRoute).map(function (r) {
      var opts = byRoute[r].sort(function (x, y) { return x.total - y.total || x.walk - y.walk; });
      var seen = {}, uniq = [];
      opts.forEach(function (o) { if (!seen[o.dep]) { seen[o.dep] = 1; uniq.push(o); } });
      uniq.sort(function (x, y) { return x.total - y.total; });
      return { route: D.routes[r], best: uniq[0], later: uniq.slice(1, 4) };
    }).filter(function (g) { return g.best.total < T + walkOnly; });

    groups.forEach(function (g) { g.status = liveStatus(g.route, g.best.dep - T); });
    groups.sort(function (x, y) {
      return (x.status === 'off') - (y.status === 'off') || x.best.total - y.best.total;
    });
    return { groups: groups, walk: walkOnly, T: T };
  }

  // UGo schedules in the feed ignore breaks, so lean on the live tracker:
  // a shuttle route with no tracked bus in the next hour is marked off.
  function liveStatus(route, wait) {
    if (!state.live.ok || route.mode === 'rail') return 'sched';
    var n = state.live.byRoute[route.agency + ':' + norm(route.long)] || 0;
    if (n > 0) return route.agency === 'ugo' ? 'live' : 'live-cta';
    return route.agency === 'ugo' && wait < 3600 ? 'off' : 'sched';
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
    var n = p.s.length;
    horizon = horizon || HORIZON_S;
    fr.forEach(function (f) {
      for (var t = 0; t < p.t.length; t++) {
        var enc = p.t[t];
        if (enc[1] + f.off > T + horizon) break;
        if (!f.set.has(enc[0])) continue;
        var dep = decode(enc, n).dep[i] + f.off;
        if (dep >= T && dep <= T + horizon) out.push(dep);
      }
    });
  }
  function uniqSorted(a) {
    a.sort(function (x, y) { return x - y; });
    return a.filter(function (x, i) { return i === 0 || x !== a[i - 1]; });
  }

  // -------------------------------------------------------------- render --

  function tag(route) {
    var label = route.agency === 'cta' && route.mode === 'bus' ? '#' + route.short : route.short;
    if (route.agency === 'ugo') label = 'UGo ' + route.long;
    return '<span class="tr-tag" style="background:' + route.color + ';color:' + route.text + '">' + esc(label) + '</span>';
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
  function badge(status, route) {
    if (route && route.agency === 'ugo') {
      var approx = ' <span class="tr-badge sched" title="The university publishes only rough shuttle timetables">times approximate</span>';
      if (status === 'live') return '<span class="tr-badge live">shuttle running now</span>' + approx;
      if (status === 'off') return '<span class="tr-badge off">no shuttle tracked now</span>';
      return approx;
    }
    if (status === 'live') return '<span class="tr-badge live">shuttle running now</span>';
    if (status === 'live-cta') return '<span class="tr-badge live">buses tracked live on map</span>';
    if (status === 'off') return '<span class="tr-badge off">no shuttle tracked now</span>';
    return '<span class="tr-badge sched">scheduled</span>';
  }

  function render() {
    if (!D) return;
    var out = $('tr-out');
    if (state.tab === 'trip') out.innerHTML = renderTrip();
    else if (state.tab === 'near') out.innerHTML = renderNear();
    else if (state.tab === 'metra') out.innerHTML = renderMetra();
    else out.innerHTML = renderLive();
    if (state.tab === 'trip') {
      Array.prototype.forEach.call(out.querySelectorAll('.tr-opt[data-i]'), function (el) {
        el.addEventListener('click', function () {
          state.selected = +el.getAttribute('data-i');
          render();
        });
      });
      drawSelected();
    } else {
      clearHighlight();
    }
  }

  function renderTrip() {
    if (!state.from || !state.to) return '<p class="tr-muted">Choose where you are starting and where you are going.</p>';
    var q = queryMoment();
    var r = plan(state.from, state.to, q);
    state.results = r.groups;
    if (state.selected >= r.groups.length) state.selected = 0;
    var html = '';
    if (!r.groups.length) {
      html += '<p class="tr-muted">No direct ride beats walking in the next ' + HORIZON_S / 3600 + ' hours.</p>';
    }
    r.groups.forEach(function (g, k) {
      var o = g.best, p = D.patterns[o.pi];
      var leave = o.dep - o.wo;
      html += '<div class="tr-opt' + (k === 0 ? ' is-best' : '') + (k === state.selected ? ' is-selected' : '') + '" data-i="' + k + '">' +
        '<div class="tr-opt-head"><span>' + tag(g.route) + badge(g.status, g.route) + '</span>' +
        '<span><span class="tr-opt-arr">' + fmtTime(o.arr + o.wd) + '</span> <span class="tr-opt-dur">' + fmtMin(o.total - r.T) + '</span></span></div>' +
        '<div class="tr-opt-body">Leave <b>' + fmtIn(leave - r.T) + '</b> (' + fmtTime(leave) + '). ' +
        'Walk ' + fmtMin(o.wo) + ' to <b>' + esc(stopName(p.s[o.i])) + '</b>, ' +
        'board at ' + fmtTime(o.dep) + ' toward ' + esc(p.h) + ', ' +
        'ride ' + fmtMin(o.arr - o.dep) + ' to <b>' + esc(stopName(p.s[o.j])) + '</b>, walk ' + fmtMin(o.wd) + '.</div>' +
        (g.later.length ? '<div class="tr-opt-next">Later: ' + g.later.map(function (x) { return fmtTime(x.dep); }).join(', ') + '</div>' : '') +
        '</div>';
    });
    html += '<div class="tr-opt" style="cursor:default"><div class="tr-opt-head"><span><span class="tr-tag" style="background:#555;color:#fff">Walk</span></span>' +
      '<span><span class="tr-opt-arr">' + fmtTime(r.T + r.walk) + '</span> <span class="tr-opt-dur">' + fmtMin(r.walk) + '</span></span></div>' +
      '<div class="tr-opt-body">Walk the whole way (about ' + (meters(state.from.lat, state.from.lon, state.to.lat, state.to.lon) * DETOUR / 1609).toFixed(1) + ' mi).</div></div>';
    if (state.live.err) html += '<p class="tr-warn">Live UGo tracker unavailable, so shuttle times are schedule-only.</p>';
    return html;
  }

  function renderNear() {
    if (!state.from) return '<p class="tr-muted">Choose a starting point.</p>';
    var q = queryMoment();
    var rows = nearby(state.from, q, NEAR_M);
    if (!rows.length) return '<p class="tr-muted">Nothing departs within ' + NEAR_M + ' m of ' + esc(state.from.name) + ' in the next few hours.</p>';
    var html = '<div class="tr-board"><p class="tr-muted">Within about ' + Math.round(NEAR_M * DETOUR / WALK_MPS / 60) + ' minutes’ walk of ' + esc(state.from.name) + '.</p><table><tr><th>Route</th><th>Stop</th><th>Next</th></tr>';
    rows.forEach(function (r) {
      html += '<tr><td>' + tag(r.route) + '<br><span class="tr-muted">to ' + esc(r.head) + '</span></td><td>' + esc(stopName(r.stop)) +
        '</td><td class="t">' + r.deps.map(function (d) { return fmtTime(d) + ' <span class="tr-muted">(' + fmtIn(d - q.t) + ')</span>'; }).join('<br>') + '</td></tr>';
    });
    return html + '</table></div>';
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
        html += '<tr><td class="t">' + (a ? fmtTime(a.dep) + ' <span class="tr-muted">(' + fmtIn(a.dep - q.t) + ')</span>' : '') + '</td>' +
          '<td class="t">' + (a ? fmtTime(a.arr) : '') + '</td>' +
          '<td class="t">' + (b ? fmtTime(b.dep) + ' <span class="tr-muted">leaves Millennium ' + fmtTime(b.origin) + '</span>' : '') + '</td></tr>';
      }
      if (!inb.length && !outb.length) html += '<tr><td colspan="3" class="tr-muted">No trains in the next few hours.</td></tr>';
      html += '</table>';
    });
    return html + '<p class="tr-muted">Scheduled times. For delays, see <a href="https://metra.com/train-tracker">Metra Train Tracker</a>.</p></div>';
  }

  // For Metra: trips from stop i (dep) to stop j (arr); outbound records the
  // downtown origin time instead.
  function collectTrips(p, i, j, fr, T, out, outbound) {
    var n = p.s.length;
    fr.forEach(function (f) {
      for (var t = 0; t < p.t.length; t++) {
        var enc = p.t[t];
        if (enc[1] + f.off > T + HORIZON_S + 3600) break;
        if (!f.set.has(enc[0])) continue;
        var tm = decode(enc, n);
        var dep = (outbound ? tm.arr[i] : tm.dep[i]) + f.off;
        if (dep < T || dep > T + HORIZON_S + 3600) continue;
        out.push({ dep: dep, arr: tm.arr[j] + f.off, origin: tm.dep[0] + f.off });
      }
    });
  }
  function dedupeDep(a) { return a.filter(function (x, i) { return i === 0 || x.dep !== a[i - 1].dep; }); }

  function renderLive() {
    var L = state.live;
    if (L.err && !L.ok) return '<p class="tr-warn">Couldn’t reach the UGo live tracker (' + esc(L.err) + ').</p>';
    if (!L.ok) return '<p class="tr-muted">Loading live shuttle positions…</p>';
    var names = Object.keys(L.named);
    var html = '<div class="tr-board"><p class="tr-muted">Updated ' + L.at + '. Refreshes every ' + LIVE_POLL_MS / 1000 + ' s.</p>';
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

  function initMap() {
    map = L.map('tr-map', { zoomControl: true, preferCanvas: true }).setView([41.835, -87.605], 12);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
    }).addTo(map);

    var groups = { metra: 'Metra Electric', rail: 'CTA trains', bus: 'CTA buses', ugo: 'UGo shuttles' };
    Object.keys(groups).forEach(function (k) { layers[k] = L.layerGroup().addTo(map); });
    var busStops = L.layerGroup();
    var modeKey = function (r) { return r.agency === 'metra' ? 'metra' : r.agency === 'ugo' ? 'ugo' : r.mode === 'rail' ? 'rail' : 'bus'; };

    var drawn = {};
    D.patterns.forEach(function (p) {
      var r = D.routes[p.r];
      if (p.shape == null || drawn[p.shape]) return;
      drawn[p.shape] = 1;
      D.shapes[p.shape].forEach(function (line) {
        L.polyline(line, { color: r.color, weight: r.mode === 'bus' ? 2.5 : 4, opacity: 0.55, interactive: false })
          .addTo(layers[modeKey(r)]);
      });
    });

    var stopMode = {};
    D.patterns.forEach(function (p) {
      var k = modeKey(D.routes[p.r]);
      p.s.forEach(function (s) { if (!stopMode[s] || k !== 'bus') stopMode[s] = k; });
    });
    Object.keys(stopMode).forEach(function (s) {
      var st = D.stops[s], k = stopMode[s], big = k === 'metra' || k === 'rail';
      var m = L.circleMarker([st[1], st[2]], {
        radius: big ? 5 : 3.5, weight: 1.5, color: '#fff', fillOpacity: 1,
        fillColor: k === 'metra' ? '#EB5C00' : k === 'rail' ? '#333' : k === 'ugo' ? '#800000' : '#5b6b7b'
      });
      m.on('click', function () { m.bindPopup(stopPopup(+s)).openPopup(); });
      m.addTo(k === 'bus' ? busStops : layers[k]);
    });
    var syncBusStops = function () {
      if (map.getZoom() >= 15 && map.hasLayer(layers.bus)) busStops.addTo(map); else busStops.remove();
    };
    map.on('zoomend overlayadd overlayremove', syncBusStops);

    busLayer = L.layerGroup().addTo(map);
    ctaBusLayer = L.layerGroup().addTo(map);
    var overlays = {};
    Object.keys(groups).forEach(function (k) { overlays[groups[k]] = layers[k]; });
    overlays['Live UGo shuttles'] = busLayer;
    overlays['Live CTA buses'] = ctaBusLayer;
    L.control.layers(null, overlays, { collapsed: true }).addTo(map);

    map.on('click', function (e) {
      if (state.pick) {
        setPoint(state.pick, { id: 'map', name: 'Point on map', lat: e.latlng.lat, lon: e.latlng.lng });
        state.pick = null;
        return;
      }
      var div = document.createElement('div');
      div.innerHTML = '<button type="button" data-k="from">Start here</button> <button type="button" data-k="to">Go here</button>';
      var pop = L.popup().setLatLng(e.latlng).setContent(div).openOn(map);
      Array.prototype.forEach.call(div.querySelectorAll('button'), function (b) {
        b.addEventListener('click', function () {
          setPoint(b.getAttribute('data-k'), { id: 'map', name: 'Point on map', lat: e.latlng.lat, lon: e.latlng.lng });
          map.closePopup(pop);
        });
      });
    });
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
    list.forEach(function (r) {
      html += '<tr><td>' + tag(r.route) + '</td><td>to ' + esc(r.head) + '</td><td>' + r.deps.map(fmtTime).join(', ') + '</td></tr>';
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
          setPoint(k, { id: 'map', name: 'Point on map', lat: ll.lat, lon: ll.lng });
        });
    });
  }

  function clearHighlight() { if (highlight) { highlight.remove(); highlight = null; } }

  function drawSelected() {
    clearHighlight();
    var g = state.results[state.selected];
    if (!g) return;
    var o = g.best, p = D.patterns[o.pi];
    var pts = p.s.slice(o.i, o.j + 1).map(function (s) { return [D.stops[s][1], D.stops[s][2]]; });
    var a = pts[0], b = pts[pts.length - 1];
    highlight = L.layerGroup([
      L.polyline([[state.from.lat, state.from.lon], a], { color: '#333', weight: 3, dashArray: '4 6' }),
      L.polyline(pts, { color: g.route.color, weight: 7, opacity: 0.9 }),
      L.polyline([b, [state.to.lat, state.to.lon]], { color: '#333', weight: 3, dashArray: '4 6' }),
      L.circleMarker(a, { radius: 6, color: '#000', weight: 2, fillColor: '#fff', fillOpacity: 1 }).bindTooltip('Board: ' + D.stops[p.s[o.i]][0]),
      L.circleMarker(b, { radius: 6, color: '#000', weight: 2, fillColor: '#fff', fillOpacity: 1 }).bindTooltip('Get off: ' + D.stops[p.s[o.j]][0])
    ]).addTo(map);
  }

  function fitPins() {
    if (state.from && state.to) {
      map.fitBounds(L.latLngBounds([[state.from.lat, state.from.lon], [state.to.lat, state.to.lon]]).pad(0.25));
    }
  }

  // ---------------------------------------------------------------- live --

  function pollLive() {
    if (document.hidden) return;
    var body = 'json=' + encodeURIComponent(JSON.stringify({ s0: PASSIO_SYSTEM, sA: 1 }));
    fetch(PASSIO + '?getBuses=2', {
      method: 'POST', body: body,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
    }).then(function (r) { return r.json(); }).then(function (j) {
      var buses = [];
      Object.keys(j.buses || {}).forEach(function (k) {
        (j.buses[k] || []).forEach(function (b) {
          if (b && b.latitude && !+b.outOfService && String(b.userId) === PASSIO_SYSTEM) buses.push(b);
        });
      });
      buses.forEach(function (b) {
        var raw = b.route || '';
        b.cta = /\(CTA\)/.test(raw);
        b.name = raw.replace(/\(CTA\)/g, '').trim();
        b.ctaRoute = b.cta ? D.routes.find(function (r) { return r.agency === 'cta' && norm(r.long) === norm(b.name); }) : null;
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
      state.live = { ok: true, buses: buses, byRoute: byRoute, named: named, at: fmtTime(chicagoNow().t), err: null };
      drawBuses();
      render();
    }).catch(function (e) {
      state.live.err = (e && e.message) || 'network error';
      if (state.tab === 'ugo') render();
    });
  }

  function drawBuses() {
    busLayer.clearLayers();
    ctaBusLayer.clearLayers();
    state.live.buses.forEach(function (b) {
      var color = b.ctaRoute ? b.ctaRoute.color : (b.color || '#800000');
      var label = b.ctaRoute ? esc(b.ctaRoute.short) : '&#9650;';
      var size = b.cta ? 20 : 18;
      L.marker([+b.latitude, +b.longitude], {
        icon: L.divIcon({ className: '', html: '<div class="tr-bus-icon" style="background:' + esc(color) + ';width:' + size + 'px;height:' + size + 'px;line-height:' + (size - 4) + 'px">' + label + '</div>', iconSize: [size, size], iconAnchor: [size / 2, size / 2] }),
        zIndexOffset: b.cta ? 400 : 500
      }).bindTooltip((b.cta ? 'CTA ' + (b.ctaRoute ? '#' + esc(b.ctaRoute.short) + ' ' : '') : 'UGo ') + esc(b.name) + ' (bus ' + esc(String(b.busName || b.bus || '').replace(/\(CTA\)/g, '').trim()) + ')')
        .addTo(b.cta ? ctaBusLayer : busLayer);
    });
  }

  // ---------------------------------------------------------------- form --

  function fillSelect(sel) {
    var html = '<option value="geo">📍 My location</option><option value="map">Point on map (click the map)</option>';
    ['Hyde Park', 'Downtown'].forEach(function (g) {
      html += '<optgroup label="' + g + '">' + PLACES.filter(function (p) { return p.group === g; })
        .map(function (p) { return '<option value="' + p.id + '">' + esc(p.name) + '</option>'; }).join('') + '</optgroup>';
    });
    sel.innerHTML = html;
  }

  function setPoint(k, pt, quiet) {
    state[k] = pt;
    var sel = $('tr-' + k);
    if (pt && pt.id === 'map') {
      var opt = sel.querySelector('option[value="map"]');
      opt.textContent = 'Point on map (' + pt.lat.toFixed(4) + ', ' + pt.lon.toFixed(4) + ')';
    }
    if (pt) sel.value = pt.id;
    state.selected = 0;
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
    if (v === 'map') {
      state.pick = k;
      $('tr-out').insertAdjacentHTML('afterbegin', '<p class="tr-warn">Click the map to set your ' + (k === 'from' ? 'start' : 'destination') + '.</p>');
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
    $('tr-when-mode').addEventListener('change', function () {
      var at = this.value === 'at';
      $('tr-when').hidden = !at;
      if (at && !$('tr-when').value) {
        var n = chicagoNow();
        $('tr-when').value = n.y + '-' + pad(n.m) + '-' + pad(n.d) + 'T' + pad(Math.floor(n.t / 3600)) + ':' + pad(Math.floor(n.t % 3600 / 60));
      }
      render();
    });
    $('tr-when').addEventListener('change', render);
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
  }

  function start() {
    initForm();
    fetch(window.TRANSIT_DATA_URL || '/assets/transit/schedule.json')
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (data) {
        D = data;
        $('tr-built').textContent = 'Schedules updated ' + D.generated.slice(0, 10) + '.';
        initMap();
        var saved = load();
        var byId = function (id) { return PLACES.find(function (p) { return p.id === id; }); };
        setPoint('from', saved.from && saved.from.id !== 'geo' ? saved.from : byId('quad'), true);
        setPoint('to', saved.to && saved.to.id !== 'geo' ? saved.to : byId('loop'), true);
        fitPins();
        render();
        pollLive();
        setInterval(pollLive, LIVE_POLL_MS);
        setInterval(function () { if ($('tr-when-mode').value === 'now') render(); }, 30000);
        document.addEventListener('visibilitychange', function () { if (!document.hidden) { pollLive(); render(); } });
      })
      .catch(function (e) {
        $('tr-out').innerHTML = '<p class="tr-warn">Could not load schedules: ' + esc(e.message) + '</p>';
      });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
