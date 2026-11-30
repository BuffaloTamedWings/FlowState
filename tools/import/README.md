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
```

Step 3, `import_osm.py` (cache → `data/scenarios/downtown-dallas.scenario.json`),
is not written yet.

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

## Hand fixes

`overrides.json` (not written yet) will hold every hand correction: lane
counts, controls, deleted edges, extra restrictions, lunch zones, option
tweaks. The converter applies it **last**, so re-running the import never
loses hand cleanup.

**Don't hand-edit the scenario or compiled JSON in `data/`.** They are
generated. Fixes go in `overrides.json`.
