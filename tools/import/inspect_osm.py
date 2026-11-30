#!/usr/bin/env python3
"""
Reports what is actually in the pulled OSM data, field by field, against what
the scenario format needs (PRD section 7.2) and what the import has to derive
(PRD section 11). Read-only: it touches nothing outside `cache/`.

The point is to write the converter against known data instead of assumptions.
Every number here answers a question the converter will otherwise have to
guess at -- how often `lanes` is missing, whether any node has more than four
approaches, whether the diamond interchange signals are close enough together
that consolidation would fuse them.

Usage:
    tools/import/.venv/bin/python tools/import/inspect_osm.py
"""

from __future__ import annotations

import ast
import json
import math
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path

import area

HERE = Path(__file__).resolve().parent
CACHE = HERE / "cache"

# PRD section 11 step 4: consolidate only tiny junction clusters, about 10 m.
CONSOLIDATE_M = 10.0

# PRD section 7.2 roadClass values, and the OSM highway tags that map to each.
# `frontage` and `uturn` are not derivable from `highway` alone -- they come
# from the `frontage_road` tag, `junction`, or a name pattern -- so they are
# reported separately below rather than in this table.
CLASS_MAP = {
    "primary": "primary",
    "primary_link": "primary",
    "trunk": "primary",
    "trunk_link": "primary",
    "secondary": "secondary",
    "secondary_link": "secondary",
    "tertiary": "tertiary",
    "tertiary_link": "tertiary",
    "residential": "residential",
    "living_street": "residential",
    "unclassified": "residential",
    "motorway_link": "ramp",
}

FRONTAGE_NAME = re.compile(r"\b(service road|frontage|access road)\b", re.I)

# Geometric frontage rule. Downtown Dallas tags nothing `frontage_road=yes`,
# so a frontage road can only be recognised by running one-way, close to, and
# parallel to a motorway mainline. Dev chose this over a hand list on
# 2026-11-30 because it also yields `branch.side` for the merge/diverge nodes
# and survives the study area being trimmed.
# 80 m, chosen from the measured distribution rather than from intuition.
# Parallel one-way sections against the nearest motorway mainline fall into
# two clumps with an **empty 40-60 m band** between them and the noise:
#
#   0- 40 m  22 sections  Woodall Rodgers service roads (McKinney, Broom,
#                         Griffin West) -- tight frontage
#   40- 60 m  0 sections  <- the gap
#   60- 80 m  2 sections  Canton St and Cadiz St, further out because the
#                         I-30 corridor is wider than Woodall Rodgers
#   80-100 m  3 sections  Bryan, Ross, Pearl, Olive -- ordinary downtown
#  100-250 m 16 sections  streets that merely happen to run parallel
#
# So 80 m takes both genuine frontage families and stops before the ordinary
# grid. 60 m (the first guess) silently dropped Canton and Cadiz -- the very
# roads PRD §11 step 1 names.
#
# Calibrated on one map, so treat it as a default an override can beat, not a
# constant of nature.
FRONTAGE_MAX_DIST_M = 80.0
# |cos(angle)| between the section and the mainline beside it. 0.85 is about
# 32 degrees -- loose enough for a frontage road easing around a curve, tight
# enough to reject the cross streets, which meet the freeway near 90 degrees
# and so sit near 0.
FRONTAGE_MIN_PARALLEL = 0.85


def h(title: str) -> None:
    print()
    print(title)
    print("-" * len(title))


def listify(v):
    """
    GraphML round-trips multi-valued OSM tags as the *string* "['a', 'b']".
    Returns a flat list of values for either form.
    """
    if v is None:
        return []
    if isinstance(v, list):
        return v
    s = str(v)
    if s.startswith("[") and s.endswith("]"):
        try:
            parsed = ast.literal_eval(s)
            return list(parsed) if isinstance(parsed, (list, tuple)) else [parsed]
        except (ValueError, SyntaxError):
            return [s]
    return [s]


def first(v, default=None):
    vals = listify(v)
    return vals[0] if vals else default


def present(v) -> bool:
    """
    True if an OSM tag value is actually there. Guards against the string
    "nan", which an older cache (or any GeoDataFrame stringified carelessly)
    will contain for every absent tag -- it is truthy, and counting it put
    `capacity` on 129/129 parking features when the real figure was 2.
    """
    return v is not None and str(v).strip().lower() not in ("", "nan", "none")


def pct(n: int, total: int) -> str:
    return f"{n:5d}  ({100 * n / total:4.1f}%)" if total else f"{n:5d}     (n/a)"


def report_graph(ox, path: Path, label: str):
    g = ox.load_graphml(path)
    print(f"{label:14} {g.number_of_nodes():5d} nodes  {g.number_of_edges():5d} directed edges")
    return g


def report_frontage(g, pts, to_local) -> None:
    """
    Tries the geometric frontage rule against the pulled mainlines and prints
    which streets it picks, so the rule can be eyeballed before the converter
    depends on it. Downtown's frontage pair is Canton St (north of I-30) and
    Cadiz St (south) -- if those two are not in the output, the rule is wrong.
    """
    fw_path = CACHE / "freeways.geojson"
    if not fw_path.exists():
        print("  freeways.geojson MISSING -- run pull_osm.py again")
        return

    from shapely.geometry import LineString, shape

    gj = json.loads(fw_path.read_text())
    mains = []
    for f in gj.get("features", []):
        if f["properties"].get("highway") != "motorway":
            continue
        geom = shape(f["geometry"])
        parts = [geom] if geom.geom_type == "LineString" else list(geom.geoms)
        for part in parts:
            mains.append(LineString([to_local(x, y) for x, y in part.coords]))
    print(f"  motorway mainline pieces: {len(mains)}")
    if not mains:
        print("  !! no mainline -- the rule cannot run")
        return

    def mainline_dir(pt):
        """Unit direction of the nearest mainline, at the point nearest `pt`."""
        best, best_d = None, float("inf")
        for m in mains:
            d = m.distance(pt)
            if d < best_d:
                best, best_d = m, d
        s_along = best.project(pt)
        a = best.interpolate(max(0.0, s_along - 15.0))
        b = best.interpolate(min(best.length, s_along + 15.0))
        vx, vy = b.x - a.x, b.y - a.y
        n = math.hypot(vx, vy)
        return (vx / n, vy / n) if n > 0 else (1.0, 0.0), best_d

    hits = defaultdict(lambda: [0, set()])
    checked = 0
    seen = set()
    for u, v, data in g.edges(data=True):
        key = tuple(sorted((u, v)))
        if key in seen:
            continue
        seen.add(key)
        hw = first(data.get("highway"), "")
        if hw in ("motorway_link",):
            continue  # ramps are already their own class
        oneway = str(data.get("oneway", "")).lower() in ("true", "yes")
        if not oneway:
            continue  # a frontage road is one-way by construction
        checked += 1

        geom = data.get("geometry")
        if geom is not None:
            coords = [to_local(x, y) for x, y in geom.coords]
        else:
            coords = [pts[u], pts[v]]
        if len(coords) < 2:
            continue
        line = LineString(coords)
        mid = line.interpolate(0.5, normalized=True)
        direction, dist = mainline_dir(mid)

        ex, ey = coords[-1][0] - coords[0][0], coords[-1][1] - coords[0][1]
        n = math.hypot(ex, ey)
        if n == 0:
            continue
        parallel = abs((ex / n) * direction[0] + (ey / n) * direction[1])

        if dist <= FRONTAGE_MAX_DIST_M and parallel >= FRONTAGE_MIN_PARALLEL:
            name = first(data.get("name"), "") or "(unnamed)"
            hits[name][0] += 1
            hits[name][1].add(round(dist))

    print(f"  one-way sections tested: {checked}")
    print(f"  classified frontage:     {sum(n for n, _ in hits.values())} sections, {len(hits)} streets")
    for name, (n, dists) in sorted(hits.items(), key=lambda x: -x[1][0]):
        ds = ", ".join(str(d) for d in sorted(dists))
        print(f"    {n:3d}  {name[:40]:42} {ds} m from mainline")
    if not hits:
        print("    !! nothing matched -- the thresholds or the mainline pull are wrong")


def main() -> int:
    if not (CACHE / "drive-simple.graphml").exists():
        print("no cache -- run pull_osm.py first", file=sys.stderr)
        return 1

    import osmnx as ox

    meta = json.loads((CACHE / "meta.json").read_text()) if (CACHE / "meta.json").exists() else {}

    h("Pull")
    print(f"pulled at   {meta.get('pulledAt', '?')}")
    print(f"endpoint    {meta.get('endpoint', '?')}")
    print(f"area        {area.SOUTH},{area.WEST} .. {area.NORTH},{area.EAST}")
    to_local = area.local_transformer()
    sw = to_local(area.WEST, area.SOUTH)
    ne = to_local(area.EAST, area.NORTH)
    print(f"local metres  x {sw[0]:8.1f} .. {ne[0]:8.1f}   ({ne[0] - sw[0]:.0f} m wide)")
    print(f"              y {sw[1]:8.1f} .. {ne[1]:8.1f}   ({ne[1] - sw[1]:.0f} m tall)")

    h("Graph size")
    if (CACHE / "drive.graphml").exists():
        report_graph(ox, CACHE / "drive.graphml", "unsimplified")
    g = report_graph(ox, CACHE / "drive-simple.graphml", "simplified")

    # Undirected view: a FlowState edge is one road section carrying BOTH
    # directions (section 7.1), so two OSM one-ways of a dual carriageway stay two
    # edges, but a single two-way OSM way must not be counted twice.
    pairs = {tuple(sorted((u, v))) for u, v, _ in g.edges(keys=True)}
    print(f"{'undirected':14} {len(pairs):5d} road sections (candidate FlowState edges)")

    h("Node degree (approaches) -- the test grid has nothing above 4")
    und = Counter()
    for u, v in pairs:
        und[u] += 1
        und[v] += 1
    deg = Counter(und.values())
    for d in sorted(deg):
        kind = {1: "dead end / clip", 2: "mid-block or bend", 3: "T", 4: "cross"}.get(d, "COMPLEX")
        print(f"  {d} approaches  {deg[d]:5d}   {kind}")
    big = [n for n, d in und.items() if d >= 5]
    if big:
        print(f"  !! {len(big)} nodes with 5+ approaches -- untested territory for the compiler")

    h("Road class (PRD 7.2 roadClass)")
    cls = Counter()
    unmapped = Counter()
    ramps = frontage = uturn = bridges = curved = 0
    straight2 = 0
    lanes_have = lanes_fwd = lanes_missing = maxspeed_have = cycleway = 0
    names = set()
    total_sections = 0
    oneway_count = 0
    seen_pair: set[tuple] = set()

    for u, v, data in g.edges(data=True):
        key = tuple(sorted((u, v)))
        if key in seen_pair:
            continue
        seen_pair.add(key)
        total_sections += 1

        hw = first(data.get("highway"), "")
        mapped = CLASS_MAP.get(hw)
        if mapped:
            cls[mapped] += 1
        else:
            unmapped[hw] += 1
        if hw == "motorway_link":
            ramps += 1

        name = first(data.get("name"), "") or ""
        if name:
            names.add(name)
        if str(data.get("frontage_road", "")).lower() == "yes" or FRONTAGE_NAME.search(name):
            frontage += 1
        if first(data.get("junction"), "") in ("u_turn", "circular", "roundabout"):
            uturn += 1
        if data.get("bridge") or data.get("layer"):
            bridges += 1

        geom = data.get("geometry")
        npts = len(geom.coords) if geom is not None else 2
        if npts > 2:
            curved += 1
        else:
            straight2 += 1

        if data.get("lanes") is not None:
            lanes_have += 1
        else:
            lanes_missing += 1
        if data.get("lanes:forward") is not None or data.get("lanes:backward") is not None:
            lanes_fwd += 1
        if data.get("maxspeed") is not None:
            maxspeed_have += 1
        if any(str(k).startswith("cycleway") for k in data):
            cycleway += 1
        if str(data.get("oneway", "")).lower() in ("true", "yes"):
            oneway_count += 1

    for k, n in cls.most_common():
        print(f"  {k:12} {n:5d}")
    if unmapped:
        print("  unmapped highway= values (converter must decide):")
        for k, n in unmapped.most_common():
            print(f"    {k or '(none)':20} {n}")
    print(f"\n  ramps (motorway_link)      {ramps}")
    print(f"  frontage candidates        {frontage}   (frontage_road=yes or name pattern)")
    print(f"  u-turn / circular junction {uturn}")
    print(f"  bridge or layer tagged     {bridges}")
    print(f"  distinct street names      {len(names)}")

    h("Geometry (centerline)")
    print(f"  sections total             {total_sections}")
    print(f"  with real curve (>2 pts)   {pct(curved, total_sections)}")
    print(f"  straight 2-point           {pct(straight2, total_sections)}")
    print("  (the test grid is almost all 2-point -- curves are its documented blind spot)")

    h("Lanes (PRD 11 step 7)")
    print(f"  lanes= present             {pct(lanes_have, total_sections)}")
    print(f"  lanes= MISSING -> estimate {pct(lanes_missing, total_sections)}")
    print(f"  lanes:forward/backward     {pct(lanes_fwd, total_sections)}")
    print(f"  oneway                     {pct(oneway_count, total_sections)}")
    print(f"  cycleway* tagged           {pct(cycleway, total_sections)}")

    h("Speed limits")
    print(f"  maxspeed= present          {pct(maxspeed_have, total_sections)}")
    print(f"  MISSING -> estimate        {pct(total_sections - maxspeed_have, total_sections)}")

    h("Controls (PRD 11 step 8)")
    node_hw = Counter()
    signals = []
    for n, data in g.nodes(data=True):
        for val in listify(data.get("highway")):
            node_hw[val] += 1
            if val == "traffic_signals":
                signals.append(n)
        if data.get("stop") is not None:
            node_hw[f"stop={first(data.get('stop'))}"] += 1
    if node_hw:
        for k, n in node_hw.most_common():
            print(f"  {k:22} {n}")
    else:
        print("  (no control tags survived the pull)")
    junctions = [n for n, d in und.items() if d >= 3]
    print(f"\n  real junctions (3+ approaches) {len(junctions)}")
    print(f"  of those, signal-tagged        {len([n for n in junctions if n in set(signals)])}")
    print("  the rest fall through to yield/none, which the converter must decide")

    h("Consolidation risk (PRD 11 step 4: ~10 m, never merge diamond signal pairs)")
    pts = {}
    for n, data in g.nodes(data=True):
        pts[n] = to_local(float(data["x"]), float(data["y"]))
    # Brute force is fine at this scale and keeps the check obvious.
    close = []
    ns = list(pts)
    for i in range(len(ns)):
        xi, yi = pts[ns[i]]
        for j in range(i + 1, len(ns)):
            xj, yj = pts[ns[j]]
            d = math.hypot(xi - xj, yi - yj)
            if d <= CONSOLIDATE_M:
                close.append((ns[i], ns[j], d))
    print(f"  node pairs within {CONSOLIDATE_M:.0f} m   {len(close)}")
    sig = set(signals)
    sig_pairs = [(a, b, d) for a, b, d in close if a in sig and b in sig]
    print(f"  of those, BOTH signalled  {len(sig_pairs)}  <-- would fuse a diamond; must be excluded")
    for a, b, d in sig_pairs[:10]:
        print(f"    {a} <-> {b}  {d:.1f} m")

    h("Frontage-road rule (geometric) -- PRD 11 step 6")
    report_frontage(g, pts, to_local)

    h("Points and scenery")
    for name, needed in (
        ("parking", "capacity, or footprint x levels / 30"),
        ("buildings", "footprint + height/levels"),
        ("parks", "polygon"),
    ):
        p = CACHE / f"{name}.geojson"
        if not p.exists():
            print(f"  {name:10} MISSING from cache")
            continue
        gj = json.loads(p.read_text())
        feats = gj.get("features", [])
        print(f"  {name:10} {len(feats):5d} features   (needs: {needed})")
        if name == "parking":
            cap = sum(1 for f in feats if present(f["properties"].get("capacity")))
            print(f"             capacity= on {cap}/{len(feats)}; the rest need the area estimate")
        if name == "buildings":
            lv = sum(1 for f in feats if present(f["properties"].get("building:levels")))
            ht = sum(1 for f in feats if present(f["properties"].get("height")))
            print(f"             building:levels on {lv}, height on {ht}  -> rest estimated")

    h("Turn restrictions (PRD 11 step 9)")
    p = CACHE / "restrictions.json"
    if not p.exists():
        print("  MISSING from cache")
    else:
        els = json.loads(p.read_text()).get("elements", [])
        rels = [e for e in els if e.get("type") == "relation"]
        print(f"  relations {len(rels)}")
        kinds = Counter(r.get("tags", {}).get("restriction", "(none)") for r in rels)
        for k, n in kinds.most_common():
            print(f"    {k:28} {n}")
        # Only restrictions whose from/to ways both survived the drive filter
        # can become a node `restrictions` entry; the rest are dropped (step 9
        # says best effort).
        way_ids = set()
        for _, _, data in g.edges(data=True):
            for oid in listify(data.get("osmid")):
                try:
                    way_ids.add(int(oid))
                except (TypeError, ValueError):
                    pass
        usable = 0
        for r in rels:
            mem = {m["role"]: m for m in r.get("members", []) if "role" in m}
            f_, t_ = mem.get("from"), mem.get("to")
            if f_ and t_ and f_.get("ref") in way_ids and t_.get("ref") in way_ids:
                usable += 1
        print(f"  usable (from+to ways both in the graph) {usable}/{len(rels)}")

    print()
    return 0


if __name__ == "__main__":
    sys.exit(main())
