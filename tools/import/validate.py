"""
Validation of a finished scenario, run before it is written (PRD section 11
step 13): every non-boundary lane can exit, every spawn can reach a sink.

This is a *necessary* condition, not the authority
--------------------------------------------------
`web/src/compile/validate.ts` is the authority, because it checks the real
compiled network -- lane geometry, per-lane turn assignment, connector
curves. This module works one level up, on edge directions rather than
lanes, so it cannot see a problem that only appears once lanes are laid out.

It exists anyway because it is the last gate before `data/`: an import that
would produce an unreachable street should fail in the importer, where the
fix (`overrides.json`) lives, rather than several minutes later in
`npm run compile`.

**It deliberately does not classify turns.** `turnOf` calls a movement a
U-turn at 150 degrees and the compile step then builds no connector for it,
but it measures that angle on the *lane* polyline -- offset from the
centerline and trimmed back by the node setback. On a tight loop like
Ceremonial Drive around City Hall the two measurements disagree by tens of
degrees, so repeating the test on the centerline here raised five false
alarms against movements that compile perfectly well. A gate that blocks the
import must not cry wolf, so the angle test stays on the compile side alone;
what is left here is sound but incomplete, and a clean run here is not a
promise of a clean compile.
"""

from __future__ import annotations

import math
from collections import defaultdict, deque

__all__ = ["validate"]

SINK_KINDS = ("boundary", "rampEnd")


def _cars(lanes) -> int:
    return sum(1 for l in lanes if l["type"] == "car")


class _Arc:
    """One travel direction of one edge: `(edge, dir)`, tail -> head."""

    __slots__ = ("edge", "dir", "tail", "head", "lanes")

    def __init__(self, edge, d, tail, head, lanes):
        self.edge, self.dir, self.tail, self.head = edge, d, tail, head
        self.lanes = lanes

    @property
    def id(self) -> str:
        return f"{self.edge}/{self.dir}"


def _arcs(scenario):
    """Every drivable direction of every edge."""
    out = []
    for e in scenario["edges"]:
        sel = next(o for o in e["options"] if o["id"] == e["selected"])
        if _cars(sel["forward"]):
            out.append(_Arc(e["id"], "f", e["from"], e["to"], _cars(sel["forward"])))
        if _cars(sel["backward"]):
            out.append(_Arc(e["id"], "b", e["to"], e["from"], _cars(sel["backward"])))
    return out


def validate(scenario) -> list:
    """Returns a list of `(code, where, message)`. Empty means clean."""
    errors = []

    def err(code, where, msg):
        errors.append((code, where, msg))

    nodes = {n["id"]: n for n in scenario["nodes"]}
    edges = {e["id"]: e for e in scenario["edges"]}

    # --- 1. Ids and references -------------------------------------------
    for what, items in (("node", scenario["nodes"]), ("edge", scenario["edges"]), ("point", scenario["points"])):
        seen = set()
        for it in items:
            if it["id"] in seen:
                err("duplicate-id", it["id"], f"two {what}s share the id {it['id']}")
            seen.add(it["id"])

    for e in scenario["edges"]:
        for side in ("from", "to"):
            if e[side] not in nodes:
                err("dangling-ref", e["id"], f"{side} node {e[side]} does not exist")
        if not any(o["id"] == e["selected"] for o in e["options"]):
            err("bad-selection", e["id"], f"selected option {e['selected']} is not in options")
        if e["options"] and e["options"][0]["kind"] != "current":
            err("bad-options", e["id"], "the first option must be the `current` one (PRD 7.2)")
    for n in scenario["nodes"]:
        if not any(o["id"] == n["selected"] for o in n["options"]):
            err("bad-selection", n["id"], f"selected option {n['selected']} is not in options")
        for r in n["restrictions"]:
            for side in ("fromEdge", "toEdge"):
                if r[side] not in edges:
                    err("dangling-ref", n["id"], f"restriction names a missing edge {r[side]}")
    for p in scenario["points"]:
        if "node" in p and p["node"] not in nodes:
            err("dangling-ref", p["id"], f"point names a missing node {p['node']}")
        if "at" in p and p["at"]["edge"] not in edges:
            err("dangling-ref", p["id"], f"point names a missing edge {p['at']['edge']}")

    # --- 2. Geometry ------------------------------------------------------
    for e in scenario["edges"]:
        c = e["centerline"]
        if len(c) < 2:
            err("bad-centerline", e["id"], f"only {len(c)} centerline points")
            continue
        for end, nid in (("start", e["from"]), ("end", e["to"])):
            n = nodes.get(nid)
            if n is None:
                continue
            p = c[0] if end == "start" else c[-1]
            d = math.dist(p, (n["x"], n["y"]))
            if d > 0.01:
                err("centerline-gap", e["id"], f"{end} is {d:.3f} m from node {nid} (PRD 7.2)")
        if e.get("elevation") and len(e["elevation"]) != len(c):
            err("bad-elevation", e["id"], f"{len(e['elevation'])} z values for {len(c)} points")
        sel = next(o for o in e["options"] if o["id"] == e["selected"])
        if _cars(sel["forward"]) == 0 and _cars(sel["backward"]) == 0:
            err("no-car-lanes", e["id"], "no car lane in either direction")
        if _cars(sel["forward"]) == 0 and _cars(sel["backward"]) > 0:
            err("backward-only", e["id"], "a one-way edge must keep its lanes in `forward` (conventions)")

    # --- 3/4. Every direction can be entered and left ---------------------
    arcs = _arcs(scenario)
    by_tail = defaultdict(list)
    by_head = defaultdict(list)
    for a in arcs:
        by_tail[a.tail].append(a)
        by_head[a.head].append(a)

    def successors(a):
        n = nodes.get(a.head)
        if n is None or n["kind"] in SINK_KINDS:
            return []
        banned = {(r["fromEdge"], r["toEdge"]) for r in n["restrictions"]}
        out = []
        for b in by_tail[a.head]:
            # Turning back onto the edge you arrived on is the one U-turn the
            # compile step never builds, whatever the angle.
            if b.edge == a.edge:
                continue
            if (a.edge, b.edge) in banned:
                continue
            out.append(b)
        return out

    succ = {a.id: successors(a) for a in arcs}
    pred = defaultdict(list)
    for a in arcs:
        for b in succ[a.id]:
            pred[b.id].append(a)

    for a in arcs:
        head, tail = nodes.get(a.head), nodes.get(a.tail)
        if head is not None and head["kind"] not in SINK_KINDS and not succ[a.id]:
            err("dead-end", a.id, f"nothing to turn into at {a.head} ('{head['name']}', {head['kind']})")
        if tail is not None and tail["kind"] not in SINK_KINDS and not pred[a.id]:
            err("unreachable", a.id, f"nothing leads into it at {a.tail} ('{tail['name']}', {tail['kind']})")

    # --- 5. Every spawn can reach a sink ----------------------------------
    sinks = {n["id"] for n in scenario["nodes"] if n["kind"] in SINK_KINDS}
    spawn_nodes = sorted({p["node"] for p in scenario["points"] if p["type"] == "spawn" and "node" in p})
    arc_by_id = {a.id: a for a in arcs}
    for nid in spawn_nodes:
        start = by_tail[nid]
        if not start:
            err("spawn-stuck", nid, "a spawn node with no direction leading away from it")
            continue
        seen, q, found = set(), deque(a.id for a in start), False
        while q:
            cur = q.popleft()
            if cur in seen:
                continue
            seen.add(cur)
            if arc_by_id[cur].head in sinks:
                found = True
                break
            for b in succ[cur]:
                q.append(b.id)
        if not found:
            err("spawn-unreachable", nid, f"no route from this spawn to any sink ({len(seen)} directions reachable)")

    return errors
