#!/usr/bin/env python3
"""
Step 1 of the downtown import: pull the raw OSM data for the study area and
cache it on disk. **This script does not write anything into `data/`** -- it
only fetches. The conversion to a FlowState scenario is `import_osm.py`, which
reads this cache. Splitting them means the converter can be rewritten and
re-run dozens of times without re-hitting Overpass.

Covers PRD §11 step 2 (pull) and nothing else. Simplify, consolidate, clip,
classify and the rest happen in the converter.

Everything lands in `tools/import/cache/` (gitignored):

    drive.graphml        the drivable road graph, unsimplified
    drive-simple.graphml the same graph with OSMnx's simplification applied
    buildings.geojson    building footprints (for scenery + parking capacity)
    parking.geojson      amenity=parking
    parks.geojson        leisure=park and friends
    freeways.geojson     motorway mainlines -- scenery, and the reference the
                         frontage-road rule measures against
    restrictions.json    type=restriction relations, raw Overpass JSON
    meta.json            what was pulled, when, from which endpoint

Usage:
    tools/import/.venv/bin/python tools/import/pull_osm.py [--force]

`--force` re-fetches even if the cache is already populated.
"""

from __future__ import annotations

import argparse
import json
import math
import sys
import time
from pathlib import Path

import area

HERE = Path(__file__).resolve().parent
CACHE = HERE / "cache"

# OSMnx defaults to overpass-api.de, which in this environment answers 406 to
# any request without a User-Agent and 502 ("at capacity") with one. This
# mirror answers normally. Override with FLOWSTATE_OVERPASS if it goes down --
# the public mirror list is at
# https://wiki.openstreetmap.org/wiki/Overpass_API#Public_Overpass_API_instances
DEFAULT_OVERPASS = "https://overpass.private.coffee/api"

# The restriction query goes to its own endpoint list, tried in order, because
# the two servers fail in opposite ways and between them one always works:
#
#   overpass-api.de        refuses the big graph query ("at capacity"), but
#                          answers the small relation query in seconds.
#   overpass.private.coffee  serves the graph query fine, but 504s on the
#                          relation query.
#
# Whichever answers first wins. A User-Agent is mandatory on the main
# instance -- without one it returns 406 rather than anything informative.
RESTRICTION_ENDPOINTS = (
    "https://overpass-api.de/api",
    "https://overpass.private.coffee/api",
)

# PRD §11 step 2: every drivable classification *including* motorway_link (the
# ramps are part of the sim) but **excluding motorway** -- freeway mainlines are
# scenery, not simulated road. `*_link` is kept throughout because that is what
# ramps, slip roads and the U-turn links between frontage roads are tagged as.
#
# This is a **positive whitelist, and it has to stay one.** The obvious way to
# write "drivable except motorway" is the negative form OSMnx itself ships
# (`["highway"!~"motorway|footway|path|..."]`), but a negated regex makes
# Overpass scan every way in the bounding box before filtering, and over this
# area that read-timed-out at 300 s against the mirror. The positive form hits
# the tag index instead and returns the same 629 ways in under two minutes.
DRIVE_FILTER = (
    '["highway"~"^(motorway_link|trunk|trunk_link|primary|primary_link|'
    'secondary|secondary_link|tertiary|tertiary_link|residential|'
    'unclassified|living_street)$"]'
    '["area"!~"yes"]'
    '["motor_vehicle"!~"no"]["motorcar"!~"no"]'
)

# The motorway mainlines are excluded from the *drivable* pull (PRD §11 step 2
# sends them to scenery, they are not simulated road) but they still have to be
# fetched, for two reasons: `scenery.freeways` is part of the scenario format
# (PRD §7.2), and the mainline centreline is the reference the frontage-road
# rule measures against -- downtown Dallas tags no road `frontage_road=yes`, so
# Canton St and Cadiz St can only be recognised as frontage by being one-way and
# running parallel and close to I-30.
#
# Pulled from a *buffered* polygon so the mainline runs past the study area on
# both sides. Without the overhang, a frontage edge near the east or west
# boundary would have no mainline alongside it to be parallel to, and would be
# misclassified as an ordinary street.
FREEWAY_BUFFER_DEG = 0.004  # ~400 m

FEATURE_TAGS = {
    "buildings": {"building": True},
    "parking": {"amenity": "parking"},
    "parks": {"leisure": ["park", "garden"], "landuse": ["grass", "recreation_ground"]},
}


def configure(endpoint: str) -> "object":
    import osmnx as ox

    ox.settings.overpass_url = endpoint
    # The mirror is not the main instance, so OSMnx's built-in politeness delay
    # tuned for overpass-api.de does not apply. Keep a modest delay anyway --
    # this is someone's donated server.
    ox.settings.overpass_rate_limit = False
    ox.settings.requests_timeout = 600
    ox.settings.use_cache = True
    ox.settings.cache_folder = str(CACHE / "osmnx")
    # Keep every tag. The scenario format carries raw `tags` through (PRD §7),
    # and lane/control/restriction parsing needs tags OSMnx would otherwise drop.
    ox.settings.useful_tags_way = sorted(
        set(ox.settings.useful_tags_way)
        | {
            "lanes",
            "lanes:forward",
            "lanes:backward",
            "lanes:both_ways",
            "oneway",
            "oneway:bicycle",
            "turn:lanes",
            "turn:lanes:forward",
            "turn:lanes:backward",
            "cycleway",
            "cycleway:left",
            "cycleway:right",
            "cycleway:both",
            "busway",
            "busway:left",
            "busway:right",
            "maxspeed",
            "name",
            "highway",
            "bridge",
            "tunnel",
            "layer",
            "frontage_road",
            "junction",
            "surface",
            "access",
            "width",
            "parking:lane:left",
            "parking:lane:right",
        }
    )
    ox.settings.useful_tags_node = sorted(
        set(ox.settings.useful_tags_node)
        | {"highway", "stop", "traffic_signals", "direction", "crossing"}
    )
    return ox


def _clean_tag(v):
    """One OSM tag value, ready for GeoJSON: a string, or None if absent."""
    if v is None:
        return None
    if isinstance(v, float) and math.isnan(v):
        return None
    text = str(v)
    return None if text.strip().lower() in ("", "nan", "none") else text


def pull_graph(ox, poly, simplify: bool):
    return ox.graph_from_polygon(
        poly,
        custom_filter=DRIVE_FILTER,
        simplify=simplify,
        # `truncate_by_edge` keeps an edge whose far node is just outside the
        # polygon, so streets reach the boundary instead of stopping short of
        # it. The converter cuts them at the polygon and puts a `boundary` node
        # there (PRD §11 step 5) -- it needs the overshoot to cut against.
        truncate_by_edge=True,
        # Keep disconnected components. Dropping them is OSMnx's default and it
        # would silently delete the ramp stubs, which only connect to the rest
        # of the network through the freeway we excluded.
        retain_all=True,
    )


def pull_restrictions(endpoints: tuple[str, ...]) -> dict:
    """
    Turn restrictions (PRD §11 step 9) are OSM **relations**, and OSMnx returns
    only nodes and ways -- so this one goes straight to Overpass.

    `out body` alone, deliberately: it already lists each relation's members
    with their `ref` way/node IDs, which is everything the converter needs to
    resolve from/via/to against the graph it has. The obvious-looking `>>;`
    recursion to also fetch those members' geometry read-timed-out at 300 s
    and buys nothing -- the geometry is already in the drive graph.
    """
    import requests

    query = f"""
    [out:json][timeout:180];
    relation({area.SOUTH},{area.WEST},{area.NORTH},{area.EAST})["type"="restriction"];
    out body;
    """
    errors = []
    for endpoint in endpoints:
        try:
            resp = requests.post(
                f"{endpoint}/interpreter",
                data={"data": query},
                headers={"User-Agent": "FlowState/0.1 (CS 4366 class project)"},
                timeout=240,
            )
            resp.raise_for_status()
            data = resp.json()
            print(f"  via {endpoint}", flush=True)
            return data
        except Exception as exc:  # noqa: BLE001 - try the next endpoint
            print(f"  {endpoint} failed: {exc}", flush=True)
            errors.append(f"{endpoint}: {exc}")
    raise RuntimeError("all restriction endpoints failed -- " + "; ".join(errors))


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--force", action="store_true", help="re-fetch even if cached")
    ap.add_argument("--endpoint", default=DEFAULT_OVERPASS, help="Overpass API base URL")
    ap.add_argument(
        "--raw",
        action="store_true",
        help="also pull the unsimplified graph (doubles the Overpass work; "
        "only useful for inspecting how much simplification collapsed)",
    )
    args = ap.parse_args()

    CACHE.mkdir(parents=True, exist_ok=True)
    ox = configure(args.endpoint)
    poly = area.area_polygon()

    print(f"area: {area.SOUTH},{area.WEST} .. {area.NORTH},{area.EAST}")
    print(f"endpoint: {args.endpoint}")

    meta: dict[str, object] = {
        "pulledAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "endpoint": args.endpoint,
        "area": {
            "north": area.NORTH,
            "south": area.SOUTH,
            "west": area.WEST,
            "east": area.EAST,
        },
        "origin": {"lon": area.ORIGIN_LON, "lat": area.ORIGIN_LAT},
        "driveFilter": DRIVE_FILTER,
    }

    raw_path = CACHE / "drive.graphml"
    simple_path = CACHE / "drive-simple.graphml"
    # The unsimplified graph is opt-in. It is a second full Overpass round trip
    # for data the converter never reads -- it only answers "how much did
    # simplification collapse?" -- and on a slow mirror it is the difference
    # between the pull finishing and the pull timing out.
    if args.raw and (args.force or not raw_path.exists()):
        print("pulling drivable graph (unsimplified)...", flush=True)
        g_raw = pull_graph(ox, poly, simplify=False)
        ox.save_graphml(g_raw, raw_path)
        print(f"  {g_raw.number_of_nodes()} nodes, {g_raw.number_of_edges()} edges", flush=True)
        meta["raw"] = {"nodes": g_raw.number_of_nodes(), "edges": g_raw.number_of_edges()}
    elif args.raw:
        print(f"{raw_path.name} cached; skipping (use --force to re-fetch)")

    if args.force or not simple_path.exists():
        print("pulling drivable graph (simplified)...", flush=True)
        g = pull_graph(ox, poly, simplify=True)
        ox.save_graphml(g, simple_path)
        print(f"  {g.number_of_nodes()} nodes, {g.number_of_edges()} edges")
        meta["simplified"] = {"nodes": g.number_of_nodes(), "edges": g.number_of_edges()}
    else:
        print(f"{simple_path.name} cached; skipping")

    for name, tags in FEATURE_TAGS.items():
        out = CACHE / f"{name}.geojson"
        if not args.force and out.exists():
            print(f"{out.name} cached; skipping")
            continue
        print(f"pulling {name}...")
        try:
            gdf = ox.features_from_polygon(poly, tags=tags)
        except Exception as exc:  # noqa: BLE001 - a missing layer must not abort the pull
            print(f"  !! {name} failed: {exc}")
            meta[name] = {"error": str(exc)}
            continue
        # GeoJSON cannot hold list-valued columns, which OSM multi-values
        # produce; stringify everything that is not geometry.
        #
        # `str(v)` alone is a trap. A GeoDataFrame is dense -- every feature
        # carries every column seen anywhere in the layer -- so an absent tag
        # is float NaN, and str(NaN) is the *string* "nan", which is truthy.
        # That silently reported `capacity` on 129/129 parking features when
        # the real number is 2. Missing stays missing.
        keep = gdf.copy()
        for col in keep.columns:
            if col != "geometry":
                keep[col] = keep[col].map(_clean_tag)
        keep.to_file(out, driver="GeoJSON")
        print(f"  {len(gdf)} features")
        meta[name] = {"features": len(gdf)}

    fw_path = CACHE / "freeways.geojson"
    if args.force or not fw_path.exists():
        print("pulling freeway mainlines (scenery)...", flush=True)
        try:
            fw = ox.features_from_polygon(
                poly.buffer(FREEWAY_BUFFER_DEG),
                tags={"highway": ["motorway", "motorway_link"]},
            )
            # Keep the linework only; motorway areas and junction nodes are noise
            # for both a scenery ribbon and a parallel-distance test.
            fw = fw[fw.geometry.geom_type.isin(["LineString", "MultiLineString"])]
            keep = fw.copy()
            for col in keep.columns:
                if col != "geometry":
                    keep[col] = keep[col].map(_clean_tag)
            keep.to_file(fw_path, driver="GeoJSON")
            mains = int((keep.get("highway") == "motorway").sum()) if "highway" in keep else 0
            print(f"  {len(keep)} ways ({mains} mainline)", flush=True)
            meta["freeways"] = {"ways": len(keep), "mainline": mains}
        except Exception as exc:  # noqa: BLE001
            print(f"  !! freeways failed: {exc}", flush=True)
            meta["freeways"] = {"error": str(exc)}
    else:
        print(f"{fw_path.name} cached; skipping")

    rest_path = CACHE / "restrictions.json"
    if args.force or not rest_path.exists():
        print("pulling turn restriction relations...", flush=True)
        try:
            data = pull_restrictions(RESTRICTION_ENDPOINTS)
            rest_path.write_text(json.dumps(data))
            rels = [e for e in data.get("elements", []) if e.get("type") == "relation"]
            print(f"  {len(rels)} restriction relations")
            meta["restrictions"] = {"relations": len(rels)}
        except Exception as exc:  # noqa: BLE001
            print(f"  !! restrictions failed: {exc}")
            meta["restrictions"] = {"error": str(exc)}
    else:
        print(f"{rest_path.name} cached; skipping")

    (CACHE / "meta.json").write_text(json.dumps(meta, indent=2) + "\n")
    print(f"\ncache: {CACHE}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
