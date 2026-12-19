/* Rough UGo shuttle arrival estimates, for shuttles Passio GO reports a
 * position for but predicts nothing about. Used by the transit page and the
 * status page; plain ES5, no dependencies.
 *
 * How: the timetable (assets/transit/schedule.json) has, for each route, its
 * stops in order, the path the shuttle drives (shape) and scheduled times
 * between stops. A shuttle's GPS position is placed on that path (using its
 * heading to tell the two sides of a street apart), which says which stops it
 * is between and how far along. The time to the next stop is the scheduled
 * travel time of that stretch times the part still to go; later stops add
 * the scheduled travel and dwell times after it. Loop routes wrap around.
 *
 *   UgoEstimate.forBus(D, bus[, nowMs]) -> null, or
 *     { route: index into D.routes, pattern: index into D.patterns,
 *       stops: [{ si: index into D.stops, inS: seconds from the position }] }
 *   bus: a Passio getBuses vehicle ({ route, latitude, longitude, calculatedCourse }).
 */
(function (root) {
  'use strict';

  var OFF_ROUTE_M = 150;      // farther than this from the path: no estimate
  var STOP_SNAP_M = 40;       // a stop this close to the path is "on" it
  var PASSED_M = 15;          // a stop this little ahead counts as reached
  var FALLBACK_MPS = 5;       // ~18 km/h, when the timetable has no time
  var DETOUR = 1.3;           // street grid vs straight line
  var HORIZON_S = 60 * 60;    // estimate this far ahead
  var cache = typeof WeakMap === 'function' ? new WeakMap() : null;

  function norm(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, ''); }

  // Flat x/y in meters around a reference latitude (fine at city scale).
  function projector(lat0) {
    var ky = 110540, kx = 111320 * Math.cos(lat0 * Math.PI / 180);
    return function (lat, lon) { return [lon * kx, lat * ky]; };
  }
  function median(a) {
    if (!a.length) return 0;
    a = a.slice().sort(function (x, y) { return x - y; });
    var m = a.length >> 1;
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
  }
  function angleDiff(a, b) { var d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; }

  // Everything about one pattern that doesn't depend on the bus, made once.
  function prepare(D, pi) {
    var store = cache && cache.get(D);
    if (!store && cache) { store = {}; cache.set(D, store); }
    if (store && store[pi]) return store[pi];
    var p = D.patterns[pi], lines = D.shapes[p.shape] || [];
    var pts = [];
    lines.forEach(function (line) { line.forEach(function (q) { pts.push(q); }); });
    if (pts.length < 2) return null;
    var xy = projector(pts[0][0]);
    var P = pts.map(function (q) { return xy(q[0], q[1]); });
    var cum = [0];
    for (var i = 1; i < P.length; i++) cum.push(cum[i - 1] + Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1]));
    var g = { p: p, P: P, cum: cum, xy: xy, len: cum[cum.length - 1] };
    // Each stop's distance along the path, in order: walk forward from the
    // previous stop and take the first close approach (a later pass along the
    // same street is not this stop).
    var from = 0, along = [];
    p.s.forEach(function (si, k) {
      var s = D.stops[si], q = xy(s[1], s[2]), best = null;
      for (var j = from; j < P.length - 1; j++) {
        var h = onSegment(g, j, q);
        if (!best || h.d < best.d) best = h;
        else if (best.d < STOP_SNAP_M && h.d > best.d + STOP_SNAP_M) break;
      }
      // The last stop of a loop is where it started: the end of the path.
      if (k === p.s.length - 1 && k > 0 && si === p.s[0]) best = { along: g.len, seg: P.length - 2, d: 0 };
      if (!best) best = { along: along.length ? along[along.length - 1] : 0, seg: from, d: 0 };
      if (along.length && best.along < along[along.length - 1]) best.along = along[along.length - 1];
      along.push(best.along);
      from = best.seg;
    });
    g.along = along;
    // Scheduled travel (stop k-1 to k) and dwell (at k), medians over trips.
    // Trip encoding: [svc, dep0, (arr_k - dep_{k-1}, dep_k - arr_k)...].
    var n = p.s.length, travel = [0], dwell = [0];
    for (var k = 1; k < n; k++) {
      var tr = [], dw = [];
      p.t.forEach(function (enc) { tr.push(enc[2 * k]); dw.push(enc[2 * k + 1]); });
      travel.push(median(tr)); dwell.push(median(dw));
    }
    g.travel = travel; g.dwell = dwell;
    g.loop = n > 1 && p.s[0] === p.s[n - 1];
    if (store) store[pi] = g;
    return g;
  }

  // Closest point to q on segment j of the path: distance, distance along, bearing.
  function onSegment(g, j, q) {
    var a = g.P[j], b = g.P[j + 1], dx = b[0] - a[0], dy = b[1] - a[1], L2 = dx * dx + dy * dy;
    var t = L2 ? Math.max(0, Math.min(1, ((q[0] - a[0]) * dx + (q[1] - a[1]) * dy) / L2)) : 0;
    var x = a[0] + t * dx, y = a[1] + t * dy;
    return { d: Math.hypot(q[0] - x, q[1] - y), along: g.cum[j] + t * Math.sqrt(L2), seg: j,
      bearing: (Math.atan2(dx, dy) * 180 / Math.PI + 360) % 360 };
  }

  // Where the bus is on the pattern's path, or null if it's off it.
  function locate(g, lat, lon, course) {
    var q = g.xy(lat, lon), best = null, bestAny = null;
    for (var j = 0; j < g.P.length - 1; j++) {
      var h = onSegment(g, j, q);
      if (!bestAny || h.d < bestAny.d) bestAny = h;
      // Prefer a stretch heading the way the bus is (within 90 degrees).
      if (isFinite(course) && angleDiff(h.bearing, course) > 90) continue;
      if (!best || h.d < best.d) best = h;
    }
    if (!best || best.d > OFF_ROUTE_M) best = isFinite(course) ? null : bestAny;
    return best && best.d <= OFF_ROUTE_M ? best : null;
  }

  function secsFor(g, k, meters) {
    return g.travel[k] > 0 ? g.travel[k] : meters * DETOUR / FALLBACK_MPS;
  }


  // ---- the timetable's departures from a pattern's first stop ----
  function chicagoNow(ms) {
    var p = {};
    new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms)).forEach(function (x) { p[x.type] = x.value; });
    return { y: +p.year, m: +p.month, d: +p.day, t: (+p.hour % 24) * 3600 + +p.minute * 60 + +p.second };
  }
  function dayOf(y, m, d) {
    var dt = new Date(Date.UTC(y, m - 1, d)), pad = function (n) { return (n < 10 ? '0' : '') + n; };
    return { key: '' + dt.getUTCFullYear() + pad(dt.getUTCMonth() + 1) + pad(dt.getUTCDate()), wd: (dt.getUTCDay() + 6) % 7 };
  }
  // Same rule as the transit page: services: [days Mon..Sun, start, end, added dates, removed dates].
  function running(D, day) {
    var set = {};
    D.services.forEach(function (s, i) {
      var on = s[1] <= day.key && day.key <= s[2] && s[0][day.wd] === '1' && s[4].indexOf(day.key) < 0;
      if (on || s[3].indexOf(day.key) >= 0) set[i] = 1;
    });
    return set;
  }
  // Scheduled departures from the pattern's first stop, in seconds from today's
  // Chicago midnight (yesterday's trips past 24:00 and tomorrow's included).
  function departures(D, g, now) {
    var c = chicagoNow(now), tag = c.y + '-' + c.m + '-' + c.d;
    if (g.depTag === tag) return g.deps;
    var out = [];
    [-1, 0, 1].forEach(function (off) {
      var set = running(D, dayOf(c.y, c.m, c.d + off));
      g.p.t.forEach(function (enc) { if (set[enc[0]]) out.push(enc[1] + off * 86400); });
    });
    g.deps = out.sort(function (x, y) { return x - y; });
    g.depTag = tag;
    return g.deps;
  }
  // The first scheduled departure at or after T (secs from midnight), or null.
  function nextDep(deps, T) {
    for (var i = 0; i < deps.length; i++) if (deps[i] >= T) return deps[i];
    return null;
  }

  // From the end of the path straight back to its start (no timetable time).
  function backToStart(g) {
    var e = g.P[g.P.length - 1], s = g.P[0];
    return Math.hypot(e[0] - s[0], e[1] - s[1]) * DETOUR / FALLBACK_MPS;
  }

  function forBus(D, bus, nowMs) {
    if (!D || !bus) return null;
    var now = nowMs || Date.now();
    var lat = +bus.latitude, lon = +bus.longitude, course = parseFloat(bus.calculatedCourse);
    if (!isFinite(lat) || !isFinite(lon) || !lat) return null;
    var name = norm(String(bus.route || '').replace(/\(CTA\)/g, ''));
    var ri = -1;
    D.routes.forEach(function (r, i) { if (r.agency === 'ugo' && norm(r.long) === name) ri = i; });
    if (ri < 0) return null;
    // The route's pattern whose path the bus is closest to.
    var pats = [], best = null;
    D.patterns.forEach(function (p, pi) { if (p.r === ri && p.t && p.t.length) pats.push(pi); });
    pats.forEach(function (pi) {
      var g = prepare(D, pi), at = g && locate(g, lat, lon, course);
      if (at && (!best || at.d < best.at.d)) best = { g: g, at: at, pi: pi };
    });
    if (!best) return null;
    var g = best.g, a = best.at.along, n = g.p.s.length, out = [];
    var deps = departures(D, g, now), T0 = chicagoNow(now).t;
    var wraps = g.loop || pats.length === 1;
    // Leaving the first stop at t (from now) at the earliest: waits for the
    // next scheduled departure; null when there is none (service is over).
    var leave = function (t) {
      var d = nextDep(deps, T0 + t - 120);   // a run up to 2 min late still counts
      return d == null || d - T0 > t + 2 * 3600 ? null : Math.max(t, d - T0);
    };

    // Where the bus is: k is the next stop ahead, t the time to it.
    var k = 0, t;
    while (k < n && g.along[k] <= a + PASSED_M) k++;
    var atStart = (k === 1 && a - g.along[0] < 60) || (k === n && g.loop);
    if (k === n) {
      if (!wraps) return null;
      if (g.loop) { k = 1; t = 0; } else { k = 0; t = backToStart(g); }
    }
    if (atStart) {
      // At the first stop: perhaps waiting there for its next run.
      t = leave(0);
      if (t == null) return null;
      t += secsFor(g, 1, g.along[1] - g.along[0]);
      k = 1;
    } else if (t == null) {
      if (k === 0) t = (g.along[0] - a) * DETOUR / FALLBACK_MPS;
      else {
        var span = g.along[k] - g.along[k - 1];
        t = secsFor(g, k, span) * (span > 0 ? Math.max(0, Math.min(1, (g.along[k] - a) / span)) : 1);
      }
    }

    // That stop, then the ones after it on the timetable's times.
    var guard = 0;
    while (t <= HORIZON_S && guard++ < 3 * n) {
      out.push({ si: g.p.s[k], inS: Math.round(t) });
      var atEnd = k === n - 1;
      if (k === 0 || (atEnd && g.loop)) {
        // At the first stop (a loop's last stop is its first): wait for the next run.
        var l = leave(t + g.dwell[k]);
        if (l == null) break;
        k = 1; t = l + secsFor(g, 1, g.along[1] - g.along[0]);
      } else if (!atEnd) { t += g.dwell[k] + secsFor(g, k + 1, g.along[k + 1] - g.along[k]); k++; }
      else if (pats.length === 1) { t += g.dwell[k] + backToStart(g); k = 0; }
      else break;
    }
    return out.length ? { route: ri, pattern: best.pi, stops: out } : null;
  }

  root.UgoEstimate = { forBus: forBus };
})(typeof window !== 'undefined' ? window : this);
