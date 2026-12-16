"""Build the compact schedule file used by the U of C transit page.

Downloads the public GTFS schedules for Metra, CTA and UChicago's UGo
shuttles (published through Passio), trims every trip to the area in BBOX
(Hyde Park to downtown), keeps every CTA route and the chosen Metra lines
that still have a trip with two or more stops there, and writes
assets/transit/schedule.json.

Standard library only, so it runs in GitHub Actions without installs.

    python scripts/transit/build_transit_data.py              # download feeds
    python scripts/transit/build_transit_data.py --cache DIR  # reuse zips in DIR
"""

import argparse
import csv
import datetime as dt
import io
import json
import math
import os
import sys
import urllib.request
import zipfile
from collections import defaultdict

FEEDS = {
    "metra": "https://schedules.metrarail.com/gtfs/schedule.zip",
    "cta": "https://www.transitchicago.com/downloads/sch_data/google_transit.zip",
    "ugo": "https://passio3.com/chicago/passioTransit/gtfs/google_transit.zip",
}

# Metra lines to keep (route_id) and how to label them. Every CTA bus and
# train route is kept if one of its trips has two or more stops in BBOX.
METRA_ROUTES = {"ME": "Metra Electric", "RI": "Rock Island", "SWS": "SouthWest Service"}
UGO_SKIP = {"Move In Charter"}  # route_long_name of UGo routes to ignore

# 71st St up to Division St, from just west of Ashland Ave (1600 W) to the
# lake. A trip is kept only for its stops inside this box.
BBOX = dict(lat_min=41.765, lat_max=41.905, lon_min=-87.668, lon_max=-87.56)

# Keep calendar exceptions this many days back / ahead of the build date.
DATE_WINDOW = (-3, 120)

OUT = os.path.join(os.path.dirname(__file__), "..", "..", "assets", "transit", "schedule.json")


def in_bbox(lat, lon):
    return BBOX["lat_min"] <= lat <= BBOX["lat_max"] and BBOX["lon_min"] <= lon <= BBOX["lon_max"]


def fetch(name, url, cache):
    if cache:
        path = os.path.join(cache, name + ".zip")
        if os.path.exists(path):
            with open(path, "rb") as f:
                return f.read()
    req = urllib.request.Request(url, headers={"User-Agent": "transit-schedule-builder/1.0"})
    with urllib.request.urlopen(req, timeout=300) as r:
        data = r.read()
    if cache:
        os.makedirs(cache, exist_ok=True)
        with open(os.path.join(cache, name + ".zip"), "wb") as f:
            f.write(data)
    return data


def rows(zf, name):
    """Yield dict rows with keys and values stripped (Metra pads with spaces)."""
    if name not in zf.namelist():
        return
    with zf.open(name) as raw:
        text = io.TextIOWrapper(raw, encoding="utf-8-sig", newline="")
        reader = csv.reader(text)
        header = [h.strip() for h in next(reader)]
        for rec in reader:
            if not rec:
                continue
            yield {h: (rec[i].strip() if i < len(rec) else "") for i, h in enumerate(header)}


def secs(t):
    if not t:
        return None
    h, m, s = t.split(":")
    return int(h) * 3600 + int(m) * 60 + int(s)


def ymd(d):
    return d.strftime("%Y%m%d")


def simplify(points, tol):
    """Douglas-Peucker on [lat, lon] points (tol in degrees)."""
    if len(points) < 3:
        return points
    keep = [False] * len(points)
    keep[0] = keep[-1] = True
    stack = [(0, len(points) - 1)]
    while stack:
        a, b = stack.pop()
        (ax, ay), (bx, by) = points[a], points[b]
        dx, dy = bx - ax, by - ay
        norm = math.hypot(dx, dy) or 1e-12
        best, idx = 0.0, None
        for i in range(a + 1, b):
            px, py = points[i]
            d = abs(dy * (px - ax) - dx * (py - ay)) / norm
            if d > best:
                best, idx = d, i
        if idx is not None and best > tol:
            keep[idx] = True
            stack += [(a, idx), (idx, b)]
    return [p for p, k in zip(points, keep) if k]


def load_feed(name, data, today):
    zf = zipfile.ZipFile(io.BytesIO(data))

    routes = {}
    for r in rows(zf, "routes.txt"):
        short, rid, long_ = r.get("route_short_name", ""), r["route_id"], r.get("route_long_name", "")
        if name == "metra" and rid not in METRA_ROUTES:
            continue
        if name == "ugo" and long_ in UGO_SKIP:
            continue
        mode = "rail" if r.get("route_type") in ("1", "2") else "bus"
        if name == "ugo":
            mode = "shuttle"
        routes[rid] = {
            "id": f"{name}:{rid}",
            "agency": name,
            "short": short or (long_[:3].upper() if name == "ugo" else rid),
            "long": long_,
            "color": "#" + (r.get("route_color") or "666666"),
            "text": "#" + (r.get("route_text_color") or "FFFFFF"),
            "mode": mode,
        }
    if name == "cta":
        # 'L' lines have no short name in the feed; use "Red Line", "Brown Line".
        for r in routes.values():
            if r["mode"] == "rail" and r["long"]:
                r["short"] = r["long"]
    if name == "metra":
        for rid, r in routes.items():
            r["short"] = r["long"] = METRA_ROUTES[rid]

    trips = {}
    for t in rows(zf, "trips.txt"):
        if t["route_id"] in routes:
            trips[t["trip_id"]] = t
    print(f"[{name}] {len(routes)} routes, {len(trips)} trips", file=sys.stderr)

    stops = {}
    for s in rows(zf, "stops.txt"):
        try:
            stops[s["stop_id"]] = (s["stop_name"], float(s["stop_lat"]), float(s["stop_lon"]))
        except (KeyError, ValueError):
            pass

    stop_times = defaultdict(list)
    for st in rows(zf, "stop_times.txt"):
        tid = st["trip_id"]
        if tid not in trips:
            continue
        dist = st.get("shape_dist_traveled") or ""
        stop_times[tid].append((
            int(st["stop_sequence"]),
            st["stop_id"],
            secs(st.get("arrival_time")),
            secs(st.get("departure_time")),
            float(dist) if dist else None,
            st.get("pickup_type") or "0",
            st.get("drop_off_type") or "0",
        ))

    freqs = defaultdict(list)
    for f in rows(zf, "frequencies.txt"):
        if f["trip_id"] in trips:
            freqs[f["trip_id"]].append((secs(f["start_time"]), secs(f["end_time"]), int(f["headway_secs"])))

    # Calendars ------------------------------------------------------------
    lo, hi = today + dt.timedelta(days=DATE_WINDOW[0]), today + dt.timedelta(days=DATE_WINDOW[1])
    services = {}
    for c in rows(zf, "calendar.txt"):
        services[c["service_id"]] = {
            "days": "".join(c[d] for d in ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")),
            "start": c["start_date"], "end": c["end_date"], "add": [], "rem": [],
        }
    for c in rows(zf, "calendar_dates.txt"):
        d = c["date"]
        if not (ymd(lo) <= d <= ymd(hi)):
            continue
        svc = services.setdefault(c["service_id"], {"days": "0000000", "start": d, "end": d, "add": [], "rem": []})
        (svc["add"] if c["exception_type"] == "1" else svc["rem"]).append(d)
    # Drop services that have ended before the window.
    services = {k: v for k, v in services.items() if v["end"] >= ymd(lo) or v["add"]}

    # Trips ----------------------------------------------------------------
    out_trips = []
    used_shapes = set()
    for tid, sts in stop_times.items():
        t = trips[tid]
        if t["service_id"] not in services:
            continue
        sts.sort()
        terminal = stops.get(sts[-1][1], ("",))[0]
        times = [s[3] if s[3] is not None else s[2] for s in sts]
        arrs = [s[2] if s[2] is not None else s[3] for s in sts]
        if any(x is None for x in times):
            times, arrs = interpolate(sts, times), interpolate(sts, arrs)
            if times is None:
                continue
        keep = [i for i, s in enumerate(sts) if s[1] in stops and in_bbox(stops[s[1]][1], stops[s[1]][2])]
        if len(keep) < 2:
            continue
        stop_ids = [sts[i][1] for i in keep]
        # flags: 1 = no pickup here, 2 = no drop off here
        flags = [(1 if sts[i][5] == "1" else 0) | (2 if sts[i][6] == "1" else 0) for i in keep]
        dep = [times[i] for i in keep]
        arr = [arrs[i] for i in keep]
        starts = [dep[0]]
        if tid in freqs:
            starts = []
            for a, b, h in freqs[tid]:
                x = a
                while x < b:
                    starts.append(x)
                    x += h
            # frequencies.txt times are relative to the first stop of the trip
            base = times[0]
            shift = dep[0] - base
            starts = [s + shift for s in starts]
        headsign = t.get("trip_headsign") or terminal
        if name == "cta" and t.get("direction"):
            headsign = f"{terminal} ({t['direction'].lower()}bound)"
        shape = t.get("shape_id") or ""
        if shape:
            used_shapes.add(shape)
        for s0 in starts:
            off = s0 - dep[0]
            out_trips.append({
                "route": t["route_id"],
                "svc": t["service_id"],
                "headsign": headsign,
                "stops": stop_ids,
                "flags": flags,
                "dep": [d + off for d in dep],
                "arr": [a + off for a in arr],
                "shape": shape,
                # GTFS trip_id and stop_sequence of each kept stop, so live
                # GTFS-realtime updates can be matched to this exact trip.
                "trip_id": tid,
                "seqs": [sts[i][0] for i in keep],
            })

    # Shapes ---------------------------------------------------------------
    shape_pts = defaultdict(list)
    for s in rows(zf, "shapes.txt"):
        if s["shape_id"] in used_shapes:
            shape_pts[s["shape_id"]].append((int(s["shape_pt_sequence"]), float(s["shape_pt_lat"]), float(s["shape_pt_lon"])))
    shapes = {}
    for sid, pts in shape_pts.items():
        pts.sort()
        runs, cur = [], []
        for _, la, lo_ in pts:
            if in_bbox(la, lo_):
                cur.append([la, lo_])
            elif cur:
                runs.append(cur)
                cur = []
        if cur:
            runs.append(cur)
        shapes[sid] = [[[round(a, 5), round(b, 5)] for a, b in simplify(r, 0.00004)] for r in runs if len(r) > 1]

    return dict(routes=routes, stops=stops, services=services, trips=out_trips, shapes=shapes)


def interpolate(sts, times):
    """Fill missing stop times (Passio only times its timepoints)."""
    known = [i for i, x in enumerate(times) if x is not None]
    if len(known) < 2:
        return None
    out = list(times)
    dists = [s[4] for s in sts]
    use_dist = all(d is not None for d in dists)
    for a, b in zip(known, known[1:]):
        for i in range(a + 1, b):
            if use_dist and dists[b] != dists[a]:
                frac = (dists[i] - dists[a]) / (dists[b] - dists[a])
            else:
                frac = (i - a) / (b - a)
            out[i] = round(times[a] + frac * (times[b] - times[a]))
    # Extrapolate leading/trailing gaps by holding the nearest time.
    for i in range(known[0]):
        out[i] = times[known[0]]
    for i in range(known[-1] + 1, len(out)):
        out[i] = times[known[-1]]
    return out


def build(cache, today=None, out_path=None):
    today = today or dt.date.today()
    data = {
        "generated": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%MZ"),
        "routes": [], "stops": [], "services": [], "patterns": [], "shapes": [],
    }
    stop_index, svc_index, shape_index = {}, {}, {}

    def stop_ref(feed, sid, info):
        key = f"{feed}:{sid}"
        if key not in stop_index:
            stop_index[key] = len(data["stops"])
            name, la, lo_ = info
            # The GTFS stop_id lets the page ask the live-arrival APIs
            # (CTA Bus/Train Tracker, Metra GTFS-realtime) about this stop.
            data["stops"].append([name, round(la, 6), round(lo_, 6), feed, sid])
        return stop_index[key]

    for feed, url in FEEDS.items():
        g = load_feed(feed, fetch(feed, url, cache), today)
        # Only routes with a trip left in the area.
        used = {t["route"] for t in g["trips"]}
        route_index = {}
        for rid, r in g["routes"].items():
            if rid not in used:
                continue
            route_index[rid] = len(data["routes"])
            data["routes"].append(r)
        print(f"[{feed}] {len(route_index)} routes in the area", file=sys.stderr)

        patterns = {}
        for t in g["trips"]:
            svc_key = f"{feed}:{t['svc']}"
            if svc_key not in svc_index:
                svc_index[svc_key] = len(data["services"])
                s = g["services"][t["svc"]]
                data["services"].append([s["days"], s["start"], s["end"], s["add"], s["rem"]])
            stops_ = tuple(stop_ref(feed, sid, g["stops"][sid]) for sid in t["stops"])
            key = (t["route"], t["headsign"], stops_, tuple(t["flags"]))
            p = patterns.get(key)
            if p is None:
                shape = None
                if t["shape"] in g["shapes"]:
                    sk = f"{feed}:{t['shape']}"
                    if sk not in shape_index:
                        shape_index[sk] = len(data["shapes"])
                        data["shapes"].append(g["shapes"][t["shape"]])
                    shape = shape_index[sk]
                p = patterns[key] = {
                    "r": route_index[t["route"]], "h": t["headsign"], "s": list(stops_),
                    "f": t["flags"] if any(t["flags"]) else 0, "shape": shape, "t": [],
                }
            # Trip encoding: [service, first departure (s), then per stop
            # (arrival - previous departure), (departure - arrival)] all ints;
            # Metra trips then add [trip_id, [stop_sequence, ...]].
            enc = [svc_index[svc_key], t["dep"][0]]
            prev = t["dep"][0]
            for i in range(1, len(t["dep"])):
                enc.append(t["arr"][i] - prev)
                enc.append(t["dep"][i] - t["arr"][i])
                prev = t["dep"][i]
            # Metra's live feed (GTFS-realtime) is matched by trip: append the
            # trip_id and the kept stops' stop_sequence numbers.
            if feed == "metra":
                enc += [t["trip_id"], t["seqs"]]
            p["t"].append(enc)
        for p in patterns.values():
            p["t"].sort(key=lambda e: e[1])
            data["patterns"].append(p)
        print(f"[{feed}] {len(patterns)} patterns", file=sys.stderr)

    out = os.path.normpath(out_path or OUT)
    os.makedirs(os.path.dirname(out), exist_ok=True)
    # Keep the old file (and its timestamp) when nothing else changed, so
    # the scheduled workflow only commits real schedule changes.
    if os.path.exists(out):
        with open(out, encoding="utf-8") as f:
            old = json.load(f)
        if {k: v for k, v in old.items() if k != "generated"} == \
                json.loads(json.dumps({k: v for k, v in data.items() if k != "generated"})):
            print("schedule unchanged; leaving file as is", file=sys.stderr)
            return
    with open(out, "w", encoding="utf-8") as f:
        json.dump(data, f, separators=(",", ":"), ensure_ascii=False)
    print(f"wrote {out}: {os.path.getsize(out) / 1e6:.2f} MB, "
          f"{len(data['stops'])} stops, {len(data['patterns'])} patterns", file=sys.stderr)


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--cache", help="directory to read/write downloaded GTFS zips")
    ap.add_argument("--today", help="build as of this date (YYYY-MM-DD), for testing with older feeds")
    ap.add_argument("--out", help="write here instead of assets/transit/schedule.json")
    a = ap.parse_args()
    build(a.cache, dt.date.fromisoformat(a.today) if a.today else None, a.out)
