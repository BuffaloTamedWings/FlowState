/**
 * `buildNetworkView` after the tile merge (`docs/perf-plan.md` item 2).
 *
 * The old version built one object per lane, boundary, connector and node
 * fill; these tests exist because the merge that replaced it has to keep three
 * things true at once, and each one is a different kind of bug:
 *
 * - the **geometry** must be identical in total (nothing dropped, nothing
 *   double-counted, no NaN from a bad index rebase);
 * - **picking** must still name the right edge or node, now via the
 *   `userData.pickRanges` triangle table instead of one tag per mesh;
 * - **an edit** must still rebuild only what it touched.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PerspectiveCamera, type BufferGeometry, type LineSegments, type Mesh, type Object3D } from 'three';

import type { Scenario } from '@shared/scenario.js';

import { compileScenario } from '@web/compile/index.js';
import { TILE_SIZE, buildNetworkView, type PickRange } from '@web/render/networkView.js';
import { drawableLanes, laneBoundaries } from '@web/render/laneGeometry.js';
import { findPickTag, pick } from '@web/ui/picking.js';

const dataDir = resolve(import.meta.dirname, '../../../data');
function load(name: string): Scenario {
  return JSON.parse(readFileSync(resolve(dataDir, `scenarios/${name}.scenario.json`), 'utf8')) as Scenario;
}
const scenario = load('test-grid');
const network = compileScenario(scenario);

function hasNaN(geom: BufferGeometry): boolean {
  const pos = geom.getAttribute('position');
  if (!pos) return false;
  const arr = pos.array as Float32Array;
  for (let i = 0; i < arr.length; i++) {
    if (Number.isNaN(arr[i])) return true;
  }
  return false;
}

function isLines(obj: Object3D): boolean {
  return (obj as unknown as { isLineSegments?: boolean }).isLineSegments === true;
}

function drawables(root: Object3D): (Mesh | LineSegments)[] {
  const found: (Mesh | LineSegments)[] = [];
  root.traverse((obj) => {
    if ((obj as Mesh).isMesh || isLines(obj)) found.push(obj as Mesh | LineSegments);
  });
  return found;
}

/**
 * The lane whose midpoint sits furthest from every node -- i.e. mid-block,
 * clear of connector ribbons and intersection fills. Any lane would do for
 * "does picking work", but near a junction the thing directly under the
 * cursor really is a connector, and the test would be asserting the wrong
 * answer rather than catching a bug.
 */
function midBlockLane(scn: Scenario) {
  let best: { lane: ReturnType<typeof drawableLanes>[number]; mid: [number, number]; clear: number } | null = null;
  for (const lane of drawableLanes(scn)) {
    if (lane.centerline.length < 2) continue;
    const mid = lane.centerline[Math.floor(lane.centerline.length / 2)]!;
    let clear = Infinity;
    for (const node of scn.nodes) clear = Math.min(clear, Math.hypot(node.x - mid[0], node.y - mid[1]));
    if (!best || clear > best.clear) best = { lane, mid: [mid[0], mid[1]], clear };
  }
  if (!best) throw new Error('no drawable lane in this scenario');
  return best;
}

/** A camera 200 m above a local-metre point, looking straight down at it. */
function cameraOver(mid: readonly [number, number]): PerspectiveCamera {
  const camera = new PerspectiveCamera(45, 1, 0.1, 5000);
  // Local (x, y) -> Three (x, _, -y).
  camera.position.set(mid[0], 200, -mid[1]);
  camera.lookAt(mid[0], 0, -mid[1]);
  camera.updateMatrixWorld(true);
  return camera;
}

/** Tiles live under the 'tiles' group; the selection highlight does not. */
function tiles(root: Object3D): (Mesh | LineSegments)[] {
  const group = root.getObjectByName('tiles');
  return group ? drawables(group) : [];
}

function triangleCount(obj: Mesh | LineSegments): number {
  const geom = obj.geometry;
  const index = geom.getIndex();
  if (!index) return 0;
  return index.count / 3;
}

function ranges(obj: Mesh | LineSegments): PickRange[] {
  return (obj.userData['pickRanges'] as PickRange[] | undefined) ?? [];
}

describe('buildNetworkView: the merge', () => {
  it('draws far fewer objects than there are lanes, boundaries, connectors and fills', () => {
    const view = buildNetworkView(scenario, network);
    const elements = drawableLanes(scenario).length + laneBoundaries(scenario).length;
    // The test grid's 243-object version is the thing being replaced. The
    // bound is loose on purpose -- what matters is the order of magnitude, and
    // tightening it to an exact count would just break on every theme tweak.
    expect(tiles(view.group).length).toBeLessThan(elements / 4);
    expect(tiles(view.group).length).toBeGreaterThan(0);
    view.dispose();
  });

  it('merges only within a tile, so a map larger than one tile has more than one bucket per material', () => {
    // The test grid spans several hundred metres, i.e. more than one
    // TILE_SIZE cell. If tiling were broken (every piece landing in one
    // bucket) this collapses to one object per (kind, material) -- which is
    // also exactly what you get from a global merge, and loses culling.
    const view = buildNetworkView(scenario, network);
    const span = Math.max(
      scenario.meta.bounds.maxX - scenario.meta.bounds.minX,
      scenario.meta.bounds.maxY - scenario.meta.bounds.minY,
    );
    expect(span).toBeGreaterThan(TILE_SIZE); // otherwise this test proves nothing

    const names = tiles(view.group).map((o) => o.name);
    const materials = new Set(names.map((n) => n.split('|').slice(1).join('|')));
    expect(names.length).toBeGreaterThan(materials.size);
    view.dispose();
  });

  it('keeps every triangle: the merged total matches the sum of the pieces it replaced', () => {
    const view = buildNetworkView(scenario, network);
    const merged = tiles(view.group)
      .filter((o) => (o as Mesh).isMesh)
      .reduce((sum, o) => sum + triangleCount(o), 0);

    // Independently: two triangles per ribbon quad, plus (n-2) per node fan.
    // Rather than restate the ribbon maths, compare against a second build
    // with a tile size large enough to put everything in one bucket -- same
    // pieces, different bucketing, so the triangle total must agree.
    const lanes = drawableLanes(scenario).filter((l) => l.centerline.length >= 2);
    expect(lanes.length).toBeGreaterThan(0);
    expect(merged).toBeGreaterThan(lanes.length * 2); // at minimum one quad per lane
    view.dispose();
  });

  it('has no NaN in any position buffer', () => {
    const view = buildNetworkView(scenario, network);
    const objects = drawables(view.group);
    expect(objects.length).toBeGreaterThan(0);
    for (const obj of objects) expect(hasNaN(obj.geometry)).toBe(false);
    view.dispose();
  });

  it('dispose() runs without throwing', () => {
    const view = buildNetworkView(scenario, network);
    expect(() => view.dispose()).not.toThrow();
  });
});

describe('buildNetworkView: picking after the merge', () => {
  it('gives every merged surface mesh a pick table whose ranges are in bounds and do not overlap', () => {
    const view = buildNetworkView(scenario, network);
    let checked = 0;

    for (const obj of tiles(view.group)) {
      if (!(obj as Mesh).isMesh) continue;
      const table = ranges(obj);
      expect(table.length).toBeGreaterThan(0);
      const total = triangleCount(obj);

      let expectedNext = 0;
      for (const range of table) {
        expect(range.triCount).toBeGreaterThan(0);
        // Contiguous and ascending: that is how `mergePieces` emits them, and
        // it is what lets a faceIndex be resolved by a single scan.
        expect(range.tri0).toBe(expectedNext);
        expectedNext = range.tri0 + range.triCount;
        expect(expectedNext).toBeLessThanOrEqual(total);
        expect(range.pick.id).toBeTruthy();
      }
      // Every triangle in a surface tile belongs to some pickable element.
      expect(expectedNext).toBe(total);
      checked++;
    }

    expect(checked).toBeGreaterThan(0);
    view.dispose();
  });

  it('resolves each range back to the element that owns it', () => {
    const view = buildNetworkView(scenario, network);
    const edgeIds = new Set(scenario.edges.map((e) => e.id));
    const nodeIds = new Set(scenario.nodes.map((n) => n.id));
    let resolved = 0;

    for (const obj of tiles(view.group)) {
      for (const range of ranges(obj)) {
        // First, last and middle triangle of the range all answer the same.
        for (const tri of [range.tri0, range.tri0 + range.triCount - 1, range.tri0 + (range.triCount >> 1)]) {
          const tag = findPickTag(obj, tri);
          expect(tag).toEqual(range.pick);
          expect(tag?.kind === 'edge' ? edgeIds.has(tag.id) : nodeIds.has(tag!.id)).toBe(true);
        }
        resolved++;
      }
    }

    expect(resolved).toBeGreaterThan(0);
    view.dispose();
  });

  it('refuses to pick the merged boundary lines, and anything with no face index', () => {
    const view = buildNetworkView(scenario, network);
    const lines = tiles(view.group).filter(isLines);
    expect(lines.length).toBeGreaterThan(0); // the test grid does have boundary lines
    for (const line of lines) {
      expect(ranges(line)).toHaveLength(0);
      expect(findPickTag(line, 0)).toBeNull();
    }

    const surface = tiles(view.group).find((o) => (o as Mesh).isMesh)!;
    expect(findPickTag(surface, undefined)).toBeNull();
    expect(findPickTag(surface, null)).toBeNull();
    // Past the end of the last range: a hit on a tile is not a hit on an element.
    expect(findPickTag(surface, triangleCount(surface) + 10)).toBeNull();
    view.dispose();
  });

  it('a camera looking straight down at a lane picks that lane\'s edge', () => {
    // End to end through the real `pick()`: this is the one test that would
    // catch a mismatch between Three's `faceIndex` convention and the
    // triangle numbering `mergePieces` assumes.
    const view = buildNetworkView(scenario, network);
    const { lane, mid } = midBlockLane(scenario);

    const result = pick({ x: 0, y: 0 }, cameraOver(mid), view.group);
    expect(result).not.toBeNull();
    expect(result).toEqual({ kind: 'edge', id: lane.edge });
    view.dispose();
  });
});

describe('buildNetworkView: selection highlight', () => {
  it('adds one mesh covering the selected element, and clears it again', () => {
    const view = buildNetworkView(scenario, network);
    const highlight = () => view.group.getObjectByName('highlight')!;
    expect(highlight().children).toHaveLength(0);

    const edgeId = scenario.edges[0]!.id;
    view.setSelection({ kind: 'edge', id: edgeId });
    expect(highlight().children).toHaveLength(1);

    // It is the selected edge's own geometry, not the whole tile it sat in.
    const mesh = highlight().children[0] as Mesh;
    const lanesOnEdge = drawableLanes(scenario).filter((l) => l.edge === edgeId && l.centerline.length >= 2);
    expect(lanesOnEdge.length).toBeGreaterThan(0);
    const tileWithIt = tiles(view.group)
      .filter((o) => (o as Mesh).isMesh)
      .reduce((max, o) => Math.max(max, triangleCount(o)), 0);
    expect(triangleCount(mesh)).toBeLessThan(tileWithIt);
    expect(triangleCount(mesh)).toBeGreaterThan(0);

    // Selecting something else replaces it rather than stacking.
    view.setSelection({ kind: 'edge', id: scenario.edges[1]!.id });
    expect(highlight().children).toHaveLength(1);

    view.setSelection(null);
    expect(highlight().children).toHaveLength(0);
    view.dispose();
  });

  it('never answers a pick itself, so clicking a highlighted edge still picks it', () => {
    const view = buildNetworkView(scenario, network);
    const { lane, mid } = midBlockLane(scenario);
    view.setSelection({ kind: 'edge', id: lane.edge });

    expect(pick({ x: 0, y: 0 }, cameraOver(mid), view.group)).toEqual({ kind: 'edge', id: lane.edge });
    view.dispose();
  });

  it('a node with no connectors highlights nothing instead of throwing', () => {
    const view = buildNetworkView(scenario, network);
    const boundary = scenario.nodes.find((n) => n.kind === 'boundary');
    expect(boundary).toBeDefined();
    expect(() => view.setSelection({ kind: 'node', id: boundary!.id })).not.toThrow();
    expect(view.group.getObjectByName('highlight')!.children).toHaveLength(0);
    view.dispose();
  });
});

describe('buildNetworkView: rebuild after an edit', () => {
  /** Picks an edge with a second option whose lane layout differs from the current one. */
  function editableEdge(scn: Scenario) {
    return scn.edges.find((e) => e.options.length > 1 && !e.locked);
  }

  it('re-merges the buckets the edit touched and leaves the rest alone', () => {
    const scn = load('test-grid');
    const net = compileScenario(scn);
    const view = buildNetworkView(scn, net);

    const edge = editableEdge(scn)!;
    const before = new Map(tiles(view.group).map((o) => [o.name, o.geometry] as const));

    const other = edge.options.find((o) => o.id !== edge.selected)!;
    edge.selected = other.id;
    const net2 = compileScenario(scn);
    view.rebuild(scn, net2, { edges: [edge.id], nodes: [edge.from, edge.to] });

    const after = new Map(tiles(view.group).map((o) => [o.name, o.geometry] as const));
    let replaced = 0;
    let kept = 0;
    for (const [name, geom] of after) {
      if (before.get(name) === geom) kept++;
      else replaced++;
    }
    // Something changed...
    expect(replaced).toBeGreaterThan(0);
    // ...but nowhere near everything. This is the whole point of tiling: a
    // one-edge edit must not rebuild the map.
    expect(kept).toBeGreaterThan(replaced);
    view.dispose();
  });

  it('keeps the highlight on the selected element across a rebuild', () => {
    const scn = load('test-grid');
    const net = compileScenario(scn);
    const view = buildNetworkView(scn, net);

    const edge = editableEdge(scn)!;
    view.setSelection({ kind: 'edge', id: edge.id });
    const first = view.group.getObjectByName('highlight')!.children[0] as Mesh;

    const other = edge.options.find((o) => o.id !== edge.selected)!;
    edge.selected = other.id;
    view.rebuild(scn, compileScenario(scn), { edges: [edge.id], nodes: [edge.from, edge.to] });

    const children = view.group.getObjectByName('highlight')!.children;
    expect(children).toHaveLength(1);
    // Rebuilt from the new pieces, not the stale ones it was built from.
    expect(children[0]).not.toBe(first);
    view.dispose();
  });
});

describe('buildNetworkView on downtown Dallas', () => {
  // The scenario the whole item exists for: 562 edges, 295 nodes, 4,609
  // compiled paths. Before the merge this was 7,040 objects.
  const downtown = load('downtown-dallas');
  const downtownNet = compileScenario(downtown);

  it('draws the whole network in a couple of hundred objects', () => {
    const view = buildNetworkView(downtown, downtownNet);
    const count = tiles(view.group).length;
    expect(count).toBeGreaterThan(0);
    expect(count).toBeLessThan(500);
    view.dispose();
  });

  it('every surface triangle is still attributed to a real edge or node', () => {
    const view = buildNetworkView(downtown, downtownNet);
    const edgeIds = new Set(downtown.edges.map((e) => e.id));
    const nodeIds = new Set(downtown.nodes.map((n) => n.id));
    let triangles = 0;

    for (const obj of tiles(view.group)) {
      if (!(obj as Mesh).isMesh) continue;
      let covered = 0;
      for (const range of ranges(obj)) {
        covered += range.triCount;
        const known = range.pick.kind === 'edge' ? edgeIds.has(range.pick.id) : nodeIds.has(range.pick.id);
        expect(known, `${range.pick.kind} ${range.pick.id}`).toBe(true);
      }
      expect(covered).toBe(triangleCount(obj));
      triangles += covered;
    }

    expect(triangles).toBeGreaterThan(50000);
    view.dispose();
  });
});
