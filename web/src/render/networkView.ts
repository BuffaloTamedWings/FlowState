/**
 * Assembles the drawable Three.js representation of a compiled network:
 * lane ribbons, connector ribbons, intersection fill polygons and lane
 * boundary lines.
 *
 * ## Why this is tiled rather than one mesh per lane
 *
 * It used to build one `Mesh` per lane ribbon, one `LineSegments` per lane
 * boundary, one `Mesh` per connector and one fill per node, each parented
 * under an `edge/{id}` or `node/{id}` subgroup. On the test grid that is 243
 * objects and nobody noticed. Downtown Dallas is **7,040 objects holding
 * 106 k triangles** -- 6,319 `BufferGeometry` objects, ~19,000 GL buffer
 * creations on first draw -- which is the worst possible shape for WebGL:
 * 106 k triangles is nothing, 7,000 draw calls is everything
 * (`docs/perf-plan.md` item 2).
 *
 * So geometry is built as flat **pieces** (plain typed arrays, no Three
 * objects) and merged into one mesh per **(spatial tile, material)** bucket.
 * Tiles are `TILE_SIZE`-metre cells keyed off each piece's centroid in local
 * metres. Tiling rather than one mesh per material buys two things a single
 * global merge would not:
 *
 * - **Frustum culling still works.** A merged tile has a real bounding sphere
 *   covering a 200 m square, so panning in close drops most of the map.
 *   (A whole-network mesh would always be on screen, like the car meshes.)
 * - **An edit stays cheap.** `rebuild()` regenerates the touched edges' and
 *   nodes' pieces and re-merges only the buckets those pieces touch, instead
 *   of the whole network.
 *
 * ## Picking and highlighting, after the merge
 *
 * Merging dissolves the per-mesh `userData.pick` tag the old
 * `web/src/ui/picking.ts` relied on, and the per-edge subgroup that
 * `ui/highlight.ts` swapped materials on. Both are replaced here:
 *
 * - every merged surface mesh carries `userData.pickRanges`, a triangle-range
 *   -> `PickTag` table, which `picking.ts` reads off `hit.faceIndex`. Exact,
 *   elevation included, and it raycasts a few dozen objects instead of 7,000.
 * - `setSelection` builds **one throwaway mesh** for the selected element from
 *   the pieces it already has, rather than re-tinting anything.
 *
 * Boundary lines are deliberately **not** pickable any more: they are a pixel
 * wide and sit directly on top of the lane ribbon that answers for the same
 * edge, so nothing is lost.
 */

import {
  BufferGeometry,
  Float32BufferAttribute,
  Group,
  LineSegments,
  Mesh,
  MeshLambertMaterial,
  Uint32BufferAttribute,
  type Object3D,
} from 'three';
import type { Point2, Polyline } from '@shared/common.js';
import type { CompiledNetwork } from '@shared/network.js';
import type { Scenario } from '@shared/scenario.js';

import { Z, writeThree } from './coords.js';
import { ribbonBuffers } from './ribbon.js';
import { buildFootprintIndex, nodeFootprint, type FootprintIndex } from './hull.js';
import { drawableLanes, laneBoundaries, type DrawableLane, type LaneBoundary } from './laneGeometry.js';
import { lineMaterials, surfaceMaterials } from './materials.js';
import { subscribeTheme, theme } from './theme.js';

/** What a pickable triangle range resolves to (see `web/src/ui/picking.ts`). */
export interface PickTag {
  kind: 'edge' | 'node';
  id: string;
}

/**
 * A half-open triangle range of a merged mesh, and what clicking it selects.
 * Stored on the mesh as `userData.pickRanges`.
 */
export interface PickRange {
  /** First triangle index (i.e. `hit.faceIndex`) in the range. */
  tri0: number;
  triCount: number;
  pick: PickTag;
}

/**
 * Edge length in metres of one merge tile.
 *
 * Measured on downtown Dallas (1442 x 1803 m): 200 m gives 420 objects,
 * 300 m gives 208, 400 m gives 140, 600 m gives 90. 400 m is the knee -- a
 * 4x5 grid of tiles, so culling still drops most of the map when the camera
 * comes in close, while the whole network is 140 draw calls instead of 7,040.
 */
export const TILE_SIZE = 400;

export interface NetworkView {
  group: Group;
  /** Regenerates and re-merges only the named edges and nodes. */
  rebuild(scenario: Scenario, network: CompiledNetwork, touched: { edges: string[]; nodes: string[] }): void;
  /** Draws the selection highlight over one element, or clears it with `null`. */
  setSelection(tag: PickTag | null): void;
  dispose(): void;
}

// ---------------------------------------------------------------------------
// Pieces: geometry as plain arrays, before any Three.js object exists
// ---------------------------------------------------------------------------

/**
 * One drawable fragment -- a lane ribbon, a connector ribbon, a node fill, or
 * one boundary polyline. Positions are already in Three space with the layer
 * epsilon applied, so merging is pure concatenation.
 */
interface Piece {
  /** Triangles (`Mesh`) or segment pairs (`LineSegments`). */
  kind: 'surface' | 'line';
  /** Key into `surfaceMaterials` or `lineMaterials`. */
  material: string;
  positions: Float32Array;
  /** Triangle indices for `surface`; `null` for `line` (segments are consecutive pairs). */
  indices: Uint32Array | null;
  /**
   * What clicking this selects, or `null` for a piece that is not pickable.
   * Only `surface` pieces can be: a pick resolves through a *triangle* range,
   * and a `line` piece has no triangles, so boundary lines are unpickable by
   * construction rather than by policy.
   */
  pick: PickTag | null;
  /** Merge-bucket tile, from the piece's centroid in local metres. */
  tile: string;
}

/** The tile key for a point in local metres. */
function tileKeyAt(x: number, y: number): string {
  return `${Math.floor(x / TILE_SIZE)},${Math.floor(y / TILE_SIZE)}`;
}

/** The tile key for a local-metre polyline or polygon, from its mean point. */
function tileKeyOf(points: readonly Point2[]): string {
  if (points.length === 0) return '0,0';
  let sx = 0;
  let sy = 0;
  for (const p of points) {
    sx += p[0];
    sy += p[1];
  }
  return tileKeyAt(sx / points.length, sy / points.length);
}

function bucketKey(tile: string, kind: Piece['kind'], material: string): string {
  return `${tile}|${kind}|${material}`;
}

// ---------------------------------------------------------------------------
// Geometry helpers (unchanged maths; they now return arrays, not geometries)
// ---------------------------------------------------------------------------

/** Linear interpolation of `n` z values from `zStart` to `zEnd`, by index fraction. */
function lerpZ(n: number, zStart: number, zEnd: number): number[] {
  if (n <= 1) return [zStart];
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    out.push(zStart + (zEnd - zStart) * t);
  }
  return out;
}

/** Maps local-meter ribbon positions into Three space, adding a render-layer epsilon to each vertex's physical height. */
function toThreePositions(positions: Float32Array, zEpsilon: number): Float32Array {
  const n = positions.length / 3;
  const out = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const base = i * 3;
    const x = positions[base] ?? 0;
    const y = positions[base + 1] ?? 0;
    const z = positions[base + 2] ?? 0;
    writeThree(out, base, x, y, z + zEpsilon);
  }
  return out;
}

/** One pair of vertices per polyline segment, ready for `LineSegments`. */
function lineSegmentPositions(points: Polyline, z: number[], zEpsilon: number): Float32Array {
  const segCount = Math.max(0, points.length - 1);
  const positions = new Float32Array(segCount * 2 * 3);
  for (let i = 0; i < segCount; i++) {
    const a = points[i];
    const b = points[i + 1];
    const za = (z[i] ?? 0) + zEpsilon;
    const zb = (z[i + 1] ?? 0) + zEpsilon;
    if (!a || !b) continue;
    writeThree(positions, i * 6, a[0], a[1], za);
    writeThree(positions, i * 6 + 3, b[0], b[1], zb);
  }
  return positions;
}

/**
 * Fan-triangulates a convex polygon (already CCW in local x/y) at a flat
 * height, in **local** metres -- the caller runs the result through
 * `toThreePositions` like every other piece, so the coordinate mapping
 * happens exactly once.
 */
function fanArrays(polygon: Point2[], z: number): { positions: Float32Array; indices: Uint32Array } | null {
  if (polygon.length < 3) return null;
  const positions = new Float32Array(polygon.length * 3);
  for (let i = 0; i < polygon.length; i++) {
    const p = polygon[i];
    if (!p) continue;
    positions[i * 3] = p[0];
    positions[i * 3 + 1] = p[1];
    positions[i * 3 + 2] = z;
  }
  const indices = new Uint32Array((polygon.length - 2) * 3);
  for (let i = 1, k = 0; i < polygon.length - 1; i++, k += 3) {
    indices[k] = 0;
    indices[k + 1] = i;
    indices[k + 2] = i + 1;
  }
  return { positions, indices };
}

// ---------------------------------------------------------------------------
// Piece builders
// ---------------------------------------------------------------------------

/** Every piece belonging to one edge: its lane ribbons and boundary lines. */
function edgePieces(
  edgeId: string,
  lanesByEdge: Map<string, DrawableLane[]>,
  boundariesByEdge: Map<string, LaneBoundary[]>,
): Piece[] {
  const pieces: Piece[] = [];
  const pick: PickTag = { kind: 'edge', id: edgeId };

  for (const dl of lanesByEdge.get(edgeId) ?? []) {
    if (dl.centerline.length < 2) continue; // setback ate the whole lane
    const buffers = ribbonBuffers(dl.centerline, dl.width, dl.z);
    pieces.push({
      kind: 'surface',
      material: dl.type,
      positions: toThreePositions(buffers.positions, Z.lane),
      indices: buffers.indices,
      pick,
      tile: tileKeyOf(dl.centerline),
    });
  }

  for (const boundary of boundariesByEdge.get(edgeId) ?? []) {
    if (boundary.points.length < 2) continue;
    pieces.push({
      kind: 'line',
      material: boundary.kind,
      positions: lineSegmentPositions(boundary.points, boundary.z, Z.laneLine),
      indices: null,
      // A one-pixel line sitting directly on top of the lane ribbon that
      // already answers for this edge, and with no triangles to attribute a
      // pick to in any case (see `Piece.pick`).
      pick: null,
      tile: tileKeyOf(boundary.points),
    });
  }

  return pieces;
}

/**
 * Every piece belonging to one node: its connector ribbons and intersection
 * fill. Empty for a node with no connectors (e.g. a boundary node).
 *
 * `index` is `hull.ts`'s `FootprintIndex`, built once per `repopulate` and
 * shared: it answers both "which connectors are at this node" and
 * `nodeFootprint`'s own path lookup, each of which used to be rebuilt from
 * scratch per node (295 x 4,609 paths on downtown).
 */
function nodePieces(
  nodeId: string,
  network: CompiledNetwork,
  index: FootprintIndex,
  laneZById: Map<string, number[]>,
): Piece[] {
  const connectorsAt = index.connectorsByNode.get(nodeId) ?? [];
  if (connectorsAt.length === 0) return [];

  const pieces: Piece[] = [];
  const pick: PickTag = { kind: 'node', id: nodeId };

  // Connector ribbons: width `theme.roads.connectorWidth`, z lerped from the
  // end-z of the lane they leave to the start-z of the lane they enter.
  // Missing debugPolyline (the in-memory handoff strips it) is skipped
  // quietly, not an error.
  for (const path of connectorsAt) {
    const poly = path.debugPolyline;
    if (!poly || poly.length < 2) continue;
    const fromZArr = laneZById.get(path.from);
    const toZArr = laneZById.get(path.to);
    const zStart = fromZArr && fromZArr.length > 0 ? (fromZArr[fromZArr.length - 1] ?? 0) : 0;
    const zEnd = toZArr && toZArr.length > 0 ? (toZArr[0] ?? 0) : 0;
    const z = lerpZ(poly.length, zStart, zEnd);
    const buffers = ribbonBuffers(poly, theme.roads.connectorWidth, z);
    pieces.push({
      kind: 'surface',
      material: 'connector',
      positions: toThreePositions(buffers.positions, Z.connector),
      indices: buffers.indices,
      pick,
      tile: tileKeyOf(poly),
    });
  }

  // Intersection fill: convex hull of the node's connector geometry,
  // fan-triangulated at the mean elevation of its source points.
  const polygon = nodeFootprint(network, nodeId, index);
  if (polygon.length >= 3) {
    const srcZs: number[] = [];
    for (const c of connectorsAt) {
      const fromZArr = laneZById.get(c.from);
      const toZArr = laneZById.get(c.to);
      const fZ = fromZArr && fromZArr.length > 0 ? (fromZArr[fromZArr.length - 1] ?? 0) : 0;
      const tZ = toZArr && toZArr.length > 0 ? (toZArr[0] ?? 0) : 0;
      srcZs.push(fZ, tZ);
      if (c.debugPolyline && c.debugPolyline.length > 0) {
        for (const z of lerpZ(c.debugPolyline.length, fZ, tZ)) srcZs.push(z);
      }
    }
    const meanZ = srcZs.length > 0 ? srcZs.reduce((a, b) => a + b, 0) / srcZs.length : 0;

    const arrays = fanArrays(polygon, meanZ);
    if (arrays) {
      pieces.push({
        kind: 'surface',
        material: 'nodeFill',
        positions: toThreePositions(arrays.positions, Z.nodeFill),
        indices: arrays.indices,
        pick,
        tile: tileKeyOf(polygon),
      });
    }
  }

  return pieces;
}

function groupByEdge<T extends { edge: string }>(items: T[]): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const arr = map.get(item.edge);
    if (arr) arr.push(item);
    else map.set(item.edge, [item]);
  }
  return map;
}

// ---------------------------------------------------------------------------
// Merging
// ---------------------------------------------------------------------------

/**
 * Concatenates `pieces` into one geometry, rebasing each piece's indices onto
 * the growing vertex buffer. All pieces in a bucket share a `kind` and a
 * material by construction, so there is nothing to reconcile.
 *
 * Also returns the triangle-range -> `PickTag` table for surfaces. Ranges are
 * emitted in draw order and are contiguous, so `picking.ts` can resolve a
 * `faceIndex` with a scan.
 */
function mergePieces(pieces: Piece[]): { geometry: BufferGeometry; ranges: PickRange[] } {
  let vertexCount = 0;
  let indexCount = 0;
  for (const piece of pieces) {
    vertexCount += piece.positions.length / 3;
    indexCount += piece.indices ? piece.indices.length : 0;
  }

  const positions = new Float32Array(vertexCount * 3);
  const indices = indexCount > 0 ? new Uint32Array(indexCount) : null;
  const ranges: PickRange[] = [];

  let vertexBase = 0;
  let indexAt = 0;
  for (const piece of pieces) {
    positions.set(piece.positions, vertexBase * 3);
    if (piece.indices && indices) {
      if (piece.pick) {
        ranges.push({ tri0: indexAt / 3, triCount: piece.indices.length / 3, pick: piece.pick });
      }
      for (let i = 0; i < piece.indices.length; i++) {
        indices[indexAt + i] = (piece.indices[i] ?? 0) + vertexBase;
      }
      indexAt += piece.indices.length;
    }
    vertexBase += piece.positions.length / 3;
  }

  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Float32BufferAttribute(positions, 3));
  if (indices) {
    geometry.setIndex(new Uint32BufferAttribute(indices, 1));
    geometry.computeVertexNormals();
  }
  return { geometry, ranges };
}

function surfaceMaterial(key: string): MeshLambertMaterial {
  const found = (surfaceMaterials as Record<string, MeshLambertMaterial | undefined>)[key];
  if (!found) throw new Error(`networkView: no surface material for "${key}"`);
  return found;
}

function lineMaterial(key: string) {
  const found = (lineMaterials as Record<string, (typeof lineMaterials)['edge'] | undefined>)[key];
  if (!found) throw new Error(`networkView: no line material for "${key}"`);
  return found;
}

// ---------------------------------------------------------------------------
// The view
// ---------------------------------------------------------------------------

export function buildNetworkView(scenario: Scenario, network: CompiledNetwork): NetworkView {
  /** `edge/{id}` or `node/{id}` -> the pieces it owns, so `rebuild` can drop exactly those. */
  const piecesByOwner = new Map<string, Piece[]>();
  /** Bucket key -> the merged object currently drawing it. */
  const buckets = new Map<string, Mesh | LineSegments>();

  const tilesGroup = new Group();
  tilesGroup.name = 'tiles';
  const highlightGroup = new Group();
  highlightGroup.name = 'highlight';

  const group = new Group();
  group.name = 'network';
  group.add(tilesGroup, highlightGroup);

  /**
   * One material for the whole selection highlight. `setSelection` builds a
   * throwaway mesh rather than re-tinting the merged tiles, which cannot be
   * tinted per element.
   */
  const highlightMaterial = new MeshLambertMaterial({
    color: theme.roads.carColor,
    emissive: theme.roads.highlightEmissiveColor,
    emissiveIntensity: theme.roads.highlightIntensity,
  });
  const unsubscribe = subscribeTheme(() => {
    highlightMaterial.color.setHex(theme.roads.carColor);
    highlightMaterial.emissive.setHex(theme.roads.highlightEmissiveColor);
    highlightMaterial.emissiveIntensity = theme.roads.highlightIntensity;
  });

  let selected: PickTag | null = null;
  let highlightMesh: Mesh | null = null;

  function ownerKey(kind: 'edge' | 'node', id: string): string {
    return `${kind}/${id}`;
  }

  /** Rebuilds the merged object for one bucket from `members`, the pieces that now fall in it. */
  function remergeBucket(key: string, members: Piece[]): void {
    const old = buckets.get(key);
    if (old) {
      tilesGroup.remove(old);
      old.geometry.dispose();
      buckets.delete(key);
    }
    if (members.length === 0) return;

    const first = members[0]!;
    const { geometry, ranges } = mergePieces(members);
    let object: Mesh | LineSegments;
    if (first.kind === 'surface') {
      const mesh = new Mesh(geometry, surfaceMaterial(first.material));
      mesh.receiveShadow = true;
      // The tile's bounding sphere really does cover its own geometry (unlike
      // an InstancedMesh's), so culling is correct and worth having.
      mesh.userData['pickRanges'] = ranges;
      object = mesh;
    } else {
      object = new LineSegments(geometry, lineMaterial(first.material));
    }
    object.name = key;
    buckets.set(key, object);
    tilesGroup.add(object);
  }

  /** Replaces the pieces of the named owners, then re-merges every bucket either version touched. */
  function repopulate(scn: Scenario, net: CompiledNetwork, edgeIds: string[], nodeIds: string[]): void {
    const dirty = new Set<string>();

    const collect = (pieces: Piece[] | undefined): void => {
      for (const piece of pieces ?? []) dirty.add(bucketKey(piece.tile, piece.kind, piece.material));
    };

    for (const edgeId of edgeIds) collect(piecesByOwner.get(ownerKey('edge', edgeId)));
    for (const nodeId of nodeIds) collect(piecesByOwner.get(ownerKey('node', nodeId)));

    const footprints = buildFootprintIndex(net);
    const lanes = drawableLanes(scn);
    const lanesByEdge = groupByEdge(lanes);
    const boundariesByEdge = groupByEdge(laneBoundaries(scn));
    const laneZById = new Map<string, number[]>();
    for (const dl of lanes) laneZById.set(dl.id, dl.z);

    for (const edgeId of edgeIds) {
      const pieces = edgePieces(edgeId, lanesByEdge, boundariesByEdge);
      piecesByOwner.set(ownerKey('edge', edgeId), pieces);
      collect(pieces);
    }
    for (const nodeId of nodeIds) {
      const pieces = nodePieces(nodeId, net, footprints, laneZById);
      piecesByOwner.set(ownerKey('node', nodeId), pieces);
      collect(pieces);
    }

    // One pass over every piece to index them by bucket, rather than a scan
    // per dirty bucket. Initial population dirties every bucket there is.
    const byBucket = new Map<string, Piece[]>();
    for (const pieces of piecesByOwner.values()) {
      for (const piece of pieces) {
        const key = bucketKey(piece.tile, piece.kind, piece.material);
        const arr = byBucket.get(key);
        if (arr) arr.push(piece);
        else byBucket.set(key, [piece]);
      }
    }

    for (const key of dirty) remergeBucket(key, byBucket.get(key) ?? []);
  }

  function clearHighlight(): void {
    if (!highlightMesh) return;
    highlightGroup.remove(highlightMesh);
    highlightMesh.geometry.dispose();
    highlightMesh = null;
  }

  function setSelection(tag: PickTag | null): void {
    clearHighlight();
    selected = tag;
    if (!tag) return;

    // Surfaces only: a highlighted lane ribbon reads clearly on its own, and
    // the boundary lines would need a second object with a line material.
    const pieces = (piecesByOwner.get(ownerKey(tag.kind, tag.id)) ?? []).filter((p) => p.kind === 'surface');
    if (pieces.length === 0) return;

    const { geometry } = mergePieces(pieces);
    const mesh = new Mesh(geometry, highlightMaterial);
    // Lifted clear of the lane markings so the highlight is never hidden by
    // the very lines drawn on top of the surface being highlighted.
    mesh.position.y = Z.highlight - Z.lane;
    // The highlight sits exactly on the geometry it copies, so a raycast hits
    // both. `picking.ts` skips anything with no `pickRanges`, but there is no
    // reason to make it test these triangles at all.
    mesh.raycast = () => {};
    highlightMesh = mesh;
    highlightGroup.add(mesh);
  }

  repopulate(
    scenario,
    network,
    scenario.edges.map((e) => e.id),
    scenario.nodes.map((n) => n.id),
  );

  return {
    group,
    rebuild(scn: Scenario, net: CompiledNetwork, touched: { edges: string[]; nodes: string[] }): void {
      repopulate(scn, net, touched.edges, touched.nodes);
      // The selected element's pieces are new objects now, so the highlight
      // mesh is built from stale geometry until it is rebuilt.
      if (selected) setSelection(selected);
    },
    setSelection,
    dispose(): void {
      unsubscribe();
      clearHighlight();
      highlightMaterial.dispose();
      for (const object of buckets.values()) object.geometry.dispose();
      buckets.clear();
      piecesByOwner.clear();
    },
  };
}

/** Every merged surface mesh under `root` that carries a pick table. Exported for tests and `picking.ts`. */
export function pickRangesOf(object: Object3D): PickRange[] | null {
  const ranges = object.userData['pickRanges'] as PickRange[] | undefined;
  return ranges ?? null;
}
