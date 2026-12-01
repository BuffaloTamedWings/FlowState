/**
 * Rule 10 (PRD §7.4): the roundabout ring. Replaces an intersection with a
 * one-lane ring driven counterclockwise (right-hand traffic), cut into ring
 * sections between the points where traffic joins (an entry) or leaves (an
 * exit) it. Cars on the ring follow each other exactly as on any lane;
 * control never stops them — the generic rule 7/9 machinery in
 * `conflicts.ts`/`control.ts` does not apply here, this module builds its
 * own `conflicts`/`yieldTo`.
 *
 * Agreed with the engine side 2026-11-28 (see `FlowState-PRD.md` §7.4 rule 10
 * and `shared/network.ts`'s `ConnectorPath` doc comments).
 */

import type { Node } from '@shared/scenario.js';
import type { ConnectorPath, LanePath } from '@shared/network.js';
import { TURN_SPEED_LIMIT } from '@shared/network.js';

import { connectorCurve } from '@web/geometry/connector.js';
import { headingAtEnd, headingAtStart, polylineLength, round2 } from '@web/geometry/polyline.js';

const RING_SAMPLES = 16;
const TWO_PI = Math.PI * 2;
/**
 * Stations closer than this along the ring are the same station.
 *
 * Grouping used to need *exactly* equal bearings, which is fine on a grid
 * where approaches are 90 degrees apart, but downtown Dallas has junctions
 * whose legs meet at a couple of tenths of a degree -- a 0.08 m ring section
 * at a 16 m radius, which the degeneracy guard below (rightly) refuses to
 * emit. That made `roundabout` a *crash* on every such node rather than a
 * bad option, so near-coincident bearings now merge the same way identical
 * ones always did. Kept comfortably above the 0.5 m guard so grouping, not
 * the guard, is what handles this.
 */
const MIN_RING_ARC_M = 1;

function normalizeBearing(theta: number): number {
  let b = theta % TWO_PI;
  if (b < 0) b += TWO_PI;
  return b;
}

/** A point on the ring and the two lanes (if any) that meet there. */
interface Station {
  bearing: number;
  entries: LanePath[];
  exits: LanePath[];
}

interface RawStation {
  bearing: number;
  kind: 'entry' | 'exit';
  lane: LanePath;
}

/**
 * Builds every ring section, entry and exit connector for `node` (PRD §7.4
 * rule 10) and appends them to `out`. Also wires each entry into its
 * approach lane's `next`, matching `connectors.ts`'s `makeConnector`.
 */
export function buildRoundabout(
  node: Node,
  radius: number | undefined,
  incoming: LanePath[],
  outgoing: LanePath[],
  out: ConnectorPath[],
): void {
  if (radius === undefined || !(radius > 0)) {
    throw new Error(`roundabout ${node.id}: params.radius must be a positive number, got ${String(radius)}`);
  }

  const cx = node.x;
  const cy = node.y;

  const raw: RawStation[] = [];
  for (const lane of incoming) {
    const pts = lane.debugPolyline;
    const p = pts?.[pts.length - 1];
    if (!p) throw new Error(`roundabout ${node.id}: approach lane ${lane.id} has no geometry`);
    raw.push({ bearing: normalizeBearing(Math.atan2(p[1] - cy, p[0] - cx)), kind: 'entry', lane });
  }
  for (const lane of outgoing) {
    const pts = lane.debugPolyline;
    const p = pts?.[0];
    if (!p) throw new Error(`roundabout ${node.id}: departure lane ${lane.id} has no geometry`);
    raw.push({ bearing: normalizeBearing(Math.atan2(p[1] - cy, p[0] - cx)), kind: 'exit', lane });
  }

  // Sort by bearing ascending from east, counterclockwise. Ties (two lane
  // endpoints at the exact same bearing) are broken by lane id, so the
  // output is stable regardless of scenario iteration order.
  raw.sort((a, b) => a.bearing - b.bearing || a.lane.id.localeCompare(b.lane.id));

  // Group equal (and near-equal) bearings into one station: PRD rule 10 lets
  // several entries (or exits) share a station, picking up a merge conflict
  // with each other in that case.
  const stationEps = MIN_RING_ARC_M / radius;
  const stations: Station[] = [];
  for (const r of raw) {
    const last = stations[stations.length - 1];
    if (last && r.bearing - last.bearing < stationEps) {
      if (r.kind === 'entry') last.entries.push(r.lane);
      else last.exits.push(r.lane);
    } else {
      const st: Station = { bearing: r.bearing, entries: [], exits: [] };
      if (r.kind === 'entry') st.entries.push(r.lane);
      else st.exits.push(r.lane);
      stations.push(st);
    }
  }

  // The gap the loop above cannot see: the last station wrapping round to the
  // first. Fold it in the same direction the sort ran, so the surviving
  // station keeps the lower bearing.
  const firstSt = stations[0];
  const lastSt = stations[stations.length - 1];
  if (stations.length > 1 && firstSt && lastSt && firstSt.bearing + TWO_PI - lastSt.bearing < stationEps) {
    firstSt.entries.unshift(...lastSt.entries);
    firstSt.exits.unshift(...lastSt.exits);
    stations.pop();
  }

  const n = stations.length;
  if (n < 2) {
    throw new Error(`roundabout ${node.id}: needs at least 2 stations (entries + exits), got ${n}`);
  }

  const ringPoint = (theta: number): [number, number] => [cx + radius * Math.cos(theta), cy + radius * Math.sin(theta)];
  // Counterclockwise unit tangent at angle theta on a circle: d/dtheta (cos,sin) = (-sin, cos).
  const ringTangent = (theta: number): [number, number] => [-Math.sin(theta), Math.cos(theta)];

  const sectionId = (i: number): string => `C/${node.id}/ring/${i}`;

  // ---------------------------------------------------------------------
  // Ring sections: section i runs from station i to station i+1 (wrapping).
  // ---------------------------------------------------------------------
  const sections: ConnectorPath[] = [];
  for (let i = 0; i < n; i++) {
    const s0 = stations[i];
    const s1 = stations[(i + 1) % n];
    if (!s0 || !s1) continue;

    let delta = s1.bearing - s0.bearing;
    delta = ((delta % TWO_PI) + TWO_PI) % TWO_PI;
    // Two distinct stations (guaranteed by the grouping above, n >= 2) can
    // still produce delta === 0 only if every bearing coincides, which would
    // have collapsed into a single station -- so delta > 0 here except for
    // the pathological single-station case already rejected above. Guard
    // anyway so a future change can't silently emit a zero-length ring.
    if (delta <= 0) delta += TWO_PI;

    const length = round2(radius * delta);
    if (length < 0.5) {
      throw new Error(
        `roundabout ${node.id}: ring section ${i} is degenerate (bearings ${s0.bearing.toFixed(4)} -> ${s1.bearing.toFixed(4)}, length ${length} m)`,
      );
    }

    const polyline: [number, number][] = [];
    for (let k = 0; k <= RING_SAMPLES; k++) {
      const t = k / RING_SAMPLES;
      const theta = s0.bearing + delta * t;
      const [x, y] = ringPoint(theta);
      polyline.push([round2(x), round2(y)]);
    }

    const section: ConnectorPath = {
      id: sectionId(i),
      kind: 'connector',
      node: node.id,
      from: sectionId((i - 1 + n) % n),
      to: sectionId((i + 1) % n),
      turn: 'through',
      length,
      speedLimit: TURN_SPEED_LIMIT,
      phase: null,
      stop: false,
      yieldTo: [],
      conflicts: [],
      debugPolyline: polyline,
      // `next` is filled in below once exits are known: a ring section's
      // next lists the following section plus every exit leaving at its end
      // point (PRD §7.4 rule 10 -- the only place a connector branches).
      next: [sectionId((i + 1) % n)],
      index: 0,
    };
    sections.push(section);
  }

  // ---------------------------------------------------------------------
  // Entries: one per approach lane at its station, merging into the ring
  // section that starts there and yielding to the section that ends there.
  // ---------------------------------------------------------------------
  const entriesByStation: ConnectorPath[][] = Array.from({ length: n }, () => []);
  for (let i = 0; i < n; i++) {
    const station = stations[i];
    if (!station) continue;
    const theta = station.bearing;
    const p2 = ringPoint(theta);
    const h1 = ringTangent(theta);
    const upstream = sections[(i - 1 + n) % n];
    if (!upstream) continue;

    for (const lane of station.entries) {
      const pts = lane.debugPolyline;
      const p0 = pts?.[pts.length - 1];
      if (!p0) throw new Error(`roundabout ${node.id}: approach lane ${lane.id} has no geometry`);
      const h0 = headingAtEnd(pts ?? []);
      const curve = connectorCurve(p0, h0, p2, h1, 16);

      const entry: ConnectorPath = {
        id: `C/${node.id}/${lane.id.slice(2)}>ring/${i}`,
        kind: 'connector',
        node: node.id,
        from: lane.id,
        to: sectionId(i),
        turn: 'right',
        length: round2(polylineLength(curve)),
        speedLimit: TURN_SPEED_LIMIT,
        phase: null,
        stop: false,
        yieldTo: [upstream.id],
        conflicts: [{ path: upstream.id, type: 'merge' }],
        debugPolyline: curve.map(([x, y]) => [round2(x), round2(y)]),
        next: [sectionId(i)],
        index: 0,
      };
      entriesByStation[i]?.push(entry);
      lane.next.push(entry.id);
    }
  }

  // Merge conflicts between several entries sharing one station, bidirectional.
  for (const group of entriesByStation) {
    for (let a = 0; a < group.length; a++) {
      for (let b = a + 1; b < group.length; b++) {
        const ea = group[a];
        const eb = group[b];
        if (!ea || !eb) continue;
        ea.conflicts.push({ path: eb.id, type: 'merge' });
        eb.conflicts.push({ path: ea.id, type: 'merge' });
      }
    }
  }

  // ---------------------------------------------------------------------
  // Exits: one per departure lane, leaving the section that ends at its
  // station.
  // ---------------------------------------------------------------------
  const exitsByUpstream: ConnectorPath[][] = Array.from({ length: n }, () => []);
  for (let i = 0; i < n; i++) {
    const station = stations[i];
    if (!station) continue;
    const prevIdx = (i - 1 + n) % n;
    const upstream = sections[prevIdx];
    if (!upstream) continue;
    const theta = station.bearing;
    const p0 = ringPoint(theta);
    const h0 = ringTangent(theta);

    for (const lane of station.exits) {
      const pts = lane.debugPolyline;
      const p2 = pts?.[0];
      if (!p2) throw new Error(`roundabout ${node.id}: departure lane ${lane.id} has no geometry`);
      const h1 = headingAtStart(pts ?? []);
      const curve = connectorCurve(p0, h0, p2, h1, 16);

      const exit: ConnectorPath = {
        id: `C/${node.id}/ring/${prevIdx}>${lane.id.slice(2)}`,
        kind: 'connector',
        node: node.id,
        from: upstream.id,
        to: lane.id,
        turn: 'right',
        length: round2(polylineLength(curve)),
        speedLimit: TURN_SPEED_LIMIT,
        phase: null,
        stop: false,
        yieldTo: [],
        conflicts: [],
        debugPolyline: curve.map(([x, y]) => [round2(x), round2(y)]),
        next: [lane.id],
        index: 0,
      };
      exitsByUpstream[prevIdx]?.push(exit);
    }
  }

  // Wire each ring section's next: the following section, then every exit
  // that leaves at this section's end point.
  for (let i = 0; i < n; i++) {
    const exits = exitsByUpstream[i] ?? [];
    const section = sections[i];
    if (!section) continue;
    for (const exit of exits) section.next.push(exit.id);
  }

  for (let i = 0; i < n; i++) {
    const section = sections[i];
    if (section) out.push(section);
    for (const entry of entriesByStation[i] ?? []) out.push(entry);
    for (const exit of exitsByUpstream[i] ?? []) out.push(exit);
  }
}
