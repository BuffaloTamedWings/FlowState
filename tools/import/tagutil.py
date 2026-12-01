"""
OSM tag values, read the same way by every script here.

These three helpers were written twice before (once in `inspect_osm.py`, once
in the converter) and the two copies disagreed about `nan` -- which is exactly
the bug that made the inspector report `capacity` on 129/129 parking features
when the real number was 2. One copy, imported by both.
"""

from __future__ import annotations

import ast

__all__ = ["listify", "first", "present", "as_int", "as_float"]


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
    True if an OSM tag value is actually there.

    Guards against the string "nan", which a carelessly stringified
    GeoDataFrame contains for every absent tag. It is truthy, so a plain
    `if v:` counts absent tags as present.
    """
    if v is None:
        return False
    try:
        import math

        if isinstance(v, float) and math.isnan(v):
            return False
    except TypeError:
        pass
    return str(v).strip().lower() not in ("", "nan", "none")


def as_int(v, default=None):
    """First value of `v` as an int, or `default`. Tolerates "2;3" and "2.0"."""
    s = first(v)
    if not present(s):
        return default
    text = str(s).split(";")[0].strip()
    try:
        return int(float(text))
    except ValueError:
        return default


def as_float(v, default=None):
    s = first(v)
    if not present(s):
        return default
    text = str(s).split(";")[0].strip()
    try:
        return float(text)
    except ValueError:
        return default
