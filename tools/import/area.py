"""
The downtown Dallas study area, and the fixed origin everything is projected
around. Imported by both `pull_osm.py` and (later) `import_osm.py` so the pull
and the conversion can never disagree about where the map is.

PRD §11 step 1 asks for "a polygon covering the Historic District core extended
south to I-30, including the north I-30 frontage road and its ramps". Dev
approved this extent on 2026-11-30:

      N 32.7890   Woodall Rodgers Freeway
      S 32.7730   I-30, far enough south to take in the north frontage road
                  and the ramps that feed it
      W -96.8080  Griffin Street
      E -96.7930  Harwood Street

That is ~1.78 km north-south by ~1.41 km east-west. It is held as a polygon
rather than a bounding box because the final extent will almost certainly be
trimmed to follow the freeway rather than a latitude line — keeping it a
polygon now means that later refinement is a vertex edit, not a rewrite.

Projection (PRD §11 step 3): UTM zone 14N, which covers Dallas, with the
origin's easting/northing subtracted so coordinates come out as local meters
with **x = east, y = north** — the convention the whole front end uses (see
`CLAUDE.md`). The origin is pinned to a hard-coded lon/lat and must never be
recomputed from the data, or every re-import would shift the whole map.
"""

from __future__ import annotations

# Bounding extent, in degrees.
NORTH = 32.7890
SOUTH = 32.7730
WEST = -96.8080
EAST = -96.7930

# Fixed projection origin. Deliberately a literal, NOT the centre of the
# polygon above: if the polygon is ever trimmed, the origin -- and therefore
# every coordinate in every compiled network -- has to stay put.
ORIGIN_LON = -96.8005
ORIGIN_LAT = 32.7810

# UTM zone 14N (WGS 84). Dallas sits comfortably inside it.
UTM_EPSG = "EPSG:32614"
WGS84_EPSG = "EPSG:4326"


def area_polygon():
    """The study area as a shapely Polygon in (lon, lat) degrees."""
    from shapely.geometry import Polygon

    return Polygon(
        [
            (WEST, SOUTH),
            (EAST, SOUTH),
            (EAST, NORTH),
            (WEST, NORTH),
        ]
    )


def local_transformer():
    """
    Returns `to_local(lon, lat) -> (x, y)` in metres east/north of the origin.
    """
    from pyproj import Transformer

    fwd = Transformer.from_crs(WGS84_EPSG, UTM_EPSG, always_xy=True)
    ox_, oy_ = fwd.transform(ORIGIN_LON, ORIGIN_LAT)

    def to_local(lon: float, lat: float) -> tuple[float, float]:
        x, y = fwd.transform(lon, lat)
        return (x - ox_, y - oy_)

    return to_local
