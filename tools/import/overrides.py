"""
Hand fixes, applied to the finished scenario (PRD section 11 step 12).

Every correction that cannot be derived from OSM lives in `overrides.json`,
and this module is the only thing that reads it. It runs **last**, on the
emitted scenario dict, so re-running the import never loses hand cleanup --
which is the whole point of the file.

Why ids, and why the osm guard
------------------------------
Overrides are keyed by scenario id (`e0021`), because that is what the
validator, the compiled network and the browser all report. Those ids are
positional: `emit` numbers nodes and edges in sorted intermediate-id order,
so they are stable for a given cache but a re-pull that adds one way can
shift every id after it.

So every entry also carries the `osmWayIds` / `osmIds` of what it meant, and
applying checks them. If the data moves under us the import **fails loudly**
instead of quietly flipping the wrong street one-way.
"""

from __future__ import annotations

import json
from pathlib import Path

__all__ = ["OverrideError", "load_overrides", "apply_overrides"]

EDGE_OPS = {"oneway", "lanes", "speedLimit", "roadClass", "locked", "name", "why", "osmWayIds"}
NODE_OPS = {"control", "params", "locked", "name", "restrictions", "why", "osmIds"}


class OverrideError(Exception):
    """A broken override. Always fatal: a silent miss is worse than a crash."""


def load_overrides(path: Path) -> dict:
    if not path.exists():
        return {}
    data = json.loads(path.read_text())
    if not isinstance(data, dict):
        raise OverrideError(f"{path.name}: top level must be an object")
    unknown = set(data) - {"note", "edges", "deleteEdges", "nodes", "addPoints"}
    if unknown:
        raise OverrideError(f"{path.name}: unknown top-level keys {sorted(unknown)}")
    return data


def _check_osm(what: str, eid: str, want, got) -> None:
    if want is None:
        return
    if [str(x) for x in want] != [str(x) for x in got]:
        raise OverrideError(
            f"{what} {eid}: override expects OSM ids {want} but the element has {got}. "
            "The cache changed and the ids shifted -- re-check this override against "
            "the new scenario before editing the id."
        )


def _reverse_edge(e: dict, points: list) -> None:
    """
    Flips an edge end for end, keeping traffic flowing the same way.

    Used by `oneway: "backward"`: the scenario convention is that a one-way
    street keeps its lanes in `forward` and leaves `backward` empty, so the
    only way to keep the backward direction is to turn the edge around.
    """
    e["from"], e["to"] = e["to"], e["from"]
    e["centerline"] = list(reversed(e["centerline"]))
    if e.get("elevation"):
        e["elevation"] = list(reversed(e["elevation"]))
    for o in e["options"]:
        # Each list is already ordered left-to-right *for its own direction*
        # of travel, and that direction is unchanged -- so the lists swap
        # whole, with no inner reversal.
        o["forward"], o["backward"] = o["backward"], o["forward"]
    for p in points:
        at = p.get("at")
        if at and at["edge"] == e["id"]:
            at["t"] = round(1.0 - at["t"], 6)


def _cars(lanes) -> int:
    return sum(1 for l in lanes if l["type"] == "car")


def _set_oneway(e: dict, keep: str, points: list) -> None:
    """
    Makes an edge one-way, and repairs the option catalog around that.

    The catalog was generated from the lanes OSM gave, so dropping a
    direction invalidates some of it. `widen`, `roadDiet`, `bikeLane` and the
    rest survive the change -- each was built by editing both lane lists, so
    the surviving list is still the right answer for the surviving direction
    -- but `twoWay` and `oneWay` are about the direction itself and no longer
    mean anything, and anything left with no car lane at all is not an
    option, it is a closed street. Those go.
    """
    if keep not in ("forward", "backward"):
        raise OverrideError(f"edge {e['id']}: oneway must be 'forward' or 'backward', got {keep!r}")
    if keep == "backward":
        _reverse_edge(e, points)
    for o in e["options"]:
        o["backward"] = []
    e["options"] = [
        o
        for o in e["options"]
        if o["kind"] in ("current", "carFree") or (o["kind"] not in ("twoWay", "oneWay") and _cars(o["forward"]))
    ]
    if not any(o["id"] == e["selected"] for o in e["options"]):
        raise OverrideError(f"edge {e['id']}: the selected option was pruned by `oneway`")


def _set_lanes(e: dict, spec: dict) -> None:
    """Rewrites car-lane counts, keeping any bike/transit lanes the import found."""
    for side in ("forward", "backward"):
        if side not in spec:
            continue
        want = int(spec[side])
        for o in e["options"]:
            other = [l for l in o[side] if l["type"] != "car"]
            o[side] = [{"type": "car"} for _ in range(want)] + other


def apply_overrides(scenario: dict, ov: dict) -> dict:
    """
    Applies `ov` to `scenario` in place and returns a stats dict.

    Order matters: edits first, then deletions, then additions. Deleting last
    among the edits means an override can still name an edge it is about to
    remove something from, and cleaning up references after the deletion is
    what keeps the file internally consistent.
    """
    stats = {"edges": 0, "nodes": 0, "deleted": 0, "points": 0, "orphans": 0, "dangling": 0}
    edges = {e["id"]: e for e in scenario["edges"]}
    nodes = {n["id"]: n for n in scenario["nodes"]}

    for eid, spec in sorted(ov.get("edges", {}).items()):
        e = edges.get(eid)
        if e is None:
            raise OverrideError(f"edge {eid}: no such edge in the scenario")
        unknown = set(spec) - EDGE_OPS
        if unknown:
            raise OverrideError(f"edge {eid}: unknown override keys {sorted(unknown)}")
        _check_osm("edge", eid, spec.get("osmWayIds"), e["osmWayIds"])
        if "oneway" in spec:
            _set_oneway(e, spec["oneway"], scenario["points"])
        if "lanes" in spec:
            _set_lanes(e, spec["lanes"])
        if "speedLimit" in spec:
            e["speedLimit"] = float(spec["speedLimit"])
            e["estimated"]["speedLimit"] = False
        if "roadClass" in spec:
            e["roadClass"] = spec["roadClass"]
        if "locked" in spec:
            e["locked"] = bool(spec["locked"])
        if "name" in spec:
            e["name"] = spec["name"]
        if "lanes" in spec:
            e["estimated"]["lanes"] = False
        stats["edges"] += 1

    for nid, spec in sorted(ov.get("nodes", {}).items()):
        n = nodes.get(nid)
        if n is None:
            raise OverrideError(f"node {nid}: no such node in the scenario")
        unknown = set(spec) - NODE_OPS
        if unknown:
            raise OverrideError(f"node {nid}: unknown override keys {sorted(unknown)}")
        _check_osm("node", nid, spec.get("osmIds"), n["osmIds"])
        if "control" in spec:
            sel = next(o for o in n["options"] if o["id"] == n["selected"])
            sel["control"] = spec["control"]
            sel["label"] = spec.get("label", sel["label"])
            sel["params"] = spec.get("params", {})
        if "locked" in spec:
            n["locked"] = bool(spec["locked"])
        if "name" in spec:
            n["name"] = spec["name"]
        for r in spec.get("restrictions", []):
            n["restrictions"].append({"fromEdge": r["fromEdge"], "toEdge": r["toEdge"], "type": r["type"]})
        stats["nodes"] += 1

    gone = set()
    for eid, spec in sorted(ov.get("deleteEdges", {}).items()):
        e = edges.get(eid)
        if e is None:
            raise OverrideError(f"deleteEdges {eid}: no such edge in the scenario")
        unknown = set(spec) - {"osmWayIds", "why"}
        if unknown:
            raise OverrideError(f"deleteEdges {eid}: unknown override keys {sorted(unknown)}")
        _check_osm("edge", eid, spec.get("osmWayIds"), e["osmWayIds"])
        gone.add(eid)
        stats["deleted"] += 1

    if gone:
        scenario["edges"] = [e for e in scenario["edges"] if e["id"] not in gone]
        before = len(scenario["points"])
        scenario["points"] = [p for p in scenario["points"] if p.get("at", {}).get("edge") not in gone]
        stats["dangling"] += before - len(scenario["points"])
        # A restriction naming a deleted edge would be a reference to nothing.
        for n in scenario["nodes"]:
            kept = [r for r in n["restrictions"] if r["fromEdge"] not in gone and r["toEdge"] not in gone]
            stats["dangling"] += len(n["restrictions"]) - len(kept)
            n["restrictions"] = kept
        # A node left with no edges at all is not a place any more.
        used = set()
        for e in scenario["edges"]:
            used.add(e["from"])
            used.add(e["to"])
        orphans = {n["id"] for n in scenario["nodes"]} - used
        if orphans:
            scenario["nodes"] = [n for n in scenario["nodes"] if n["id"] not in orphans]
            scenario["points"] = [p for p in scenario["points"] if p.get("node") not in orphans]
            stats["orphans"] = len(orphans)

    for p in ov.get("addPoints", []):
        scenario["points"].append(dict(p))
        stats["points"] += 1

    return stats
