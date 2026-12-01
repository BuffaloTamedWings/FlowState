#!/usr/bin/env python3
"""
Step 2 of the downtown import: turn the cache that `pull_osm.py` wrote into a
FlowState scenario file. Covers PRD section 11 steps 3-10 and 12-13.

    tools/import/.venv/bin/python tools/import/import_osm.py \
        [-o data/scenarios/downtown-dallas.scenario.json]

Reads only `tools/import/cache/`; never hits the network. Writes exactly one
file. Re-runnable and deterministic: same cache in, byte-identical JSON out
(every loop below iterates a sorted list, and every generated id comes from
sorted OSM ids rather than from dict order).

What this pass does and does not do
-----------------------------------
Dev scoped this as "geometry + classification first" on 2026-11-30, so each
node and edge gets **only its `current` option**. The scenario is therefore
schema-valid, renderable and compilable, but nothing is editable yet; the
option catalog (PRD section 7.3) is the next pass. `overrides.json` and the
reachability validation (section 11 steps 12-13) are the pass after that.

Two places where this deliberately departs from PRD section 11
--------------------------------------------------------------
1. **merge/diverge is "a ramp meets a non-ramp", not "a ramp meets the
   frontage road".** Section 11 step 6 assumes ramps land on a frontage pair.
   Measured against the real pull, downtown's 19 ramps land on **11 ordinary
   downtown streets** -- Live Oak, Magnolia, N Akard, McKinney, Griffin,
   Broom, Field, Olive, Canton, St Paul and Woodall Rodgers -- and almost
   never on anything the frontage rule picks. Requiring frontage would leave
   the map with essentially no merge/diverge nodes, so `roadClass: "frontage"`
   is treated as a lane-defaults-and-appearance classification and the
   structural test is purely "ramp meets non-ramp". `branch.side` still comes
   from geometry, exactly as the step intends.

2. **An uncontrolled real junction becomes `allStop`, not `none`.** Step 8
   ends "otherwise yield (minor approaches) or none". `none` on a 4-way of
   equal streets is a crash site with no right-of-way rule at all, and OSM
   does not tag most of downtown's minor junctions. So: differing approach
   classes -> `yield` with the top class as `majorEdges`; all approaches the
   same class -> `allStop`. `none` is kept for degree-2 nodes, where there
   is no junction to control in the first place.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import sys
from collections import Counter, defaultdict
from pathlib import Path

import area
from overrides import OverrideError, apply_overrides, load_overrides
from tagutil import as_float, as_int, first, listify, present
from validate import validate

HERE = Path(__file__).resolve().parent
CACHE = HERE / "cache"
REPO = HERE.parent.parent
DEFAULT_OUT = REPO / "data" / "scenarios" / "downtown-dallas.scenario.json"
OVERRIDES = HERE / "overrides.json"
BLOCKLIST = HERE / "option-blocklist.json"

SCENARIO_FORMAT = "flowstate-scenario"
SCENARIO_VERSION = 1
ATTRIBUTION = "Map data (c) OpenStreetMap contributors, ODbL 1.0"

MPH = 0.44704

# --- Classification -------------------------------------------------------

# PRD section 11 step 6: roadClass from highway=*. `frontage` and `uturn` are
# not in here because neither is derivable from `highway` alone.
CLASS_MAP = {
    "motorway_link": "ramp",
    "trunk": "primary",
    "trunk_link": "primary",
    "primary": "primary",
    "primary_link": "primary",
    "secondary": "secondary",
    "secondary_link": "secondary",
    "tertiary": "tertiary",
    "tertiary_link": "tertiary",
    "residential": "residential",
    "unclassified": "residential",
    "living_street": "residential",
}
CLASS_FALLBACK = "residential"

# Higher wins when two approaches disagree about who yields.
CLASS_RANK = {
    "primary": 6,
    "frontage": 5,
    "ramp": 5,
    "secondary": 4,
    "tertiary": 3,
    "residential": 2,
    "uturn": 1,
}

# Per *direction*, when `lanes` is missing entirely. Flagged estimated.lanes.
DEFAULT_LANES = {
    "primary": 2,
    "secondary": 2,
    "tertiary": 1,
    "residential": 1,
    "frontage": 2,
    "ramp": 1,
    "uturn": 1,
}
# A sane ceiling. OSM occasionally carries `lanes` counts that include
# turn pockets and parking aisles; 5 per direction is already more than
# anything downtown really has.
MAX_LANES_PER_DIR = 5
# Section 7.3's roundabout option, matching the reference script's radius.
ROUNDABOUT_RADIUS = 16

# m/s, when `maxspeed` is missing. Flagged estimated.speedLimit.
DEFAULT_SPEED = {
    "primary": 35 * MPH,
    "secondary": 30 * MPH,
    "tertiary": 30 * MPH,
    "residential": 25 * MPH,
    "frontage": 35 * MPH,
    "ramp": 30 * MPH,
    "uturn": 15 * MPH,
}

# --- Thresholds -----------------------------------------------------------

# PRD section 11 step 4. Kept identical to `inspect_osm.py`'s constant, which
# is what the "would this fuse a diamond?" report was measured with.
CONSOLIDATE_M = 10.0

# PRD section 11 step 4, shared-crossing rule. Where two divided one-way
# pairs cross, OSM gives us a box of 2-4 intersection nodes joined by short
# stub edges instead of one intersection; measured stub lengths downtown run
# 13-22 m, past what CONSOLIDATE_M's plain distance rule catches. 25 m takes
# the whole measured range with headroom, without reaching into the length
# of an ordinary short block.
CROSSING_MAX_M = 25.0

# PRD section 11 step 4, signalled-pair rule. A narrower sibling of the
# shared-crossing rule above, for boxes the crossing rule can't see because
# one end's cross street is literally "Unnamed Street" -- a driveway or
# alley stub with no name, so the two ends' cross-street name sets can never
# intersect no matter how real the crossing is. The safety condition that
# does the work here instead is "both ends are signalled": two traffic
# signals sitting this close together are never two real intersections, they
# are one junction OSM split into a box. 22 m covers the measured
# signalled-pair stubs downtown (North Ervay 4.0 m, South Lamar 11.2 m,
# South Houston 21.7 m) without reaching the I-30 diamond interchange, whose
# two signals sit on opposite sides of the freeway, far beyond this
# threshold -- that pair is safe by construction, not by a special case.
SIGNAL_PAIR_MAX_M = 22.0

# The frontage rule and its calibration are documented at length in
# `inspect_osm.py`; the short version is that the measured distribution of
# parallel one-way sections has an empty 40-60 m band, and 80 m is the first
# threshold that takes both genuine frontage families (the Woodall Rodgers
# service roads at 0-40 m and Canton/Cadiz at 60-80 m) while still rejecting
# the ordinary downtown grid beyond 80 m.
FRONTAGE_MAX_DIST_M = 80.0
FRONTAGE_MIN_PARALLEL = 0.85

# A node this close to a `highway=traffic_signals` node counts as signalled.
# Section 11 step 8 says "at or within a few meters": downtown tags the signal
# on the junction node itself most of the time, but a handful sit on the
# stop line a few metres up the approach.
SIGNAL_SNAP_M = 12.0

# Parking capacity when `capacity` is absent: footprint area x levels / 30 m
# per car (PRD section 11 step 10).
SQM_PER_CAR = 30.0

# Scenery: a motorway mainline is drawn as a flat ribbon this wide per
# carriageway. Only used when the way has no `lanes`.
FREEWAY_DEFAULT_WIDTH = 22.0

# Ramps in this area connect downtown streets to freeways that run below grade
# (both I-30 and Woodall Rodgers are depressed through downtown). A rampEnd is
# therefore modelled as sloping down to this z; the far end stays at street
# level. An override can replace any individual edge's elevation later.
RAMP_END_Z = -6.0


def log(msg: str) -> None:
    print(msg, file=sys.stderr)


# ==========================================================================
# Geometry helpers (no shapely needed for these)
# ==========================================================================


def polyline_length(coords) -> float:
    return sum(
        math.dist(coords[i], coords[i + 1]) for i in range(len(coords) - 1)
    )


def unit(ax, ay, bx, by):
    dx, dy = bx - ax, by - ay
    n = math.hypot(dx, dy)
    return (dx / n, dy / n) if n > 1e-9 else (1.0, 0.0)


def dedupe_coords(coords, eps: float = 0.01):
    """Drops consecutive duplicates, which break tangents and Bezier control points."""
    out = [coords[0]]
    for pt in coords[1:]:
        if math.dist(pt, out[-1]) > eps:
            out.append(pt)
    return out


# ==========================================================================
# Load
# ==========================================================================


def load_cache(ox):
    path = CACHE / "drive-simple.graphml"
    if not path.exists():
        log("no cache -- run pull_osm.py first")
        sys.exit(1)
    g = ox.load_graphml(path)
    meta = {}
    if (CACHE / "meta.json").exists():
        meta = json.loads((CACHE / "meta.json").read_text())
    return g, meta


def load_geojson(name: str):
    p = CACHE / f"{name}.geojson"
    if not p.exists():
        log(f"  warning: {name}.geojson missing from cache")
        return []
    return json.loads(p.read_text()).get("features", [])


# ==========================================================================
# Intermediate model
#
# Everything between the raw graph and the scenario file lives in these two
# dicts. Both are keyed by our own ids, not OSM's, so consolidation and
# clipping can rewrite endpoints without touching anything else.
# ==========================================================================


class Work:
    def __init__(self):
        self.nodes = {}  # nid -> dict(x, y, osm=[], tags={}, signal=bool, stop=str|None)
        # sid -> dict(a, b, coords, tags, fwd, bwd, osm=[]).
        # `fwd`/`bwd` are which directions of travel exist relative to
        # a -> b. Carrying them as a pair rather than a single `oneway`
        # flag is what makes reversing a section safe: a one-way street
        # gets its endpoints swapped several times below (clipping, chain
        # dissolving) and traffic has to keep flowing the same way on the
        # ground each time.
        self.sections = {}

    def section_ids_at(self, nid):
        return [s for s, sec in self.sections.items() if sec["a"] == nid or sec["b"] == nid]

    def degree(self, nid):
        return len(self.section_ids_at(nid))

    def drop_section(self, sid):
        self.sections.pop(sid, None)

    def prune_orphans(self):
        used = set()
        for sec in self.sections.values():
            used.add(sec["a"])
            used.add(sec["b"])
        for nid in [n for n in self.nodes if n not in used]:
            del self.nodes[nid]


# ==========================================================================
# PRD section 11 step 3: project
# ==========================================================================


def build_work(g, to_local, signal_nodes) -> Work:
    """
    The raw graph in local metres, with the two directions of a two-way OSM
    way folded into a single section.

    A FlowState edge is one road section carrying *both* directions (PRD
    section 7.1), so a two-way street must not become two edges. The fold is
    keyed on (endpoint pair, osm way ids) rather than on the `oneway` tag:
    the presence of the reverse directed edge is the ground truth about
    whether traffic actually runs both ways, and it stays correct when the
    tag is missing or contradicts the graph.

    A dual carriageway, whose two halves are distinct ways over distinct
    nodes, stays two sections -- which is what PRD section 11's edge-case
    list asks for.
    """
    w = Work()
    for n, data in g.nodes(data=True):
        x, y = to_local(float(data["x"]), float(data["y"]))
        w.nodes[str(n)] = {
            "x": x,
            "y": y,
            "osm": [str(n)],
            "tags": node_tags(data),
            "signal": str(n) in signal_nodes,
            "stop": first(data.get("stop")) if present(data.get("stop")) else None,
        }

    folded = {}
    for u, v, data in sorted(g.edges(data=True), key=lambda e: (str(e[0]), str(e[1]))):
        su, sv = str(u), str(v)
        osm = tuple(sorted(str(o) for o in listify(data.get("osmid"))))
        key = (tuple(sorted((su, sv))), osm)
        if key in folded:
            # The reverse of a section we already took: two-way confirmed.
            prev = w.sections[folded[key]]
            if (prev["a"], prev["b"]) == (su, sv):
                prev["fwd"] = True
            else:
                prev["bwd"] = True
            continue

        geom = data.get("geometry")
        if geom is not None:
            coords = [to_local(x, y) for x, y in geom.coords]
        else:
            coords = [(w.nodes[su]["x"], w.nodes[su]["y"]), (w.nodes[sv]["x"], w.nodes[sv]["y"])]
        coords = dedupe_coords(coords)
        if len(coords) < 2:
            continue
        # OSMnx stores an edge's geometry in the edge's own direction, but be
        # defensive: orient it u -> v by whichever end is nearer u.
        head = (w.nodes[su]["x"], w.nodes[su]["y"])
        if math.dist(coords[0], head) > math.dist(coords[-1], head):
            coords = list(reversed(coords))

        sid = f"s{len(w.sections):04d}"
        folded[key] = sid
        w.sections[sid] = {
            "a": su,
            "b": sv,
            "coords": coords,
            "tags": way_tags(data),
            "fwd": True,
            "bwd": False,
            # True once the section has been turned end for end relative to
            # the OSM way, which is what tells `build_lanes` that OSM's
            # `lanes:forward` is now our `backward`. It cannot be inferred
            # from `fwd`/`bwd`, because reversing a two-way street leaves
            # both of those True.
            "rev": False,
            "osm": list(osm),
        }
    return w


def node_tags(data) -> dict:
    out = {}
    for k in ("highway", "stop", "traffic_signals", "crossing", "direction", "railway"):
        v = first(data.get(k))
        if present(v):
            out[k] = str(v)
    return out


WAY_TAG_KEYS = (
    "highway",
    "name",
    "oneway",
    "lanes",
    "lanes:forward",
    "lanes:backward",
    "maxspeed",
    "turn:lanes",
    "turn:lanes:forward",
    "turn:lanes:backward",
    "cycleway",
    "cycleway:left",
    "cycleway:right",
    "cycleway:both",
    "busway",
    "bridge",
    "tunnel",
    "layer",
    "junction",
    "frontage_road",
    "surface",
    "access",
    "width",
    "service",
)


def way_tags(data) -> dict:
    out = {}
    for k in WAY_TAG_KEYS:
        v = data.get(k)
        if isinstance(v, bool):
            out[k] = "yes" if v else "no"
            continue
        vals = [str(x) for x in listify(v) if present(x)]
        if not vals:
            continue
        # A simplified OSMnx edge can carry several ways' values for one tag.
        # Keep the whole list rather than silently picking one -- `tags` is
        # pass-through data (PRD section 7) and the lane parser decides for
        # itself which value it wants.
        out[k] = vals[0] if len(vals) == 1 else vals
    return out


def find_signal_nodes(g, to_local) -> set:
    """
    OSM node ids that carry a signal, plus any junction node within
    SIGNAL_SNAP_M of one (section 11 step 8's "at or within a few meters").
    """
    tagged = set()
    pts = {}
    for n, data in g.nodes(data=True):
        pts[str(n)] = to_local(float(data["x"]), float(data["y"]))
        if "traffic_signals" in [str(v) for v in listify(data.get("highway"))]:
            tagged.add(str(n))

    snapped = set(tagged)
    for n, (x, y) in pts.items():
        if n in snapped:
            continue
        for t in tagged:
            tx, ty = pts[t]
            if math.hypot(x - tx, y - ty) <= SIGNAL_SNAP_M:
                snapped.add(n)
                break
    return snapped


# ==========================================================================
# PRD section 11 step 4: consolidate tiny junction clusters
# ==========================================================================


def _other_section_same_name(w: Work, nid, exclude_sid: str, name: str) -> bool:
    for sid in w.section_ids_at(nid):
        if sid != exclude_sid and street_name(w.sections[sid]) == name:
            return True
    return False


def _cross_street_names(w: Work, nid, exclude_sid: str, own_name: str) -> set:
    """
    Street names at `nid` other than `exclude_sid` itself and `own_name` (the
    stub's own street continuing through). What is left is whatever street
    actually crosses at this end.
    """
    return {
        street_name(w.sections[sid])
        for sid in w.section_ids_at(nid)
        if sid != exclude_sid and street_name(w.sections[sid]) != own_name
    }


# Consolidation runs to a fixed point (see `consolidate`'s docstring); this
# is a hard cap against oscillation, not an expected iteration count.
CONSOLIDATE_MAX_ITER = 5


def _consolidate_pass(w: Work) -> tuple:
    """
    One application of all three fusing rules against the graph's current
    state. Returns `(fused_distance, fused_crossing, fused_signal_pair)` for
    this pass only; see `consolidate` for why this runs in a loop.

    Rule 1 (distance): nodes within CONSOLIDATE_M of each other.

    The pairwise rule is not enough on its own: three nodes 8 m apart in a row
    transitively put two signals in one cluster even though no single pair was
    signal-to-signal. So clusters are built first and then any cluster holding
    two or more signalled nodes is rejected whole -- that is the diamond
    interchange, and merging it would turn two signals into one and destroy
    the thing the map is supposed to show.

    Rule 2 (shared crossing): where two divided one-way pairs cross, OSM
    gives a box of 2-4 nodes joined by short stub edges that are too long for
    CONSOLIDATE_M (13-22 m measured) but are provably one crossing, not a
    genuine short block, because the same street continues through both
    ends. A section `s` between `a` and `b` qualifies when: its polyline
    length is <= CROSSING_MAX_M; it has a real name; both `a` and `b` have
    degree >= 3 (real junctions, not mid-block); at both `a` and `b` there is
    some *other* section with that same street name (the stub's own street
    continuing past both ends); and the street that actually crosses at `a`
    (every other name at `a`, minus the stub's own) shares a name with the
    street that crosses at `b`. That last check is what tells a box (Elm
    crosses both carriageways of Griffin, so "Griffin" is the cross street at
    both ends of the Elm-named stub) apart from two unrelated real junctions
    that happen to sit on the same short block of one street (e.g. Hord
    Street at one end, an unrelated unnamed driveway at the other -- same
    rule without it fused two distinct Hord/Griffin-style corners into one
    and broke a turn at the neighbour it dragged out of position; see
    `web/test/compile/downtown.test.ts`). Clusters that only exist because of
    this rule -- i.e. that contain a qualifying stub wholly inside them -- are
    allowed to bypass the >=2-signal rejection, since fusing the box is
    exactly what resolves the duplicate signals into one real intersection.
    Clusters formed solely by the distance rule keep the rejection unchanged.

    Rule 3 (signalled pair): a narrower sibling of rule 2 for boxes it can't
    see because one end's cross street is literally "Unnamed Street" -- the
    two ends' cross-street name sets can then never intersect no matter how
    real the crossing is, so rule 2's name-match condition can't apply here.
    A section `s` between `a` and `b` qualifies when: its polyline length is
    <= SIGNAL_PAIR_MAX_M; it has a real name; both `a` and `b` have degree
    >= 3; at both `a` and `b` there is some *other* section with that same
    street name (the stub's own street continuing past both ends); and --
    doing the job rule 2's cross-name check did -- both `a` and `b` are
    signalled. Two traffic signals this close together are never two real
    intersections, so being signalled at both ends is itself the proof that
    this is one junction split into a box, not a genuine short block. The
    I-30 diamond interchange's two signals sit on opposite sides of the
    freeway, far beyond SIGNAL_PAIR_MAX_M, so it is safe by construction, not
    by a special case. As with rule 2, clusters that contain a qualifying
    pair-stub wholly inside them bypass the >=2-signal rejection -- bypassing
    it is exactly what this rule is for.
    """
    ids = sorted(w.nodes)
    parent = {n: n for n in ids}

    def find(n):
        while parent[n] != n:
            parent[n] = parent[parent[n]]
            n = parent[n]
        return n

    def union(a, b):
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[max(ra, rb)] = min(ra, rb)

    for i, ni in enumerate(ids):
        xi, yi = w.nodes[ni]["x"], w.nodes[ni]["y"]
        for nj in ids[i + 1 :]:
            xj, yj = w.nodes[nj]["x"], w.nodes[nj]["y"]
            if math.hypot(xi - xj, yi - yj) <= CONSOLIDATE_M:
                union(ni, nj)

    # Rule 2: shared-crossing stubs. Evaluated against the pre-fusion graph
    # (degree and street_name below both read sections/nodes as loaded), so
    # order relative to the distance-rule unions above does not matter.
    crossing_sids = []
    for sid in sorted(w.sections):
        sec = w.sections[sid]
        a, b = sec["a"], sec["b"]
        if a == b:
            continue
        if polyline_length(sec["coords"]) > CROSSING_MAX_M:
            continue
        name = street_name(sec)
        if name == "Unnamed Street":
            continue
        if w.degree(a) < 3 or w.degree(b) < 3:
            continue
        if not _other_section_same_name(w, a, sid, name):
            continue
        if not _other_section_same_name(w, b, sid, name):
            continue
        if not (_cross_street_names(w, a, sid, name) & _cross_street_names(w, b, sid, name)):
            continue  # not the same crossing street at both ends -- two real corners, not one box
        crossing_sids.append(sid)
        union(a, b)

    # Rule 3: signalled-pair stubs. Same shape as rule 2 but for the cases
    # rule 2's cross-name check can't reach (one end's cross street is
    # "Unnamed Street"); see the docstring above for why "both ends
    # signalled" is the substitute safety condition.
    signal_pair_sids = []
    for sid in sorted(w.sections):
        sec = w.sections[sid]
        a, b = sec["a"], sec["b"]
        if a == b:
            continue
        if polyline_length(sec["coords"]) > SIGNAL_PAIR_MAX_M:
            continue
        name = street_name(sec)
        if name == "Unnamed Street":
            continue
        if w.degree(a) < 3 or w.degree(b) < 3:
            continue
        if not _other_section_same_name(w, a, sid, name):
            continue
        if not _other_section_same_name(w, b, sid, name):
            continue
        if not (w.nodes[a]["signal"] and w.nodes[b]["signal"]):
            continue
        signal_pair_sids.append(sid)
        union(a, b)

    clusters = defaultdict(list)
    for n in ids:
        clusters[find(n)].append(n)

    # A cluster bypasses the >=2-signal rejection iff some shared-crossing or
    # signalled-pair stub's two endpoints both landed in it.
    crossing_clusters = set()
    for sid in crossing_sids:
        sec = w.sections[sid]
        ra, rb = find(sec["a"]), find(sec["b"])
        if ra == rb:
            crossing_clusters.add(ra)

    signal_pair_clusters = set()
    for sid in signal_pair_sids:
        sec = w.sections[sid]
        ra, rb = find(sec["a"]), find(sec["b"])
        if ra == rb:
            signal_pair_clusters.add(ra)

    bypass_clusters = crossing_clusters | signal_pair_clusters

    fused_distance = 0
    fused_crossing = 0
    fused_signal_pair = 0
    remap = {}
    for root, members in sorted(clusters.items()):
        if len(members) < 2:
            continue
        bypass = root in bypass_clusters
        if sum(1 for m in members if w.nodes[m]["signal"]) >= 2 and not bypass:
            continue  # diamond interchange: leave it alone
        members = sorted(members)
        keep = members[0]
        kn = w.nodes[keep]
        kn["x"] = sum(w.nodes[m]["x"] for m in members) / len(members)
        kn["y"] = sum(w.nodes[m]["y"] for m in members) / len(members)
        kn["signal"] = any(w.nodes[m]["signal"] for m in members)
        kn["stop"] = next((w.nodes[m]["stop"] for m in members if w.nodes[m]["stop"]), None)
        kn["osm"] = sorted({o for m in members for o in w.nodes[m]["osm"]})
        merged_tags = {}
        for m in members:
            merged_tags.update(w.nodes[m]["tags"])
        kn["tags"] = merged_tags
        for m in members[1:]:
            remap[m] = keep
            del w.nodes[m]
        if root in crossing_clusters:
            # Rule 2 takes priority in the tally over rule 3 when a cluster
            # qualifies for both -- rule 2's extra cross-name-match
            # condition makes it the more specific (and so more
            # informative) reason this cluster was fused.
            fused_crossing += len(members) - 1
        elif root in signal_pair_clusters:
            fused_signal_pair += len(members) - 1
        else:
            fused_distance += len(members) - 1

    if remap:
        for sid in sorted(w.sections):
            sec = w.sections[sid]
            sec["a"] = remap.get(sec["a"], sec["a"])
            sec["b"] = remap.get(sec["b"], sec["b"])
            if sec["a"] == sec["b"]:
                w.drop_section(sid)  # collapsed to nothing
                continue
            snap_ends(w, sec)
    return fused_distance, fused_crossing, fused_signal_pair


def consolidate(w: Work) -> tuple:
    """
    Repeatedly applies `_consolidate_pass` until a pass fuses nothing, up to
    CONSOLIDATE_MAX_ITER times (a guard against oscillation; none of the
    three rules is expected to oscillate, but the cap is cheap insurance).

    A single pass is not always enough: re-applying the unchanged
    shared-crossing rule to its own output can still match a pair of nodes
    that only became fusable because an earlier fuse moved them (e.g.
    Memorial Drive's `e0087`/`e0089`, a 20 m stub between two nodes both
    named "Memorial Drive at South Griffin Street" that only satisfies the
    rule's degree/name conditions after the first pass's fusing). The
    distance rule (rule 1) does not actually need iterating -- its unions are
    transitive via union-find within one pass -- but it is simplest and
    harmless to re-run it alongside the other two inside the loop rather than
    special-case it out.

    Returns `(fused_distance, fused_crossing, fused_signal_pair, iterations)`
    summed/counted across every pass.
    """
    fused_distance = 0
    fused_crossing = 0
    fused_signal_pair = 0
    iterations = 0
    for iterations in range(1, CONSOLIDATE_MAX_ITER + 1):
        d, c, s = _consolidate_pass(w)
        fused_distance += d
        fused_crossing += c
        fused_signal_pair += s
        if d == 0 and c == 0 and s == 0:
            break
    else:
        log(
            f"warning: consolidate() hit the {CONSOLIDATE_MAX_ITER}-iteration cap "
            "without reaching a fixed point"
        )
    return fused_distance, fused_crossing, fused_signal_pair, iterations


def snap_ends(w: Work, sec) -> None:
    """
    An edge centerline must start and end exactly at its two node positions
    (PRD section 7.2, `Edge.centerline`). Moving a node to a cluster centroid
    breaks that, so pull the end vertices onto the nodes afterwards.
    """
    a, b = w.nodes[sec["a"]], w.nodes[sec["b"]]
    coords = sec["coords"]
    coords[0] = (a["x"], a["y"])
    coords[-1] = (b["x"], b["y"])
    sec["coords"] = dedupe_coords(coords)


# ==========================================================================
# PRD section 11 step 5: clip at the polygon
# ==========================================================================


def clip(w: Work, poly) -> dict:
    """
    Cuts the graph to the study area. Each street crossing the edge gets a new
    node where it crosses; whether that node is a `boundary` or a `rampEnd` is
    decided later, in `classify_nodes`, once road classes exist.

    `pull_osm.py` deliberately passes `truncate_by_edge=True`, so the cache
    overshoots the polygon: every street that leaves the area carries one node
    beyond it. That overshoot is the raw material here -- it is what gives the
    crossing something to be cut against.
    """
    from shapely.geometry import LineString, Point as SPoint

    inside = {}
    for nid in sorted(w.nodes):
        n = w.nodes[nid]
        inside[nid] = poly.covers(SPoint(n["x"], n["y"]))

    stats = Counter()
    for sid in sorted(w.sections):
        sec = w.sections[sid]
        ia, ib = inside[sec["a"]], inside[sec["b"]]
        if ia and ib:
            stats["kept"] += 1
            continue
        if not ia and not ib:
            w.drop_section(sid)
            stats["dropped"] += 1
            continue

        # Orient the section so index 0 is the end that stays inside.
        if not ia:
            reverse_section(sec)

        cut = cut_at_boundary(sec["coords"], poly, LineString, SPoint)
        if cut is None or polyline_length(cut) < 1.0:
            # The section barely pokes into the area; nothing worth keeping.
            w.drop_section(sid)
            stats["dropped"] += 1
            continue

        nid = f"b{sid}"
        w.nodes[nid] = {
            "x": cut[-1][0],
            "y": cut[-1][1],
            "osm": list(w.nodes[sec["b"]]["osm"]),
            "tags": {},
            "signal": False,
            "stop": None,
            "clipped": True,
        }
        sec["b"] = nid
        sec["coords"] = cut
        stats["clipped"] += 1

    w.prune_orphans()
    return stats


def cut_at_boundary(coords, poly, LineString, SPoint):
    """
    Truncates `coords` (starting inside the polygon) at the first crossing of
    the polygon boundary. Returns the kept prefix with the crossing point as
    its last vertex, or None if nothing is left.
    """
    kept = [coords[0]]
    for pt in coords[1:]:
        if poly.covers(SPoint(pt)):
            kept.append(pt)
            continue
        seg = LineString([kept[-1], pt])
        hit = seg.intersection(poly.exterior)
        if hit.is_empty:
            break
        # A segment can clip a corner and cross twice; take the crossing
        # nearest the inside end so the kept part stays inside.
        cands = [hit] if hit.geom_type == "Point" else list(getattr(hit, "geoms", []))
        pts = [(p.x, p.y) for p in cands if p.geom_type == "Point"]
        if not pts:
            break
        px, py = min(pts, key=lambda p: math.dist(p, kept[-1]))
        kept.append((px, py))
        break
    kept = dedupe_coords(kept)
    return kept if len(kept) >= 2 else None


# ==========================================================================
# PRD section 11 step 4, second half: dissolve mid-block chains
# ==========================================================================


def dissolve_chains(w: Work, road_class) -> int:
    """
    Joins two sections that meet at a node which is not a real junction.

    OSMnx's simplification stops at any node where way *tags* change, so a
    street that gains a lane or changes name mid-block keeps a degree-2 node
    there. The scenario format has no node kind for "mid-block" -- the
    nearest, `intersection`, carries a 12 m setback and a control, so leaving
    these in would punch a hole in the road and stick a stop sign in it.

    Only joined when the two sections genuinely are one road: same class,
    same one-way-ness, consistent direction of travel, and no control tagged
    at the node. A ramp meeting a non-ramp is never dissolved -- that is a
    merge/diverge node and has to survive.
    """
    joined = 0
    changed = True
    while changed:
        changed = False
        for nid in sorted(w.nodes):
            if nid not in w.nodes:
                continue
            n = w.nodes[nid]
            if n["signal"] or n["stop"] or n.get("clipped"):
                continue
            sids = w.section_ids_at(nid)
            if len(sids) != 2:
                continue
            s1, s2 = w.sections[sids[0]], w.sections[sids[1]]
            if s1["a"] == s1["b"] or s2["a"] == s2["b"]:
                continue
            if road_class(s1) != road_class(s2):
                continue
            if lane_signature(s1) != lane_signature(s2):
                continue

            # Orient both so s1 ends at the node and s2 starts there, then
            # check they agree about direction of travel. The check has to
            # come *after* orienting: the flags are relative to a -> b, so
            # comparing them before the ends line up is meaningless.
            if s1["b"] != nid:
                reverse_section(s1)
            if s2["a"] != nid:
                reverse_section(s2)
            if (s1["fwd"], s1["bwd"]) != (s2["fwd"], s2["bwd"]):
                continue

            s1["coords"] = dedupe_coords(s1["coords"] + s2["coords"][1:])
            s1["b"] = s2["b"]
            s1["osm"] = sorted(set(s1["osm"]) | set(s2["osm"]))
            # s1's tags win: it is the one that keeps its identity, and the
            # two agreed on everything the geometry depends on anyway.
            w.drop_section(sids[1])
            del w.nodes[nid]
            joined += 1
            changed = True
    return joined


def reverse_section(sec) -> None:
    """Swaps a section end for end, keeping traffic flowing the same way."""
    sec["a"], sec["b"] = sec["b"], sec["a"]
    sec["coords"] = list(reversed(sec["coords"]))
    sec["fwd"], sec["bwd"] = sec["bwd"], sec["fwd"]
    sec["rev"] = not sec["rev"]


def lane_signature(sec):
    """What has to match before two sections can be treated as one road."""
    t = sec["tags"]
    return (
        first(t.get("lanes")),
        first(t.get("lanes:forward")),
        first(t.get("lanes:backward")),
        first(t.get("name")),
    )


# ==========================================================================
# PRD section 11 step 6: classify
# ==========================================================================


def base_class(sec) -> str:
    """roadClass from `highway` alone. Frontage is layered on top of this."""
    t = sec["tags"]
    if str(first(t.get("junction"), "")) in ("u_turn", "circular"):
        return "uturn"
    for hw in [str(v) for v in listify(t.get("highway"))]:
        mapped = CLASS_MAP.get(hw)
        if mapped:
            return mapped
    return CLASS_FALLBACK


def load_mainlines(to_local):
    """Motorway mainline centerlines in local metres, for the frontage rule."""
    from shapely.geometry import LineString, shape

    mains = []
    for f in load_geojson("freeways"):
        if f["properties"].get("highway") != "motorway":
            continue
        geom = shape(f["geometry"])
        parts = [geom] if geom.geom_type == "LineString" else list(geom.geoms)
        for part in parts:
            local = [to_local(x, y) for x, y in part.coords]
            if len(local) >= 2:
                mains.append(LineString(local))
    return mains


def nearest_mainline(mains, x, y):
    """
    (distance, unit direction) of the nearest mainline at the point nearest
    (x, y). The direction is taken over a 30 m window rather than from the
    single nearest segment so a vertex-dense curve does not produce a jittery
    tangent.
    """
    from shapely.geometry import Point as SPoint

    if not mains:
        return (float("inf"), (1.0, 0.0))
    pt = SPoint(x, y)
    best, best_d = None, float("inf")
    for m in mains:
        d = m.distance(pt)
        if d < best_d:
            best, best_d = m, d
    s = best.project(pt)
    a = best.interpolate(max(0.0, s - 15.0))
    b = best.interpolate(min(best.length, s + 15.0))
    return (best_d, unit(a.x, a.y, b.x, b.y))


def classify_frontage(w: Work, mains, classes) -> int:
    """
    Promotes one-way sections that hug a motorway mainline to `frontage`.

    Nothing downtown is tagged `frontage_road=yes` and the names are ordinary
    street names (Canton, Cadiz, Broom), so geometry is the only signal there
    is. Dev chose this over a hand list on 2026-11-30 because it also yields
    `branch.side` and survives the study area being trimmed.

    Tested per *section*, not per street, and that matters: Canton Street runs
    64 m from the mainline at its south end and 333 m at its north, so it is
    frontage along part of its length and an ordinary street along the rest.
    A street-level hand list would have got that wrong in both directions.
    """
    promoted = 0
    for sid in sorted(w.sections):
        sec = w.sections[sid]
        if classes[sid] == "ramp":
            continue  # already its own class
        if sec["fwd"] == sec["bwd"]:
            continue  # a frontage road is one-way by construction
        coords = sec["coords"]
        mid = coords[len(coords) // 2]
        dist, direction = nearest_mainline(mains, mid[0], mid[1])
        if dist > FRONTAGE_MAX_DIST_M:
            continue
        ex, ey = unit(coords[0][0], coords[0][1], coords[-1][0], coords[-1][1])
        if abs(ex * direction[0] + ey * direction[1]) < FRONTAGE_MIN_PARALLEL:
            continue
        classes[sid] = "frontage"
        promoted += 1
    return promoted


# ==========================================================================
# PRD section 11 step 7: lanes
# ==========================================================================

TURN_MAP = {
    "left": "left",
    "sharp_left": "left",
    "slight_left": "left",
    "merge_to_left": "through",
    "through": "through",
    "none": "through",
    "right": "right",
    "sharp_right": "right",
    "slight_right": "right",
    "merge_to_right": "through",
    # A `reverse` lane is a U-turn bay. The compile step has no U-turn
    # movement, and a U-turn shares a left-turn bay's geometry and signal
    # phase, so it is carried as a left.
    "reverse": "left",
}


def parse_turn_lanes(value, want: int):
    """
    `turn:lanes` -> a list of turn lists, left to right.

    OSM orders the `|`-separated entries left to right in the direction of
    travel, which is the same convention as `Lane` order (CLAUDE.md), so no
    reindexing is needed. Returns None unless the entry count matches the
    lane count exactly -- a mismatch means the tag disagrees with `lanes`,
    and guessing which lane a pocket belongs to is worse than letting the
    compile step assign turns itself.
    """
    raw = first(value)
    if not present(raw):
        return None
    cells = str(raw).split("|")
    if len(cells) != want:
        return None
    out = []
    for cell in cells:
        turns = []
        for part in cell.split(";"):
            mapped = TURN_MAP.get(part.strip())
            if mapped and mapped not in turns:
                turns.append(mapped)
        out.append(turns or ["through"])
    return out


def has_bike_lane(tags, side: str) -> bool:
    """
    A real, separate bike lane on `side` ("left"/"right") of the way.

    Only `lane` and `track` count. `shared_lane` is paint in a car lane and
    takes no width, and `no`/`separate` mean there is nothing here.
    """
    keys = ("cycleway", "cycleway:both", f"cycleway:{side}")
    return any(
        str(v) in ("lane", "track")
        for k in keys
        for v in listify(tags.get(k))
    )


def build_lanes(sec, road_class):
    """
    (forward lanes, backward lanes, estimated) for a section.

    Lane order is left to right in the direction of travel, index 0 =
    leftmost (CLAUDE.md), so a bike lane goes on the *end* of the list.
    """
    t = sec["tags"]
    two_way = sec["fwd"] and sec["bwd"]
    total = as_int(t.get("lanes"))
    n_fwd = as_int(t.get("lanes:forward"))
    n_bwd = as_int(t.get("lanes:backward"))
    estimated = False

    if two_way:
        if n_fwd is None and n_bwd is None:
            if total is None:
                n_fwd = n_bwd = DEFAULT_LANES[road_class]
                estimated = True
            else:
                # An odd total on a two-way street means a centre turn lane or
                # a tagging slip. Give the extra lane to `forward` so the
                # count is never zero on either side.
                n_fwd = (total + 1) // 2
                n_bwd = total - n_fwd
        elif n_fwd is None:
            n_fwd = (total - n_bwd) if total is not None else DEFAULT_LANES[road_class]
            estimated = total is None
        elif n_bwd is None:
            n_bwd = (total - n_fwd) if total is not None else DEFAULT_LANES[road_class]
            estimated = total is None
    else:
        # One-way: every tagged lane runs in the one direction of travel.
        n_fwd = total if total is not None else n_fwd
        if n_fwd is None:
            n_fwd = DEFAULT_LANES[road_class]
            estimated = True
        n_bwd = 0

    n_fwd = max(1, min(MAX_LANES_PER_DIR, n_fwd))
    n_bwd = 0 if not two_way else max(1, min(MAX_LANES_PER_DIR, n_bwd))

    # **`turn:lanes` is deliberately not emitted as `Lane.turns`.** The tag
    # describes the approach to one specific junction, but a simplified edge
    # here spans several, so the pin is attached to the wrong end as often as
    # the right one. That cost 9 of the first run's 42 errors, back when an
    # unsatisfiable pin stranded its lane; `assignTurns` now discards such a
    # pin, so the failure mode is a silently ignored tag rather than a dead
    # end -- still a good reason not to emit it, just a milder one.
    #
    # The compile step assigns turns itself, from real geometry, and does it
    # better. `parse_turn_lanes` stays because the option-catalog pass needs
    # it for a different question -- which approaches already have a
    # left-turn pocket, and so should not be offered `leftTurnLane`.

    def side(count, bike_side):
        lanes = [{"type": "car"} for _ in range(count)]
        if has_bike_lane(t, bike_side):
            lanes.append({"type": "bike"})
        return lanes

    forward = side(n_fwd, "right")
    backward = side(n_bwd, "left") if two_way else []

    # The section may have been turned end for end since the tags were read
    # -- clipping, chain dissolving and `orient_oneways` all do that.
    if two_way:
        # On a two-way street the reversal is what tells us OSM's
        # `lanes:forward` is now our `backward`; `fwd`/`bwd` cannot, since
        # both stay True.
        if sec["rev"]:
            forward, backward = backward, forward
    elif not sec["fwd"]:
        # A one-way whose travel runs b -> a. `orient_oneways` normally turns
        # these around before we get here, so this is the belt to its braces.
        forward, backward = backward, forward
    return forward, backward, estimated


def orient_oneways(w: Work) -> int:
    """
    Turns every one-way section so that travel runs `from` -> `to`.

    The convention (CLAUDE.md) is that a one-way street keeps its lanes in
    `forward` and leaves `backward` empty, and lane *order* is left to right
    in the direction of travel -- both of which only hold if the reference
    direction is the direction of travel. Clipping and chain dissolving flip
    sections freely, so without this pass a one-way flipped along the way
    comes out with an empty `forward` and its lanes in `backward`: legal to
    compile, but it reads as a street nobody can drive and it puts lane 0 on
    the wrong side of the road for anything that trusts the convention.
    """
    flipped = 0
    for sid in sorted(w.sections):
        sec = w.sections[sid]
        if sec["bwd"] and not sec["fwd"]:
            reverse_section(sec)
            flipped += 1
    return flipped


def parse_speed(tags, road_class):
    """maxspeed -> m/s. OSM gives mph here; the scenario format is m/s only."""
    raw = first(tags.get("maxspeed"))
    if present(raw):
        text = str(raw).strip().lower()
        num = as_float(text.replace("mph", "").replace("km/h", "").strip())
        if num is not None and num > 0:
            if "km/h" in text:
                return num / 3.6, False
            return num * MPH, False
    return DEFAULT_SPEED[road_class], True


# ==========================================================================
# PRD section 11 steps 6 and 8: node kinds and controls
# ==========================================================================


def node_kind_and_branch(w: Work, nid, classes):
    """
    (kind, branch) for one node.

    `boundary` / `rampEnd`: a degree-1 node, or one created by clipping. A
    ramp stub is a `rampEnd`, anything else a `boundary`.

    `merge` / `diverge`: **a ramp meets a non-ramp.** PRD section 11 step 6
    says "ramp junctions with the frontage road", but measured against the
    real pull, downtown's ramps land on 11 ordinary downtown streets and
    hardly ever on anything the frontage rule picks; requiring frontage would
    leave the map with no merge/diverge nodes at all. `merge` when the ramp
    carries traffic into the node, `diverge` when it carries traffic away.

    Everything else is an `intersection`.
    """
    n = w.nodes[nid]
    sids = w.section_ids_at(nid)
    ramp_sids = [s for s in sids if classes[s] == "ramp"]
    other_sids = [s for s in sids if classes[s] != "ramp"]

    if len(sids) <= 1 or n.get("clipped"):
        return ("rampEnd" if ramp_sids else "boundary"), None

    if ramp_sids and other_sids:
        ramp = w.sections[ramp_sids[0]]
        enters = flows_into(ramp, nid)
        kind = "merge" if enters else "diverge"
        side = branch_side(w, nid, ramp, [w.sections[s] for s in other_sids])
        return kind, {"edge": ramp_sids[0], "side": side}

    return "intersection", None


def flows_into(sec, nid) -> bool:
    """True if traffic on `sec` can arrive at `nid` (as opposed to only leave)."""
    if sec["b"] == nid:
        return sec["fwd"]
    if sec["a"] == nid:
        return sec["bwd"]
    return False


def tangent_at(sec, nid, span: float = 20.0):
    """
    Unit direction of `sec` pointing *away* from `nid`, averaged over the
    first `span` metres so a vertex-dense curve does not give a jittery
    answer.
    """
    coords = sec["coords"] if sec["a"] == nid else list(reversed(sec["coords"]))
    ax, ay = coords[0]
    for bx, by in coords[1:]:
        if math.hypot(bx - ax, by - ay) >= span:
            return unit(ax, ay, bx, by)
    bx, by = coords[-1]
    return unit(ax, ay, bx, by)


def branch_side(w: Work, nid, ramp, main_secs) -> str:
    """
    Which side of the main road the ramp sits on (PRD section 7.2 `Branch`).

    Computed from the sign of the 2-D cross product of the main road's
    direction of travel and the ramp's: positive is to the left of the
    driver, negative to the right. "Texas ramps are usually left" per the
    contract comment, so a left answer here is expected, not suspicious.
    """
    # The longest non-ramp approach is the main road: at a ramp terminal the
    # other approaches are short stubs and turn pockets.
    main = max(main_secs, key=lambda s: polyline_length(s["coords"]))
    # Main road direction *of travel* through the node, not just away from it:
    # if the main road arrives here, its travel direction points inward.
    mx, my = tangent_at(main, nid)
    if flows_into(main, nid):
        mx, my = -mx, -my
    rx, ry = tangent_at(ramp, nid)
    if flows_into(ramp, nid):
        rx, ry = -rx, -ry
    cross = mx * ry - my * rx
    return "left" if cross > 0 else "right"


def node_control(w: Work, nid, sids, classes):
    """
    (control, params) for an `intersection`, per PRD section 11 step 8.

    An untagged junction of equal streets becomes `allStop`; an untagged
    junction where the approaches differ in class becomes `yield`, with the
    top class as `majorEdges`. `none` is reserved for the one place it is
    actually right: a degree-2 node, where there is no junction to control.

    Degree-2 nodes survive on purpose. They are where a street changes from
    two-way to one-way, or where two one-ways diverge -- `dissolve_chains`
    refuses to join those because traffic genuinely cannot flow straight
    through. Putting an all-way stop on one would make cars stop for nothing.
    """
    n = w.nodes[nid]
    if len(sids) <= 2:
        return "none", {}
    if n["signal"]:
        return "signal", {}
    stop = str(n["stop"] or "").lower()
    if stop in ("all", "all_way"):
        return "allStop", {}

    ranks = {s: CLASS_RANK.get(classes[s], 0) for s in sids}
    top = max(ranks.values())
    major = sorted(s for s in sids if ranks[s] == top)
    if len(major) < len(sids):
        return "yield", {"majorEdges": major}
    return "allStop", {}


# ==========================================================================
# PRD section 11 step 9: turn restrictions
# ==========================================================================


def build_restrictions(w: Work, osm_node_to_nid, osm_way_to_sids):
    """
    OSM `type=restriction` relations -> per-node `restrictions`.

    Best effort, as the step says. A relation is used only when its `via`
    node survived into our graph **and** both its `from` and `to` ways are
    still present at that node; everything else is dropped and counted.

    `only_*` restrictions (only_straight_on and friends) are dropped rather
    than inverted. Inverting one means banning every movement the relation
    does not mention, which needs the full movement set at the node -- and
    that does not exist until the compile step has run. Doing it here would
    mean guessing.
    """
    path = CACHE / "restrictions.json"
    if not path.exists():
        return {}, Counter(missing=1)

    rels = [
        e
        for e in json.loads(path.read_text()).get("elements", [])
        if e.get("type") == "relation"
    ]
    out = defaultdict(list)
    stats = Counter()
    for rel in sorted(rels, key=lambda r: r.get("id", 0)):
        kind = str(rel.get("tags", {}).get("restriction", ""))
        if not kind.startswith("no_"):
            stats["not_no_turn"] += 1
            continue
        members = rel.get("members", [])
        via = next((m for m in members if m.get("role") == "via"), None)
        frm = next((m for m in members if m.get("role") == "from"), None)
        to = next((m for m in members if m.get("role") == "to"), None)
        if not (via and frm and to) or via.get("type") != "node":
            stats["no_via_node"] += 1
            continue
        nid = osm_node_to_nid.get(str(via.get("ref")))
        if nid is None:
            stats["via_not_in_graph"] += 1
            continue
        here = set(w.section_ids_at(nid))
        from_sids = sorted(osm_way_to_sids.get(str(frm.get("ref")), set()) & here)
        to_sids = sorted(osm_way_to_sids.get(str(to.get("ref")), set()) & here)
        if not from_sids or not to_sids:
            stats["ways_not_at_node"] += 1
            continue
        for a in from_sids:
            for b in to_sids:
                if a != b:
                    out[nid].append({"fromEdge": a, "toEdge": b, "type": "noTurn"})
        stats["used"] += 1

    dropped = prune_stranding_restrictions(w, out)
    if dropped:
        stats["stranding_dropped"] = dropped
    return out, stats


def arrivals(w: Work, nid):
    """Sections that can bring traffic to `nid`."""
    return [s for s in w.section_ids_at(nid) if flows_into(w.sections[s], nid)]


def departures(w: Work, nid):
    """Sections that can carry traffic away from `nid`."""
    out = []
    for s in w.section_ids_at(nid):
        sec = w.sections[s]
        if (sec["fwd"] if sec["a"] == nid else sec["bwd"]):
            out.append(s)
    return out


def prune_stranding_restrictions(w: Work, by_node) -> int:
    """
    Drops a `noTurn` that would leave an edge with no way in or no way out.

    A scenario `Restriction` has no direction field, so the compile step bans
    the movement for *every* approach of the named edge. Where an OSM relation
    bans the only left turn into a one-way street, that is enough to make the
    street unreachable -- which is how a single relation produced 5 of the
    first run's 42 validation errors.

    OSM is not wrong there; the loss happens in the flattening to edge pairs,
    and a banned turn that strands a street is certainly more wrong than a
    missing ban. The check is topological only (it does not know which
    movements the geometry will allow), so it is a floor, not a guarantee:
    step 13's validation is still what has the last word.
    """
    dropped = 0
    for nid in sorted(by_node):
        rs = by_node[nid]
        ins, outs = arrivals(w, nid), departures(w, nid)
        changed = True
        while changed:
            changed = False
            banned = {(r["fromEdge"], r["toEdge"]) for r in rs}
            for r in list(rs):
                feeders = [
                    s for s in ins
                    if s != r["toEdge"] and (s, r["toEdge"]) not in banned
                ]
                exits = [
                    s for s in outs
                    if s != r["fromEdge"] and (r["fromEdge"], s) not in banned
                ]
                if not feeders or not exits:
                    rs.remove(r)
                    dropped += 1
                    changed = True
                    break
    return dropped


# ==========================================================================
# PRD section 11 step 10: points
# ==========================================================================


def boundary_points(w: Work, nid, kind, node_name, eid_of):
    """
    Spawns and sinks on one boundary / rampEnd node.

    A two-way boundary street produces both an `edgeSpawn` and an `edgeSink`
    on the same node (PRD section 7.2, `Point`). Which it gets follows the
    lanes: a direction of travel pointing into the map is a spawn, one
    pointing out is a sink.

    Off-ramps default to weight 3 per the contract comment -- a freeway feeds
    far more traffic into downtown than a side street does.
    """
    sids = w.section_ids_at(nid)
    if not sids:
        return []
    sec = w.sections[sids[0]]
    is_ramp = kind == "rampEnd"
    out = []
    # `flows_into(sec, nid)` is traffic arriving at the boundary node, i.e.
    # leaving the map -> a sink. The other direction is a spawn.
    if flows_into(sec, nid):
        out.append(("Sink", "rampSink" if is_ramp else "edgeSink", 1.0))
    leaves = sec["bwd"] if sec["b"] == nid else sec["fwd"]
    if leaves:
        out.append(("Spawn", "rampSpawn" if is_ramp else "edgeSpawn", 3.0 if is_ramp else 1.0))

    points = []
    for label, ptype, weight in out:
        points.append(
            {
                "id": f"p/{nid}/{ptype}",
                "type": ptype,
                "name": f"{node_name} {label}",
                "node": nid,
                "weight": weight,
                "estimated": {"weight": True},
                "osmIds": list(w.nodes[nid]["osm"]),
                "tags": {},
            }
        )
    return points


def ring_of(geom):
    """Outer ring of a (Multi)Polygon feature, in lon/lat, or None."""
    t = geom.get("type")
    if t == "Polygon":
        return geom["coordinates"][0]
    if t == "MultiPolygon":
        rings = [p[0] for p in geom["coordinates"] if p and p[0]]
        return max(rings, key=len) if rings else None
    return None


def ring_area(ring) -> float:
    """Shoelace area in square metres (ring already in local metres)."""
    a = 0.0
    for i in range(len(ring)):
        x1, y1 = ring[i]
        x2, y2 = ring[(i + 1) % len(ring)]
        a += x1 * y2 - x2 * y1
    return abs(a) / 2.0


def to_local_ring(ring, to_local):
    """Local-metre ring with the duplicated closing vertex removed (section 7.1)."""
    pts = [to_local(x, y) for x, y, *_ in ring]
    if len(pts) > 1 and math.dist(pts[0], pts[-1]) < 0.01:
        pts = pts[:-1]
    return pts


def parking_points(w: Work, to_local, poly, eid_of):
    """
    `amenity=parking` -> `parking` points, snapped to the nearest edge.

    Capacity comes from the `capacity` tag when it is there. It almost never
    is: measured on this pull it is present on **2 of 129** lots, so the
    footprint estimate (area x levels / 30 m per car, PRD section 11 step 10)
    is the normal path, not the fallback, and every such point is flagged
    `estimated.capacity`.
    """
    from shapely.geometry import LineString, Point as SPoint

    lines = {}
    for sid in sorted(w.sections):
        lines[sid] = LineString(w.sections[sid]["coords"])
    if not lines:
        return [], Counter()

    stats = Counter()
    points = []
    feats = load_geojson("parking")
    for f in sorted(feats, key=lambda f: str(f.get("id", ""))):
        props = f.get("properties", {})
        geom = f.get("geometry", {})
        ring = ring_of(geom)
        if ring:
            local = to_local_ring(ring, to_local)
            if len(local) < 3:
                stats["bad_geometry"] += 1
                continue
            cx = sum(p[0] for p in local) / len(local)
            cy = sum(p[1] for p in local) / len(local)
            area_m2 = ring_area(local)
        elif geom.get("type") == "Point":
            cx, cy = to_local(geom["coordinates"][0], geom["coordinates"][1])
            area_m2 = 0.0
        else:
            stats["bad_geometry"] += 1
            continue

        if not poly.covers(SPoint(cx, cy)):
            stats["outside_area"] += 1
            continue

        here = SPoint(cx, cy)
        sid = min(lines, key=lambda s: lines[s].distance(here))
        line = lines[sid]
        t = line.project(here) / line.length if line.length > 0 else 0.0
        # Keep the access point off the very ends: t = 0 or 1 sits inside the
        # intersection setback, where there is no lane to attach to.
        t = min(0.95, max(0.05, t))

        cap = as_int(props.get("capacity"))
        estimated = {}
        if cap is None:
            levels = as_int(props.get("parking:levels")) or as_int(props.get("building:levels")) or 1
            cap = int(round(area_m2 * levels / SQM_PER_CAR))
            estimated["capacity"] = True
            stats["capacity_estimated"] += 1
        else:
            stats["capacity_tagged"] += 1
        if cap <= 0:
            stats["zero_capacity"] += 1
            continue

        name = props.get("name") if present(props.get("name")) else "Parking"
        points.append(
            {
                "id": f"p/park/{len(points):03d}",
                "type": "parking",
                "name": str(name),
                "at": {"edge": sid, "t": round(t, 4)},
                "weight": 1.0,
                "capacity": cap,
                "estimated": estimated,
                "osmIds": [str(f.get("id", ""))],
                "tags": {k: v for k, v in sorted(props.items()) if present(v)},
            }
        )
    return points, stats


# ==========================================================================
# Scenery (front end only)
# ==========================================================================


def build_scenery(to_local, poly):
    from shapely.geometry import LineString, Point as SPoint, shape

    freeways = []
    for f in sorted(load_geojson("freeways"), key=lambda f: str(f.get("id", ""))):
        props = f.get("properties", {})
        if props.get("highway") != "motorway":
            continue
        geom = shape(f.get("geometry", {}))
        parts = [geom] if geom.geom_type == "LineString" else list(getattr(geom, "geoms", []))
        for i, part in enumerate(parts):
            local = dedupe_coords([to_local(x, y) for x, y in part.coords])
            if len(local) < 2:
                continue
            lanes = as_int(props.get("lanes"))
            layer = as_int(props.get("layer"), 0) or 0
            freeways.append(
                {
                    "id": f"fw/{f.get('id', '')}/{i}",
                    "name": str(props.get("name")) if present(props.get("name")) else "Freeway",
                    "centerline": [[round(x, 3), round(y, 3)] for x, y in local],
                    "width": round(lanes * 3.5 if lanes else FREEWAY_DEFAULT_WIDTH, 2),
                    # Both freeways here are depressed through downtown, so a
                    # missing `layer` means below grade, not at grade.
                    "z": round(layer * 5.0 if layer else RAMP_END_Z, 2),
                }
            )

    buildings = []
    for f in sorted(load_geojson("buildings"), key=lambda f: str(f.get("id", ""))):
        props = f.get("properties", {})
        ring = ring_of(f.get("geometry", {}))
        if not ring:
            continue
        local = to_local_ring(ring, to_local)
        if len(local) < 3:
            continue
        cx = sum(p[0] for p in local) / len(local)
        cy = sum(p[1] for p in local) / len(local)
        if not poly.covers(SPoint(cx, cy)):
            continue
        height = as_float(props.get("height"))
        levels = as_int(props.get("building:levels"))
        estimated = {}
        if height is None:
            # 3.5 m per storey is the usual commercial figure. Measured on
            # this pull, `building:levels` is present on 115 of 321 footprints
            # and `height` on very few, so most of downtown is estimated.
            if levels is None:
                levels = 3
                estimated["levels"] = True
            height = levels * 3.5
            estimated["height"] = True
        elif levels is None:
            levels = max(1, int(round(height / 3.5)))
            estimated["levels"] = True
        buildings.append(
            {
                "id": f"bl/{f.get('id', '')}",
                "name": str(props.get("name")) if present(props.get("name")) else None,
                "footprint": [[round(x, 2), round(y, 2)] for x, y in local],
                "height": round(height, 2),
                "levels": levels,
                "use": str(props.get("building")) if present(props.get("building")) else "yes",
                "estimated": estimated,
            }
        )
    for b in buildings:
        if b["name"] is None:
            del b["name"]

    parks = []
    for f in sorted(load_geojson("parks"), key=lambda f: str(f.get("id", ""))):
        props = f.get("properties", {})
        ring = ring_of(f.get("geometry", {}))
        if not ring:
            continue
        local = to_local_ring(ring, to_local)
        if len(local) < 3:
            continue
        parks.append(
            {
                "id": f"pk/{f.get('id', '')}",
                "name": str(props.get("name")) if present(props.get("name")) else "Park",
                "polygon": [[round(x, 2), round(y, 2)] for x, y in local],
            }
        )

    return {"freeways": freeways, "buildings": buildings, "parks": parks}


# ==========================================================================
# Emit
# ==========================================================================


def street_name(sec) -> str:
    n = first(sec["tags"].get("name"))
    return str(n) if present(n) else "Unnamed Street"


def node_name(w: Work, nid, sids) -> str:
    """
    A junction is named for the streets that meet there, which is what the UI
    shows when you click it. Two names make "A at B"; one makes "A"; none
    falls back to the id so the label is never blank.
    """
    names = sorted({street_name(w.sections[s]) for s in sids} - {"Unnamed Street"})
    if len(names) >= 2:
        return f"{names[0]} at {names[1]}"
    if len(names) == 1:
        return names[0]
    return nid


def elevation_for(sec, kinds, road_class):
    """
    One z per centerline vertex, or None for flat at grade (section 7.2).

    Two sources, in order:
      - an explicit `layer`, which is how bridges over the freeway are
        tagged, at 5 m a level;
      - a ramp that ends at a `rampEnd`, which slopes from street level down
        to the freeway it joins. Both freeways here run below grade through
        downtown, so the ramp has to go down to meet them; without this the
        ramps would end in mid-air at street level.
    """
    coords = sec["coords"]
    layer = as_int(sec["tags"].get("layer"))
    if layer:
        return [round(layer * 5.0, 2)] * len(coords)
    if road_class != "ramp":
        return None
    a_end = kinds.get(sec["a"]) == "rampEnd"
    b_end = kinds.get(sec["b"]) == "rampEnd"
    if a_end == b_end:
        return None  # neither end (or, oddly, both) -- leave it at grade
    total = polyline_length(coords)
    if total <= 0:
        return None
    out = []
    run = 0.0
    for i, pt in enumerate(coords):
        if i > 0:
            run += math.dist(coords[i - 1], pt)
        t = run / total
        frac = (1.0 - t) if a_end else t
        out.append(round(RAMP_END_Z * frac, 2))
    return out


def emit(w: Work, classes, kinds, branches, restrictions, points, scenery, poly, meta, blocklist=None, bstats=None):
    """
    The intermediate model as a scenario dict.

    Ids are renumbered here, in sorted intermediate-id order, so the file is
    stable across runs; `eid`/`nid` maps carry the renumbering into the
    points and restrictions so nothing is left pointing at an old id.
    """
    nids = sorted(w.nodes)
    sids = sorted(w.sections)
    nid_of = {n: f"n{i:04d}" for i, n in enumerate(nids)}
    eid_of = {s: f"e{i:04d}" for i, s in enumerate(sids)}

    # Lanes first: a node's option catalog needs the lane counts of every
    # edge that meets it.
    lanes_by_sid = {s: build_lanes(w.sections[s], classes[s]) for s in sids}

    nodes = []
    for old in nids:
        n = w.nodes[old]
        at = w.section_ids_at(old)
        kind = kinds[old]
        if kind == "intersection":
            control, params = node_control(w, old, at, classes)
        else:
            # Nothing to edit at a boundary, a ramp stub or a ramp terminal:
            # there is no intersection there to re-control (section 7.2,
            # `Node.locked`).
            control, params = "none", {}
        options, locked = node_options(
            w, old, nid_of[old], eid_of, kind, control, params, classes, lanes_by_sid, blocklist, bstats
        )
        branch = branches.get(old)
        nodes.append(
            {
                "id": nid_of[old],
                "name": node_name(w, old, at),
                "x": round(n["x"], 3),
                "y": round(n["y"], 3),
                "z": 0.0,
                "kind": kind,
                "branch": (
                    {"edge": eid_of[branch["edge"]], "side": branch["side"]} if branch else None
                ),
                "restrictions": [
                    {
                        "fromEdge": eid_of[r["fromEdge"]],
                        "toEdge": eid_of[r["toEdge"]],
                        "type": r["type"],
                    }
                    for r in restrictions.get(old, [])
                    if r["fromEdge"] in eid_of and r["toEdge"] in eid_of
                ],
                "options": options,
                "selected": f"{nid_of[old]}/current",
                "locked": locked,
                "osmIds": list(n["osm"]),
                "tags": dict(sorted(n["tags"].items())),
            }
        )

    edges = []
    for old in sids:
        sec = w.sections[old]
        rc = classes[old]
        forward, backward, lanes_estimated = lanes_by_sid[old]
        speed, speed_estimated = parse_speed(sec["tags"], rc)
        eid = eid_of[old]
        options, edge_locked = edge_options(
            w, old, eid, rc, forward, backward, kinds, classes, blocklist, bstats
        )
        edges.append(
            {
                "id": eid,
                "name": street_name(sec),
                "from": nid_of[sec["a"]],
                "to": nid_of[sec["b"]],
                "roadClass": rc,
                "centerline": [[round(x, 3), round(y, 3)] for x, y in sec["coords"]],
                "elevation": elevation_for(sec, kinds, rc),
                "speedLimit": round(speed, 3),
                "estimated": {"lanes": lanes_estimated, "speedLimit": speed_estimated},
                "options": options,
                "selected": f"{eid}/current",
                "locked": edge_locked,
                "osmWayIds": list(sec["osm"]),
                "tags": dict(sorted(sec["tags"].items())),
            }
        )

    out_points = []
    for p in points:
        q = dict(p)
        if "node" in q:
            q["node"] = nid_of[p["node"]]
        if "at" in q:
            q["at"] = {"edge": eid_of[p["at"]["edge"]], "t": p["at"]["t"]}
        out_points.append(q)
    # Stable ids independent of dict order, assigned after the renumbering.
    out_points.sort(key=lambda p: (p["type"], p.get("node", ""), p.get("at", {}).get("edge", ""), p["name"]))
    for i, p in enumerate(out_points):
        p["id"] = f"p{i:04d}"

    minx, miny, maxx, maxy = poly.bounds
    return {
        "format": SCENARIO_FORMAT,
        "version": SCENARIO_VERSION,
        "meta": {
            "id": "downtown-dallas",
            "name": "Downtown Dallas",
            "source": "osm",
            "units": {"length": "m", "speed": "m/s", "time": "s"},
            "origin": {"lat": area.ORIGIN_LAT, "lon": area.ORIGIN_LON},
            "bounds": {
                "minX": round(minx, 2),
                "minY": round(miny, 2),
                "maxX": round(maxx, 2),
                "maxY": round(maxy, 2),
            },
            "attribution": ATTRIBUTION,
            "pulledAt": meta.get("pulledAt"),
        },
        "nodes": nodes,
        "edges": edges,
        "points": out_points,
        "scenery": scenery,
    }


CONTROL_LABEL = {
    "signal": "Traffic signal",
    "signalProtectedLeft": "Signal with protected left",
    "allStop": "All-way stop",
    "roundabout": "Roundabout",
    "yield": "Yield",
    "none": "Uncontrolled",
}


# ==========================================================================
# Option catalog (PRD section 7.3)
# ==========================================================================
#
# "Current layout" plus up to three alternatives per unlocked element, with a
# deterministic rotation so neighbouring sections tend to offer different
# menus. Ported from `edge_options` / `node_options` in
# `tools/reference/make_sample.py`; the rules and labels are the PRD's, the
# eligibility gates below marked **downtown** are extra.


def lanes_of(n: int, kind: str = "car"):
    return [{"type": kind} for _ in range(n)]


def car_count(lanes) -> int:
    return sum(1 for l in lanes if l["type"] == "car")


def pick3(key: str, cands):
    """
    Up to three candidates, rotated by a hash of the element id.

    md5 of the id rather than `hash()`, which is salted per process: the same
    scenario must come out of two runs byte-identical.
    """
    if len(cands) <= 3:
        return cands
    k = int(hashlib.md5(key.encode()).hexdigest(), 16) % len(cands)
    rot = cands[k:] + cands[:k]
    return rot[:3]


def replace_rightmost_car(lanes, new_type):
    """Turns the kerbside car lane into a bike or transit lane."""
    out = [dict(l) for l in lanes]
    for i in range(len(out) - 1, -1, -1):
        if out[i]["type"] == "car":
            out[i] = {"type": new_type}
            return out
    return out


def left_turn_exists(w: Work, sid, nid, classes) -> bool:
    """
    Whether some approach-to-exit pair at `nid` is plausibly a left turn.

    **downtown.** The PRD offers `leftTurnLane` wherever a direction "ends at
    an intersection", and downtown has plenty of T junctions and one-way
    pairs where no left turn exists. Offering "add a left-turn lane" there is
    a nonsense menu item: the new lane compiles, but it behaves as an
    ordinary lane because there is no left turn to pin it to.

    This used to be a *correctness* gate, not a UX one -- an unsatisfiable
    pin left the lane with no connector at all and failed validation. That is
    fixed (`web/src/compile/movements.ts`, `assignTurns` now discards a pin
    nothing can satisfy), which is what let the sweep's `leftTurnLane`
    blocklist go from 21 entries to zero. The gate stays for the menu's sake,
    so it can be loosened freely now without risking a stranded lane.

    The angle is measured on the centerline, 20 m back from the node, so it
    is an estimate -- the compile step measures the lane polyline, which is
    offset and trimmed. The band is deliberately wide (`turnOf` calls 35 to
    150 degrees a turn); this only decides whether to *offer* the option.
    """
    sec = w.sections[sid]
    ax, ay = tangent_at(sec, nid)
    arrive = math.degrees(math.atan2(-ay, -ax))
    for other in w.section_ids_at(nid):
        if other == sid:
            continue
        osec = w.sections[other]
        if not flows_away(osec, nid):
            continue
        bx, by = tangent_at(osec, nid)
        d = ((math.degrees(math.atan2(by, bx)) - arrive + 540.0) % 360.0) - 180.0
        if 30.0 < d < 155.0:
            return True
    return False


def flows_away(sec, nid) -> bool:
    """True if traffic can leave `nid` along `sec` (the mirror of `flows_into`)."""
    if sec["a"] == nid:
        return sec["fwd"]
    if sec["b"] == nid:
        return sec["bwd"]
    return False


def load_blocklist(path: Path, log_fn):
    """
    `{element id -> {option kinds}}` from `option-blocklist.json`.

    Generated, not hand-written: whether an option strands a lane can only be
    answered by compiling it, which happens in
    `npx tsx tools/option-sweep.ts --write`. So the pipeline is import ->
    sweep -> import, and a missing file just means no options are dropped.

    Entries carry the element's OSM ids. A mismatch means the pull changed
    and the positional scenario ids moved, so the entry is *ignored* -- the
    file is a cache that can be regenerated, not a hand fix worth crashing
    over.
    """
    if not path.exists():
        return {}, {"entries": 0, "stale": 0}
    data = json.loads(path.read_text())
    out = defaultdict(set)
    for ent in data.get("entries", []):
        out[ent["element"]].add((ent["drop"], tuple(str(x) for x in ent.get("osmIds", []))))
    return out, {"entries": sum(len(v) for v in out.values()), "stale": 0}


def blocked_kinds(blocklist, element_id, osm_ids, stats):
    """The option kinds to drop for this element, after the OSM-id check."""
    out = set()
    for kind, want in blocklist.get(element_id, ()):
        if want and want != tuple(str(x) for x in osm_ids):
            stats["stale"] += 1
            continue
        out.add(kind)
    return out


def edge_options(w: Work, sid, eid, rc, forward, backward, kinds, classes, blocklist=None, bstats=None):
    """`(options, locked)` for one edge."""
    current = {
        "id": f"{eid}/current",
        "label": "As built",
        "kind": "current",
        "forward": forward,
        "backward": backward,
    }
    if rc == "ramp":
        # Section 7.3: ramp edges are locked. Their lane count is set by the
        # freeway they serve, not by downtown.
        return [current], True

    sec = w.sections[sid]
    cf, cb = car_count(forward), car_count(backward)
    two_way = cf > 0 and cb > 0
    end_kinds = (kinds[sec["a"]], kinds[sec["b"]])
    cands = []

    if max(cf, cb) < 4:
        cands.append(
            {
                "kind": "widen",
                "label": "Add a lane",
                "forward": forward + lanes_of(1) if cf else forward,
                "backward": backward + lanes_of(1) if cb else backward,
            }
        )
    if (two_way and cf >= 2 and cb >= 2) or (not two_way and max(cf, cb) >= 3):
        cands.append(
            {
                "kind": "roadDiet",
                "label": "Remove a lane",
                "forward": forward[:-1] if cf >= 2 else forward,
                "backward": backward[:-1] if cb >= 2 else backward,
            }
        )

    def bike(lanes):
        if not lanes:
            return lanes
        if car_count(lanes) >= 2:
            return replace_rightmost_car(lanes, "bike")
        return lanes + lanes_of(1, "bike")

    if not any(l["type"] == "bike" for l in forward + backward):
        # **downtown.** No point offering a bike lane where the import already
        # found one tagged; on a one-lane street the option would only add a
        # second one.
        cands.append(
            {"kind": "bikeLane", "label": "Protected bike lane", "forward": bike(forward), "backward": bike(backward)}
        )
    if cf >= 2 or cb >= 2:
        cands.append(
            {
                "kind": "transitLane",
                "label": "Bus/transit lane",
                "forward": replace_rightmost_car(forward, "transit") if cf >= 2 else forward,
                "backward": replace_rightmost_car(backward, "transit") if cb >= 2 else backward,
            }
        )
    if not two_way and max(cf, cb) >= 2 and rc != "frontage" and reverse_direction_connects(w, sid, kinds):
        n = max(cf, cb)
        cands.append(
            {
                "kind": "twoWay",
                "label": "Convert to two-way",
                "forward": lanes_of((n + 1) // 2),
                "backward": lanes_of(n // 2),
            }
        )
    if two_way and rc != "frontage":
        cands.append(
            {"kind": "oneWay", "label": "Convert to one-way", "forward": lanes_of(cf + cb), "backward": []}
        )

    # Section 7.3: the lane is added at index 0, the left of the direction of
    # travel, which for `forward` is the `to` end and for `backward` the
    # `from` end.
    lt_f = cf > 0 and kinds[sec["b"]] == "intersection" and left_turn_exists(w, sid, sec["b"], classes)
    lt_b = cb > 0 and kinds[sec["a"]] == "intersection" and left_turn_exists(w, sid, sec["a"], classes)
    if lt_f or lt_b:
        cands.append(
            {
                "kind": "leftTurnLane",
                "label": "Add left-turn lane",
                "forward": ([{"type": "car", "turns": ["left"]}] + forward) if lt_f else forward,
                "backward": ([{"type": "car", "turns": ["left"]}] + backward) if lt_b else backward,
            }
        )
    if rc in ("tertiary", "residential") and "boundary" not in end_kinds and not carfree_would_strand(w, sid, kinds):
        cands.append({"kind": "carFree", "label": "Car-free street", "forward": [], "backward": []})

    if blocklist:
        drop = blocked_kinds(blocklist, eid, sec["osm"], bstats)
        cands = [c for c in cands if c["kind"] not in drop]

    opts = [current]
    for c in pick3(eid, cands):
        opts.append({"id": f"{eid}/{c['kind']}", **c})
    return opts, False


def reverse_direction_connects(w: Work, sid, kinds) -> bool:
    """
    **downtown.** Whether the new direction `twoWay` would create has anything
    to join at both ends.

    On the test grid every block has four ways out, so a one-way turned
    two-way always works. In a one-way grid it often does not: the new
    direction leaves a junction where nothing is going its way and arrives at
    one it cannot leave, and every lane of it is a dead end. 19 of downtown's
    177 `twoWay` candidates were like that.
    """
    sec = w.sections[sid]
    # The section runs a -> b (one-way; `orient_oneways` guarantees it), so
    # the new direction runs b -> a: it needs a feeder at b and an exit at a.
    for nid, want_in in ((sec["b"], True), (sec["a"], False)):
        if kinds[nid] in ("boundary", "rampEnd"):
            continue
        others = [s for s in w.section_ids_at(nid) if s != sid]
        test = flows_into if want_in else flows_away
        if not any(test(w.sections[s], nid) for s in others):
            return False
    return True


def carfree_would_strand(w: Work, sid, kinds) -> bool:
    """
    **downtown.** True if closing this street to cars would leave a junction
    at either end with no way in or no way out.

    The PRD only bars `carFree` from edges that touch the boundary, which is
    enough on the test grid, where every block has four ways out. Downtown
    has streets that are the only approach to a junction, and closing one of
    those strands every lane beyond it -- the same failure the import's own
    validation refuses to write.
    """
    sec = w.sections[sid]
    for nid in (sec["a"], sec["b"]):
        if kinds[nid] in ("boundary", "rampEnd"):
            continue
        ins = [s for s in w.section_ids_at(nid) if s != sid and flows_into(w.sections[s], nid)]
        outs = [s for s in w.section_ids_at(nid) if s != sid and flows_away(w.sections[s], nid)]
        if not ins or not outs:
            return True
    return False


def node_options(
    w: Work, nid, out_id, eid_of, kind, control, params, classes, lanes_by_sid, blocklist=None, bstats=None
):
    """
    `(options, locked)` for one node.

    `nid` is the intermediate id (what `Work` is keyed by), `out_id` the
    scenario id the option ids are built from.
    """
    current = {
        "id": f"{out_id}/current",
        "label": CONTROL_LABEL.get(control, control),
        "control": control,
        "params": (
            {"majorEdges": [eid_of[e] for e in params["majorEdges"]]} if "majorEdges" in params else dict(params)
        ),
    }
    sids = w.section_ids_at(nid)
    if kind != "intersection" or len(sids) <= 2:
        # Boundary, rampEnd, merge and diverge have no intersection to
        # re-control (section 7.2 `Node.locked`), and neither does a degree-2
        # node, which is only an `intersection` because the format has no
        # other kind for it.
        return [current], True

    max_dir = 0
    for s in sids:
        f, b, _ = lanes_by_sid[s]
        max_dir = max(max_dir, car_count(f), car_count(b))
    has_frontage = any(classes[s] == "frontage" for s in sids)
    ranks = sorted({CLASS_RANK[classes[s]] for s in sids}, reverse=True)

    elig = [
        {"control": "signal", "label": "Traffic signal", "params": {}},
        {"control": "signalProtectedLeft", "label": "Signal with protected left turns", "params": {}},
    ]
    if max_dir <= 2:
        elig.append({"control": "allStop", "label": "All-way stop", "params": {}})
    if not has_frontage and max_dir <= 2 and len(sids) <= 4:
        elig.append({"control": "roundabout", "label": "Roundabout", "params": {"radius": ROUNDABOUT_RADIUS}})
    if len(ranks) > 1:
        major = sorted(eid_of[s] for s in sids if CLASS_RANK[classes[s]] == ranks[0])
        elig.append({"control": "yield", "label": "Stop signs on side street", "params": {"majorEdges": major}})

    alts = [o for o in elig if o["control"] != control]
    if blocklist:
        drop = blocked_kinds(blocklist, out_id, w.nodes[nid]["osm"], bstats)
        alts = [o for o in alts if o["control"] not in drop]
    opts = [current]
    for o in pick3(out_id, alts):
        opts.append({"id": f"{out_id}/{o['control']}", **o})
    return opts, False


# ==========================================================================
# Driver
# ==========================================================================


def main() -> int:
    ap = argparse.ArgumentParser(description="cache -> FlowState scenario")
    ap.add_argument("-o", "--out", default=str(DEFAULT_OUT), help="output scenario path")
    ap.add_argument(
        "--overrides", default=str(OVERRIDES), help="hand fixes to apply last (section 11 step 12)"
    )
    ap.add_argument(
        "--blocklist",
        default=str(BLOCKLIST),
        help="generated list of options that strand a lane (npx tsx tools/option-sweep.ts --write)",
    )
    ap.add_argument("--no-overrides", action="store_true", help="skip overrides.json (to see the raw import)")
    ap.add_argument(
        "--allow-invalid",
        action="store_true",
        help="write the scenario even if validation fails (it normally goes to <out>.invalid.json)",
    )
    args = ap.parse_args()

    import osmnx as ox
    from shapely.geometry import Polygon as SPolygon

    g, meta = load_cache(ox)
    to_local = area.local_transformer()
    poly = SPolygon([to_local(lon, lat) for lon, lat in area.area_polygon().exterior.coords])

    log(f"graph           {g.number_of_nodes()} nodes, {g.number_of_edges()} directed edges")

    signals = find_signal_nodes(g, to_local)
    log(f"signalled nodes {len(signals)}  (tagged, plus anything within {SIGNAL_SNAP_M:.0f} m)")

    w = build_work(g, to_local, signals)
    log(f"folded          {len(w.nodes)} nodes, {len(w.sections)} sections")

    fused_distance, fused_crossing, fused_signal_pair, iterations = consolidate(w)
    w.prune_orphans()
    log(
        f"consolidated    {fused_distance + fused_crossing + fused_signal_pair} nodes fused "
        f"over {iterations} pass{'es' if iterations != 1 else ''} "
        f"({fused_distance} distance, {fused_crossing} shared crossing, "
        f"{fused_signal_pair} signalled pair)"
    )

    cstats = clip(w, poly)
    log(f"clipped         {cstats['clipped']} crossings cut, {cstats['dropped']} sections dropped")

    # Classification has to run before chains are dissolved (the dissolve
    # refuses to join two different classes) and again after, because
    # dissolving changes which sections exist.
    classes = {sid: base_class(w.sections[sid]) for sid in w.sections}
    joined = dissolve_chains(w, base_class)
    log(f"dissolved       {joined} mid-block chain nodes")
    w.prune_orphans()

    classes = {sid: base_class(w.sections[sid]) for sid in sorted(w.sections)}
    mains = load_mainlines(to_local)
    promoted = classify_frontage(w, mains, classes)
    log(f"frontage        {promoted} sections promoted (<= {FRONTAGE_MAX_DIST_M:.0f} m, parallel)")

    flipped = orient_oneways(w)
    log(f"oriented        {flipped} one-way sections turned to run from -> to")

    kinds, branches = {}, {}
    for nid in sorted(w.nodes):
        kind, branch = node_kind_and_branch(w, nid, classes)
        kinds[nid] = kind
        if branch:
            branches[nid] = branch
    log("node kinds      " + ", ".join(f"{k} {v}" for k, v in sorted(Counter(kinds.values()).items())))

    osm_node_to_nid = {}
    for nid in sorted(w.nodes):
        for o in w.nodes[nid]["osm"]:
            osm_node_to_nid[o] = nid
    osm_way_to_sids = defaultdict(set)
    for sid in sorted(w.sections):
        for o in w.sections[sid]["osm"]:
            osm_way_to_sids[o].add(sid)
    restrictions, rstats = build_restrictions(w, osm_node_to_nid, osm_way_to_sids)
    log(
        f"restrictions    {rstats['used']} used; dropped: "
        + ", ".join(f"{k} {v}" for k, v in sorted(rstats.items()) if k != "used")
    )

    points = []
    for nid in sorted(w.nodes):
        if kinds[nid] in ("boundary", "rampEnd"):
            points += boundary_points(w, nid, kinds[nid], node_name(w, nid, w.section_ids_at(nid)), None)
    parking, pstats = parking_points(w, to_local, poly, None)
    points += parking
    log(
        f"points          {len(points)} total "
        f"({sum(1 for p in points if p['type'] == 'parking')} parking, "
        f"capacity tagged {pstats['capacity_tagged']} / estimated {pstats['capacity_estimated']})"
    )

    scenery = build_scenery(to_local, poly)
    log(
        f"scenery         {len(scenery['freeways'])} freeway pieces, "
        f"{len(scenery['buildings'])} buildings, {len(scenery['parks'])} parks"
    )

    blocklist, bstats = load_blocklist(Path(args.blocklist), log)
    scenario = emit(
        w, classes, kinds, branches, restrictions, points, scenery, poly, meta, blocklist, bstats
    )
    log(
        f"blocklist       {bstats['entries']} option(s) dropped"
        + (f", {bstats['stale']} stale (re-run the sweep)" if bstats["stale"] else "")
    )

    # Section 11 step 12: hand fixes go on last, so a re-import never loses them.
    if args.no_overrides:
        log("overrides       skipped (--no-overrides)")
    else:
        ov = load_overrides(Path(args.overrides))
        if not ov:
            log(f"overrides       none ({Path(args.overrides).name} not present)")
        else:
            ostats = apply_overrides(scenario, ov)
            log(
                "overrides       "
                + ", ".join(f"{k} {v}" for k, v in sorted(ostats.items()) if v)
                + f"  ({len(scenario['nodes'])} nodes, {len(scenario['edges'])} edges left)"
            )

    # Section 11 step 13: validate *before* writing, so a scenario that cannot
    # be driven never lands in data/ for the app to load.
    errors = validate(scenario)
    for code, where, msg in errors[:40]:
        log(f"  error [{code}] {where}: {msg}")
    if len(errors) > 40:
        log(f"  ... and {len(errors) - 40} more")

    out = Path(args.out)
    if errors and not args.allow_invalid:
        bad = out.with_suffix(".invalid.json")
        bad.parent.mkdir(parents=True, exist_ok=True)
        bad.write_text(json.dumps(scenario, indent=1) + "\n")
        log(
            f"\nREFUSED to write: {len(errors)} validation error(s). "
            f"Wrote {bad.name} instead so you can look at it. "
            "Fix them in overrides.json, or pass --allow-invalid."
        )
        return 1
    if errors:
        log(f"\nvalidation      {len(errors)} error(s), written anyway (--allow-invalid)")
    else:
        log("validation      clean")

    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(scenario, indent=1) + "\n")
    log(
        f"\nwrote {out.relative_to(REPO) if out.is_relative_to(REPO) else out}  "
        f"{len(scenario['nodes'])} nodes, {len(scenario['edges'])} edges, "
        f"{len(scenario['points'])} points, {out.stat().st_size // 1024} KB"
    )
    log("class breakdown " + ", ".join(f"{k} {v}" for k, v in sorted(Counter(classes.values()).items())))
    est_lanes = sum(1 for e in scenario["edges"] if e["estimated"]["lanes"])
    est_speed = sum(1 for e in scenario["edges"] if e["estimated"]["speedLimit"])
    log(f"estimated       lanes on {est_lanes}/{len(scenario['edges'])} edges, speed on {est_speed}")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except OverrideError as exc:
        log(f"\noverrides.json is out of date:\n  {exc}")
        sys.exit(2)
