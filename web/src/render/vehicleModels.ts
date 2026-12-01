/**
 * Loads the vendored Kenney "Car Kit" GLBs (`web/public/models/vehicles/*.glb`,
 * CC0) and turns each one into a small set of merged, per-material meshes that
 * `render/cars.ts` can instance for real-looking vehicles instead of plain
 * boxes.
 *
 * The kit's GLBs carry no textures at all -- every material is a flat glTF
 * `baseColorFactor`. That's exactly what makes flattening-by-material safe:
 * there is no UV-dependent look to lose, so collapsing a model's many little
 * meshes (body + four wheel instances) down to one merged mesh per material
 * name is a pure win for draw-call count with nothing given up visually.
 *
 * Nothing in this file touches the DOM or depends on a renderer being present
 * except the network fetch inside `loadVehicleModels` -- `flattenToGroups` and
 * `normalizeGroups` are plain geometry math and are exercised directly in
 * `web/test/render/vehicleModels.test.ts` without WebGL.
 */

import type { BufferGeometry, Mesh, Object3D } from 'three';
import { Box3, Color, Float32BufferAttribute, Matrix4, Vector3 } from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

import { VEHICLE_TYPES } from '@shared/vehicles.js';

// ---------------------------------------------------------------------------
// Flattening
// ---------------------------------------------------------------------------

/** One merged mesh's worth of geometry, keyed by the glTF material it came from. */
export interface MaterialGroup {
  /** glTF material name, e.g. 'paintRed', 'lightBack', 'carTire'. */
  materialName: string;
  geometry: BufferGeometry;
  /** The material's own base colour, so a group with no per-instance tint still looks right. */
  color: Color;
}

/** Material name used for any mesh whose material (or array slot) has no name. */
const UNNAMED_MATERIAL = '_unnamed';

/**
 * These models are untextured, so UVs (and any other attribute beyond
 * position/normal -- vertex colour, tangents, skin weights) are dead weight.
 * `mergeGeometries` also requires every geometry being merged to share
 * exactly the same attribute set, and Kenney's meshes don't all agree on
 * which extras they carry, so dropping down to this common subset first is
 * what makes the merge possible at all, not just smaller.
 */
function toPositionNormalOnly(geometry: BufferGeometry): BufferGeometry {
  // De-index first. A glTF mesh with several primitives (one per material)
  // shares ONE vertex buffer across all of them -- each primitive is just a
  // different index buffer into the same positions. Kenney's car bodies are
  // exactly that: eight materials, all indexing the same 952 vertices. Clone
  // such a primitive as-is and its `position` attribute still describes the
  // whole car, so every material group reports the whole car's bounding box
  // even though it only draws its own triangles. That silently breaks
  // anything that reasons about a group's extent (frustum culling, and the
  // headlight-vs-taillight orientation check in the asset test), and carries
  // 8x the vertices needed. `toNonIndexed` expands each primitive to just the
  // vertices it actually references.
  const source = geometry.index ? geometry.toNonIndexed() : geometry;
  const clone = source === geometry ? geometry.clone() : source;
  for (const name of Object.keys(clone.attributes)) {
    if (name === 'position' || name === 'normal') continue;
    clone.deleteAttribute(name);
  }
  return clone;
}

function colorFromMaterial(material: unknown): Color {
  const maybeColor = (material as { color?: unknown } | null)?.color;
  if (maybeColor instanceof Color) return maybeColor.clone();
  return new Color(0xffffff);
}

function nameFromMaterial(material: unknown): string {
  const name = (material as { name?: unknown } | null)?.name;
  return typeof name === 'string' && name.length > 0 ? name : UNNAMED_MATERIAL;
}

/**
 * Walks `root`'s subtree, bakes every mesh's world transform into its
 * geometry (so the four separately-placed wheel nodes all end up as the same
 * wheel geometry, just repeated at the right spots in one shared space), and
 * groups the results by glTF material name.
 *
 * Multi-material meshes (a `material` array) are not expected anywhere in
 * this kit -- every model we vendor uses one material per mesh -- so rather
 * than silently doing something subtly wrong with them, this throws a clear
 * error naming the offending mesh. If a future asset needs it, split by
 * `geometry.groups` at that point.
 */
export function flattenToGroups(root: Object3D): MaterialGroup[] {
  root.updateMatrixWorld(true);

  const byMaterial = new Map<string, { color: Color; geometries: BufferGeometry[] }>();

  root.traverse((node) => {
    const mesh = node as Mesh;
    if (!('isMesh' in mesh) || !mesh.isMesh) return;

    if (Array.isArray(mesh.material)) {
      throw new Error(
        `flattenToGroups: mesh "${mesh.name}" has an array of ${mesh.material.length} materials; ` +
          'this kit is not expected to use multi-material meshes. Add geometry-group splitting here ' +
          'if a new asset needs it.',
      );
    }

    const baked = mesh.geometry.clone();
    baked.applyMatrix4(mesh.matrixWorld);
    const reduced = toPositionNormalOnly(baked);

    const materialName = nameFromMaterial(mesh.material);
    let entry = byMaterial.get(materialName);
    if (!entry) {
      entry = { color: colorFromMaterial(mesh.material), geometries: [] };
      byMaterial.set(materialName, entry);
    }
    entry.geometries.push(reduced);
  });

  const groups: MaterialGroup[] = [];
  for (const [materialName, entry] of byMaterial) {
    const merged = mergeGeometries(entry.geometries, false);
    if (!merged) {
      throw new Error(`flattenToGroups: failed to merge geometries for material "${materialName}"`);
    }
    groups.push({ materialName, geometry: merged, color: entry.color });
  }

  // Deterministic output order -- this repo cares a lot about determinism,
  // and Map iteration order (insertion order) is otherwise at the mercy of
  // the glTF's node order.
  groups.sort((a, b) => a.materialName.localeCompare(b.materialName));
  return groups;
}

// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

export interface NormalizeOptions {
  /** Reserved for future use; no options yet. */
  _unused?: never;
}

/**
 * Mutates `groups`' geometries in place so the combined model sits centred on
 * x/z, resting on y = 0, with its forward (z) extent and lateral (x) extent
 * both exactly 1 -- a canonical unit box the caller can then scale by
 * `(type.width, type.width, type.length)` to get a real vehicle size.
 *
 * Y is deliberately scaled by the **lateral** (x) factor, not the length (z)
 * factor, even though the caller will stretch z to match `type.length`.
 * Matching z to length is mandatory: the engine spaces cars using that exact
 * number for car-following gaps, so the rendered model's bumper-to-bumper
 * length must agree with it exactly. But Kenney's kit is a stylised, chunky
 * toy-car style -- short and wide for its height compared to a real vehicle.
 * If height were scaled by the same (length) factor, a box truck modelled at
 * length-to-height ratio ~1.3 would end up roughly `9 / 3.15 * 2.4 ≈ 6.9 m`
 * tall once stretched to a real truck's 9 m length -- a skyscraper on wheels.
 * Driving height off the lateral factor instead keeps the model's own
 * cross-section proportions (how tall it looks relative to how wide),
 * yielding sane results (sedan ≈ 1.68 m tall, delivery ≈ 3.84 m tall for
 * their real widths). The cost is that models get stretched somewhat along
 * their length to hit the mandated length -- invisible on a stylised kit at
 * city-overview camera distance.
 */
export function normalizeGroups(groups: MaterialGroup[], _opts?: NormalizeOptions): void {
  if (groups.length === 0) return;

  const bbox = new Box3();
  for (const group of groups) {
    group.geometry.computeBoundingBox();
    const gbox = group.geometry.boundingBox;
    if (gbox) bbox.union(gbox);
  }
  if (bbox.isEmpty()) return;

  const size = bbox.getSize(new Vector3());
  const center = bbox.getCenter(new Vector3());

  const EPS = 1e-9;
  const lateralExtent = size.x > EPS ? size.x : 1;
  const forwardExtent = size.z > EPS ? size.z : 1;
  const lateralScale = 1 / lateralExtent;
  const forwardScale = 1 / forwardExtent;

  // Translate first (centre x/z, drop to y = 0), then scale each axis by its
  // own factor -- x and z by the extent that makes that axis hit 1, y by the
  // *lateral* factor per the comment above.
  for (const group of groups) {
    const geometry = group.geometry;
    geometry.translate(-center.x, -bbox.min.y, -center.z);
    // Turn the model to face +Z. Kenney's kit is authored **-Z forward** (the
    // usual glTF/OpenGL "forward is -Z" convention): measured on every
    // vendored model, the `lightFront` material sits at negative z and
    // `lightBack` at positive z. The length axis alone does NOT tell you
    // which end is the nose, which is how this was first got wrong -- cars
    // drove backwards in the browser while every size assertion still passed,
    // because a box is symmetric and the bounding box is identical either
    // way. `vehicleModels` therefore owns the fix, so the canonical model
    // space it hands to `cars.ts` really is +Z forward and `cars.ts`'s yaw
    // formula (correct for the x=east/y=north convention) needs no fudge.
    // `assets.test.ts` pins this against the real GLBs.
    geometry.applyMatrix4(new Matrix4().makeRotationY(Math.PI));
    scaleNonUniform(geometry, lateralScale, lateralScale, forwardScale);
  }
}

// Scaling a BufferGeometry non-uniformly per axis isn't a single built-in
// call, so this just builds the scale matrix directly.
function scaleNonUniform(geometry: BufferGeometry, sx: number, sy: number, sz: number): void {
  geometry.applyMatrix4(new Matrix4().makeScale(sx, sy, sz));
}

// ---------------------------------------------------------------------------
// Deterministic model choice
// ---------------------------------------------------------------------------

/** Body shapes a plain car may be drawn with, for visual variety. */
export const CAR_MODELS = ['sedan', 'suv', 'hatchbackSports', 'van', 'taxi'] as const;

/**
 * Integer xorshift/multiply mix, deliberately NOT `Math.random()`. This repo
 * requires that the same network + preset + seed render identically on every
 * run (see CLAUDE.md "Determinism matters"), and a vehicle's body shape is
 * part of that: if it were random per-run, a screenshot or a bug report
 * taken on one run wouldn't match what the next run shows for the same car.
 * `vehicleId` is a stable per-car integer from the engine, so hashing it is
 * enough to get varied-looking, repeatable results with no state at all.
 */
function hashInt(n: number): number {
  let x = n | 0;
  x ^= x << 13;
  x ^= x >>> 17;
  x ^= x << 5;
  // Fold through an odd multiplier to spread low bits better than the
  // xorshift alone, then force unsigned so % below never sees a negative.
  x = Math.imul(x, 0x45d9f3b);
  x ^= x >>> 16;
  return x >>> 0;
}

/** Picks which vendored model a given vehicle instance renders as. */
export function modelNameFor(typeId: string, vehicleId: number): string {
  if (typeId === 'truck') return 'delivery';
  if (typeId === 'semi') return 'truckFlat';
  const index = hashInt(vehicleId) % CAR_MODELS.length;
  // CAR_MODELS is a non-empty readonly tuple, so this index is always valid;
  // the `??` is only to satisfy noUncheckedIndexedAccess.
  return CAR_MODELS[index] ?? CAR_MODELS[0];
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

export interface VehicleModel {
  name: string;
  groups: MaterialGroup[];
}

export interface VehicleModelSet {
  get(name: string): VehicleModel | undefined;
  dispose(): void;
}

/**
 * Loads every distinct model name reachable from `VEHICLE_TYPES` (via
 * `modelNameFor`) plus every entry in `CAR_MODELS`, in parallel, flattening
 * and normalizing each into a `VehicleModel`. Rejects with a descriptive
 * error on any failure -- the caller (`render/cars.ts`, in a later step) is
 * expected to fall back to plain boxes rather than this module swallowing
 * the error itself.
 */
export async function loadVehicleModels(basePath = '/models/vehicles'): Promise<VehicleModelSet> {
  const names = new Set<string>(CAR_MODELS);
  for (const type of VEHICLE_TYPES) {
    // vehicleId doesn't matter for truck/semi (they're not hashed), and 0 is
    // a harmless stand-in for the car case -- we only want the *name space*
    // here, not any particular instance's choice.
    names.add(modelNameFor(type.id, 0));
  }

  const loader = new GLTFLoader();
  const entries = await Promise.all(
    Array.from(names, async (name) => {
      const url = `${basePath}/${name}.glb`;
      let gltf;
      try {
        gltf = await loader.loadAsync(url);
      } catch (err) {
        throw new Error(`loadVehicleModels: failed to load "${url}": ${String(err)}`);
      }
      const groups = flattenToGroups(gltf.scene);
      normalizeGroups(groups);
      const model: VehicleModel = { name, groups };
      return model;
    }),
  );

  const byName = new Map(entries.map((model) => [model.name, model]));

  return {
    get(name: string) {
      return byName.get(name);
    },
    dispose() {
      for (const model of byName.values()) {
        for (const group of model.groups) {
          group.geometry.dispose();
        }
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Vertex-colour merge
// ---------------------------------------------------------------------------

/**
 * Collapses several `MaterialGroup`s into **one** geometry whose per-vertex
 * `color` attribute carries each group's flat material colour, so a single
 * `MeshLambertMaterial({ vertexColors: true })` draws all of them at once.
 * The same trick `scenery.ts` uses for 471 buildings.
 *
 * This is the fix for the cost measured in `docs/perf-plan.md`: one
 * `InstancedMesh` per (model, material) meant 63 of them, i.e. 63 draw calls
 * **and** 63 separate `count` values to keep in step. Kenney's kit is
 * untextured -- every material is a flat `baseColorFactor` -- so a vertex
 * colour reproduces it exactly and nothing is given up visually.
 *
 * Returns `null` for an empty group list (a model with nothing but a brake
 * light, which the caller keeps separate). The returned geometry is freshly
 * allocated and **owned by the caller**; the inputs are untouched.
 */
export function bakeVertexColors(groups: MaterialGroup[]): BufferGeometry | null {
  if (groups.length === 0) return null;

  const parts = groups.map((group) => {
    const geometry = group.geometry.clone();
    const position = geometry.getAttribute('position');
    const colors = new Float32Array(position.count * 3);
    for (let i = 0; i < position.count; i++) {
      colors[i * 3] = group.color.r;
      colors[i * 3 + 1] = group.color.g;
      colors[i * 3 + 2] = group.color.b;
    }
    geometry.setAttribute('color', new Float32BufferAttribute(colors, 3));
    return geometry;
  });

  const merged = mergeGeometries(parts, false);
  // The clones were scratch; only `merged` survives.
  for (const part of parts) part.dispose();
  if (!merged) {
    throw new Error(
      `bakeVertexColors: failed to merge ${parts.length} group(s) (${groups.map((g) => g.materialName).join(', ')})`,
    );
  }
  return merged;
}
