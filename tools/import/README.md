# Downtown Dallas import

Turns OpenStreetMap data for downtown Dallas into a FlowState scenario file.
Implements PRD §11. Python, and it needs internet.

Nothing here is imported by the app. The app only ever reads the JSON that
comes out, in `data/`.

## Setup

```sh
python3 -m venv tools/import/.venv
tools/import/.venv/bin/pip install -r tools/import/requirements.txt
```

`osmnx` drags in geopandas, shapely, pyproj, networkx, pandas and numpy; the
install is a couple of hundred MB and takes a few minutes. `.venv/` and
`cache/` are both gitignored.

## Pipeline

The pull and the conversion are **separate scripts on purpose**. Overpass is
slow and rate-limited, and the converter needs many iterations — so the pull
happens once into a disk cache and the converter reads that cache.

```sh
# 1. fetch raw OSM into tools/import/cache/  (slow; once)
tools/import/.venv/bin/python tools/import/pull_osm.py

# 2. see what the data actually contains, field by field
tools/import/.venv/bin/python tools/import/inspect_osm.py

# 3. convert the cache into a scenario (no network access)
tools/import/.venv/bin/python tools/import/import_osm.py

# 4. check every generated option still compiles; write what doesn't
npx tsx tools/option-sweep.ts --write tools/import/option-blocklist.json

# 5. convert again, now that step 4 knows which options to drop
tools/import/.venv/bin/python tools/import/import_osm.py
```

Steps 3-5 are a loop: dropping an option lets the rotation pull in a
different one, which may itself be broken, so repeat until the sweep reports
`0 option(s) break validation`. It takes two passes from empty on the
current cache.

Then compile it, which is also how you validate it:

```sh
npm run compile -- data/scenarios/downtown-dallas.scenario.json \
                   data/compiled/downtown-dallas.compiled.json
```

### `pull_osm.py`

PRD §11 step 2 and nothing else. Writes `cache/`:

| File | What |
|---|---|
| `drive.graphml` | drivable road graph, unsimplified |
| `drive-simple.graphml` | the same with OSMnx simplification applied |
| `buildings.geojson` | footprints — scenery, and parking capacity estimates |
| `parking.geojson` | `amenity=parking` |
| `parks.geojson` | parks and green space |
| `restrictions.json` | `type=restriction` relations, raw Overpass JSON |
| `freeways.geojson` | motorway mainlines — scenery, and the reference the frontage rule measures against |
| `meta.json` | when, from where, with which filter |

Re-running skips anything already cached; `--force` re-fetches. `--raw` also
pulls the *unsimplified* graph, which the converter never reads — it only
answers "how much did simplification collapse?" — and which costs a second
full Overpass round trip, so it is off by default.

Three things worth knowing:

- **The drive filter must stay a positive whitelist.** The natural way to say
  "drivable except motorway" is the negated form OSMnx itself ships
  (`["highway"!~"motorway|footway|path|…"]`). Don't. A negated regex makes
  Overpass scan every way in the bounding box before filtering, and over this
  area that read-timed-out at 300 s. The positive form hits the tag index and
  returns the same 629 ways in under two minutes.

- **The Overpass endpoint is overridden.** OSMnx defaults to
  `overpass-api.de`, which answers `406` to a request with no `User-Agent` and
  `502 at capacity` to one with it. `pull_osm.py` points at
  `overpass.private.coffee` instead. Pass `--endpoint` if that mirror is down;
  the public list is on the
  [OSM wiki](https://wiki.openstreetmap.org/wiki/Overpass_API#Public_Overpass_API_instances).
- **Turn restrictions are fetched separately.** OSMnx returns nodes and ways
  but not relations, and OSM turn restrictions *are* relations, so
  `pull_restrictions` queries Overpass directly.

Two OSMnx defaults are deliberately overridden in `pull_graph`, and both
matter:

- `retain_all=True` — OSMnx drops disconnected components by default, which
  would silently delete every ramp stub. The ramps only connect to the rest of
  the world through the freeway mainline, and PRD §11 step 2 excludes
  `motorway` from the pull, so they *are* disconnected by construction.
- `truncate_by_edge=True` — keeps an edge whose far node is just outside the
  polygon, so streets overshoot the boundary. The converter needs that
  overshoot to cut against when it places `boundary` nodes (§11 step 5).

### `inspect_osm.py`

Read-only report on the cache, organised by what the converter has to produce.
Written before the converter so it gets built against measured data rather
than assumptions — how often `lanes` is missing, whether any node has more
than four approaches, whether the diamond interchange's two signals are close
enough that consolidation would illegally fuse them (§11 step 4).

### `import_osm.py`

PRD §11 steps 3–10. Reads only `cache/`, never the network, and writes exactly
one file. Deterministic: same cache in, byte-identical JSON out.

Current output, for comparison when something changes:

```
337 nodes, 518 edges, 220 points (120 parking), 1478 KB
classes   secondary 266, residential 125, tertiary 86, frontage 27, ramp 19
kinds     intersection 251, boundary 61, rampEnd 15, merge 6, diverge 5
consolidated 42 nodes over 3 passes (3 distance, 37 shared crossing, 2 signalled pair)
estimated lanes on 142/518 edges, speed limit on 470/518
overrides 5 edges made one-way, 5 edges deleted, 1 node orphaned by that
blocklist 11 options dropped (all `twoWay`)
compile   1450 lanes, 3006 connectors — 0 validation errors
```

Node and edge counts fell against the first import (371 / 557) because
consolidation now fuses the 2-4 node boxes OSM produces where two divided
one-way pairs cross — see `consolidate()`. That is also what fixed the
downtown gridlock: the stub edges between the halves of a split junction
compiled to lanes too short to hold one vehicle.

Run it with `--no-overrides` to see the raw import (562 edges, 11 compile
errors), and `--allow-invalid` to get a file out of a run that failed
validation. By default a failing run writes `<out>.invalid.json` and exits 1,
so a scenario nothing can drive never reaches `data/`.

### The option catalog

PRD §7.3: "Current layout" plus up to three alternatives per unlocked
element, rotated by an md5 of the element id so neighbouring sections tend to
offer different menus (md5, not `hash()`, which is salted per process -- two
runs must produce the same file). Ported from `edge_options` /
`node_options` in the reference script.

Four eligibility gates are stricter than the PRD's table, each because the
measured data needed it:

- **`leftTurnLane` only where a left turn plausibly exists.** Now a *menu*
  filter, not a correctness one: offering "add a left-turn lane" at a T
  junction with no left turn is a nonsense option, though it compiles fine.
  It used to be correctness -- an unsatisfiable pin left the lane with no
  connector at all -- until `assignTurns` learned to discard a pin nothing
  can satisfy (`web/src/compile/movements.ts`). The angle is still only
  estimated, on the centerline 20 m back from the node, so the gate can be
  loosened freely now without risking a stranded lane.
- **`twoWay` only where the new direction connects at both ends.** In a
  one-way grid the new direction often leaves a junction where nothing is
  going its way and arrives at one it cannot leave. 34 of 177 candidates.
- **`carFree` only where neither end would be stranded.** The PRD bars it
  from edges touching the boundary, which is enough on the test grid;
  downtown has streets that are the only approach to a junction.
- **`bikeLane` only where the import did not already find one.**

One-way sections are turned so that travel always runs `from` → `to`
(`orient_oneways`). Clipping and chain dissolving flip sections freely, and
without this 26 one-way streets came out with an empty `forward` and their
lanes in `backward` — legal to compile, but it reads as a street nobody can
drive and it puts lane 0 on the wrong side of the road for anything that
trusts the lane-order convention.

Four decisions in here are not what a first read of §11 would suggest, and
each is explained at length at the point it happens:

- **merge/diverge is "a ramp meets a non-ramp", not "a ramp meets the
  frontage road"** (§11 step 6). Downtown's 19 ramps land on 11 ordinary
  downtown streets, so the literal rule would produce no merge/diverge nodes
  at all. `branch.side` is still geometric.
- **An uncontrolled junction becomes `allStop`, not `none`** (§11 step 8).
  `none` on a 4-way of equal streets is a crash site with no right-of-way rule
  at all. `none` is kept for degree-2 nodes, where there is no junction to
  control.
- **`turn:lanes` is read but not emitted as `Lane.turns`.** The tag describes
  the approach to one specific junction while a simplified edge spans several,
  and a pin that disagrees with the movements that actually exist makes the
  lane a dead end rather than being ignored. That alone was 9 of the first
  run's 42 validation errors. The compile step assigns turns from geometry and
  does it better.
- **A `noTurn` that would strand an edge is dropped.** A scenario
  `Restriction` has no direction, so the compile step bans the movement for
  every approach of the named edge; one OSM relation banning the only left
  turn into a one-way street made that street unreachable.

Mid-block chains are dissolved beyond what OSMnx's simplification does, since
OSMnx stops wherever way *tags* change and the scenario format has no node
kind for "mid-block" — the nearest, `intersection`, carries a 12 m setback and
a control. A chain is only joined where traffic can genuinely flow straight
through; the seven degree-2 nodes that survive are real one-way/two-way
transitions, and they are emitted uncontrolled and locked.

## Area

`area.py` holds the study polygon and the projection origin. Dev approved this
extent on 2026-11-30: Woodall Rodgers south to I-30, Griffin east to Harwood —
about 1.8 km × 1.4 km, which is PRD §11 step 1's "Historic District core
extended south to I-30, including the north I-30 frontage road and its ramps".

**The origin is a hard-coded lon/lat and must stay that way.** It is not the
centre of the polygon. If the polygon is trimmed later — likely, since the
south edge should really follow the freeway rather than a latitude line — a
recomputed origin would shift every coordinate in every compiled network.

Projection is UTM zone 14N with the origin's easting/northing subtracted, so
coordinates come out as local metres with **x = east, y = north**, matching the
rest of the codebase.

### `validate.py`

PRD §11 step 13, run on the finished scenario before it is written: ids and
references resolve, centerlines start and end at their nodes, every travel
direction can be both entered and left, every spawn can reach a sink.

`web/src/compile/validate.ts` is still the authority, because it checks the
real compiled network. This one works a level up, on edge directions rather
than lanes, and **deliberately does not classify turns**: `turnOf` measures
its 150° U-turn angle on the lane polyline, offset from the centerline and
trimmed back by the node setback, and on a tight loop like Ceremonial Drive
the two measurements disagree by tens of degrees. Repeating the test here
raised five false alarms against movements that compile fine, and a gate that
blocks the import must not cry wolf. So this check is sound but incomplete: a
clean run here is not a promise of a clean compile.

It does catch one thing the compile step misses. Both of `validate.ts`'s
reachability checks are gated on "the far node is in the compiled network",
which is how boundary and rampEnd nodes are excused — and a node with no
connectors at all is not in there either, so an interior junction nothing can
reach was invisible to it. Downtown had one (two one-way slip roads leaving a
node nothing arrived at). Fixing that properly needs `kind` on `CompiledNode`,
which lives in `shared/`.

### `option-blocklist.json` and the sweep

Whether an option strands a lane can only really be answered by compiling it,
which the Python side cannot do. So `npx tsx tools/option-sweep.ts` compiles
them: one pass per option kind with every element that offers it selecting it
(13 compiles, about a second), then each implicated element on its own to
separate a broken option from two neighbouring edits interacting. `--write`
records the confirmed ones in `option-blocklist.json`, which the next import
reads and drops.

That file is **generated** -- it carries each element's OSM ids, and an entry
whose ids no longer match is ignored (and counted) rather than applied, since
it is a cache that can be regenerated, not a hand fix worth crashing over.
Current contents: **11 `twoWay`, and no `leftTurnLane` at all.** Every
`leftTurnLane` entry it used to carry (21 of them, at the last count before
the fix) was an artifact of the unsatisfiable-pin bug; the sweep now reports
`leftTurnLane 162 options clean`. The remaining `twoWay` entries are a
genuinely different problem -- a new travel direction that cannot connect at
both ends.

Note that `--write` **merges and never overwrites**, which is right while
options are being dropped (dropping one lets the rotation pull in another)
but means a fixed compile bug cannot release its old entries. Clear
`entries` to `[]` and re-run the loop when that happens; it reconverged in
two passes here.

`carFree` and `oneWay` are left alone deliberately. Neither breaks anything
on its own; closing or reversing *two adjoining* streets at once can strand a
lane, and that is the player's business. Nothing in the app validates after a
player edit, so the consequence is cars with nowhere to go, not a crash.

The sweep also found a real crash: `roundabout` threw on any node whose legs
meet within a fraction of a degree, because ring stations were grouped by
exactly equal bearing and 0.2 degrees at a 16 m radius is an 8 cm ring
section. In the browser that is a dead Run button, since the app compiles on
Run with whatever the player picked. Fixed in
`web/src/compile/roundabout.ts`; `web/test/compile/roundaboutNearBearings.test.ts`
covers it, wrap-around included.

## Hand fixes

`overrides.json` holds every hand correction: one-way direction, lane counts,
speed limits, road class, controls, extra restrictions, deleted edges, added
points (lunch zones live here). The converter applies it **last**, so
re-running the import never loses hand cleanup.

Overrides are keyed by scenario id (`e0021`) because that is what the
validator, the compiled network and the browser all report — but those ids are
*positional*, so a re-pull that adds one way shifts every id after it. Each
entry therefore also carries the `osmWayIds`/`osmIds` of what it meant, and
applying checks them: if the data moves, the import fails with exit code 2
instead of quietly flipping the wrong street one-way. Fix the ids, don't
delete the guard.

The nine entries there now are the whole of what the raw import got wrong:
five two-way blocks in one-way corridors (OSM maps the corridor one-way and
one block two-way, so the extra direction has nothing feeding it), three
crossovers between the carriageways of a divided one-way pair, and one
orphaned slip-road pair whose parent street is outside the pull.

The crossovers are the one judgement call. A car using one arrives and leaves
on near-opposite headings, which `turnOf` calls a U-turn and the compile step
builds no connector for, so the edge is a dead end however it is tagged.
Deleting it models downtown as it can be driven *in this simulation*; the
alternative is letting the compile step connect near-antiparallel **distinct**
edges, which changes turn semantics for every scenario and is not a data fix.

**Don't hand-edit the scenario or compiled JSON in `data/`.** They are
generated. Fixes go in `overrides.json`.
