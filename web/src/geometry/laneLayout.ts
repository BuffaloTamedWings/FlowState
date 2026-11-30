/**
 * Per-edge lane centerlines and node setbacks, ported from
 * `tools/reference/make_sample.py`'s `lane_geometry` and `setback`.
 */

import type { Polyline } from '@shared/common.js';
import type { Edge, EdgeOption, Lane, Node, NodeOption } from '@shared/scenario.js';
import { laneWidth } from '@shared/scenario.js';
import { NODE_SETBACKS } from '@shared/network.js';

import { offsetPolyline } from './polyline.js';

/** One lane's centerline, with its index in that direction (0 = leftmost). */
export interface LaneCenterline {
  laneIndex: number;
  lane: Lane;
  centerline: Polyline;
}

/**
 * Centerlines for every lane of `edge` traveling in direction `dir`, built
 * from `option`. Reference: `lane_geometry`.
 *
 * Includes bike and transit lanes — filtering to car-only lanes is the
 * compile step's job (step 4), not geometry's.
 *
 * Offset rule (PRD §7.1 / CLAUDE.md): lane order is left to right in the
 * direction of travel, 0 = leftmost. If the opposite direction has any lanes
 * (two-way street), this direction's lanes sit entirely right of the edge
 * centerline (lane 0 starts at offset 0). If the opposite direction is empty
 * (one-way street), the lanes are centered on the edge centerline instead.
 */
export function laneCenterlines(edge: Edge, option: EdgeOption, dir: 'f' | 'b'): LaneCenterline[] {
  const lanes = dir === 'f' ? option.forward : option.backward;
  const other = dir === 'f' ? option.backward : option.forward;

  let cl: Polyline = edge.centerline;
  if (dir === 'b') {
    cl = [...cl].reverse();
  }

  // Deliberate divergence from the reference: `lane_geometry` always takes the
  // width from the lane's *type*, ignoring a per-lane `width` override, because
  // no lane in the test grid has one. PRD §7.1 does define the override ("car /
  // transit 3.5 m, bike 1.8 m unless a lane has `width`"), so `laneWidth()`
  // honors it here. The golden file is unaffected — it has no overrides — but
  // imported downtown data may.
  const widths = lanes.map((l) => laneWidth(l));
  const totalWidth = widths.reduce((a, w) => a + w, 0);
  const start = other.length > 0 ? 0 : -totalWidth / 2;

  const result: LaneCenterline[] = [];
  let acc = start;
  for (let i = 0; i < lanes.length; i++) {
    const lane = lanes[i];
    const w = widths[i];
    if (!lane || w === undefined) continue;
    const off = acc + w / 2;
    acc += w;
    result.push({ laneIndex: i, lane, centerline: offsetPolyline(cl, off) });
  }
  return result;
}

/**
 * How far a lane must be trimmed back from `node`, given the node's selected
 * option. Reference: `setback`.
 *
 * Roundabouts don't have a fixed kind-based setback: the ring itself occupies
 * `params.radius` meters, plus a fixed margin (`NODE_SETBACKS.roundaboutMargin`)
 * so the lane end sits clear of the ring rather than right at its edge.
 */
export function nodeSetback(node: Node, selectedOption: NodeOption): number {
  if (selectedOption.control === 'roundabout') {
    const radius = selectedOption.params.radius ?? 0;
    return radius + NODE_SETBACKS.roundaboutMargin;
  }
  return NODE_SETBACKS[node.kind];
}

/**
 * The shortest lane path the compile step is allowed to emit, in meters.
 *
 * A zero-length lane has no heading, and `turnOf` reads headings off the lane
 * ends to classify every movement through a node -- so a zero-length lane
 * silently turns its movements into `uturn`s, they get dropped, and the lane
 * ends up with no connectors at all. On the downtown Dallas import that hit
 * **81 of 562 edges**: downtown blocks are routinely shorter than the 24 m
 * that two 12 m intersection setbacks eat.
 */
export const MIN_LANE_LENGTH = 6;

/**
 * The two setbacks of one edge, shrunk if they would not both fit.
 *
 * PRD §7.4 rule 1 gives the setbacks as fixed per node kind (intersection
 * 12 m, merge/diverge 8, boundary/rampEnd 0, roundabout radius + 6). That is
 * right whenever the edge is long enough to pay for them, which on the test
 * grid it always is. Downtown Dallas has blocks of 15-20 m between junctions,
 * where the fixed figures would trim the whole lane away.
 *
 * When they don't fit, both are scaled by the same factor so the lane keeps
 * `MIN_LANE_LENGTH` meters -- proportional rather than equal, so an edge that
 * runs from an intersection to a boundary still has all of its setback at the
 * intersection end, where the junction actually is. An edge shorter than
 * `MIN_LANE_LENGTH` gets no setback at all; it is too short to give anything
 * up, and a stub lane with a usable heading beats no lane.
 *
 * Returns the inputs untouched whenever they fit, which is what keeps the
 * golden test-grid compile byte-identical.
 */
export function fitSetbacks(length: number, start: number, end: number): [number, number] {
  const total = start + end;
  if (total <= 0) return [start, end];
  const room = length - MIN_LANE_LENGTH;
  if (room >= total) return [start, end];
  if (room <= 0) return [0, 0];
  const scale = room / total;
  return [start * scale, end * scale];
}
