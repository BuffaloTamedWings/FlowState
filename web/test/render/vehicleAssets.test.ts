/**
 * Asset tests: the real vendored Kenney GLBs, pushed through the real
 * `vehicleModels` pipeline.
 *
 * `vehicleModels.test.ts` covers the pure functions with hand-built
 * geometry, which is fast but cannot catch anything about the *assets* --
 * and the first cut of this renderer shipped cars that drove backwards with
 * every one of those unit tests green. The length axis of a bounding box
 * tells you nothing about which end is the nose, so only the models
 * themselves can settle it.
 *
 * These load from disk with `readFileSync` + `GLTFLoader.parse` (Vitest runs
 * in Node, so the filesystem is available even though `fetch` is not), which
 * is the same path `loadVehicleModels` takes minus the network.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';
import { Box3, Vector3 } from 'three';
import { GLTFLoader, type GLTF } from 'three/addons/loaders/GLTFLoader.js';

import { CAR_MODELS, flattenToGroups, modelNameFor, normalizeGroups, type MaterialGroup } from '@web/render/vehicleModels.js';
import { VEHICLE_TYPES } from '@shared/vehicles.js';

const MODELS_DIR = resolve(import.meta.dirname, '../../public/models/vehicles');

/** Every model the renderer can actually ask for. */
const ALL_MODELS = [...new Set([...CAR_MODELS, ...VEHICLE_TYPES.map((t) => modelNameFor(t.id, 0))])];

async function loadNormalized(name: string): Promise<MaterialGroup[]> {
  const buf = readFileSync(resolve(MODELS_DIR, `${name}.glb`));
  // Node's Buffer is a view into a pooled ArrayBuffer, so slice out just this
  // file's bytes before handing them to a parser that expects to own them.
  const bytes = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
  const loader = new GLTFLoader();
  const gltf = await new Promise<GLTF>((res, rej) => {
    loader.parse(bytes, '', res, rej);
  });
  const groups = flattenToGroups(gltf.scene);
  normalizeGroups(groups);
  return groups;
}

function boxOf(groups: MaterialGroup[]): Box3 {
  const box = new Box3();
  for (const group of groups) {
    group.geometry.computeBoundingBox();
    const gb = group.geometry.boundingBox;
    if (gb) box.union(gb);
  }
  return box;
}

function centerZOf(groups: MaterialGroup[], materialName: string): number | null {
  const group = groups.find((g) => g.materialName === materialName);
  if (!group) return null;
  group.geometry.computeBoundingBox();
  const gb = group.geometry.boundingBox;
  return gb ? gb.getCenter(new Vector3()).z : null;
}

describe('vendored vehicle models', () => {
  it.each(ALL_MODELS)('%s faces +Z: its headlights are in front of its taillights', async (name) => {
    const groups = await loadNormalized(name);
    const front = centerZOf(groups, 'lightFront');
    const back = centerZOf(groups, 'lightBack');

    // Every model in this kit has both; if one ever doesn't, that is worth a
    // failure rather than a silent skip, because it would mean this test
    // stopped checking the thing it exists to check.
    expect(front, `${name} has no lightFront material`).not.toBeNull();
    expect(back, `${name} has no lightBack material`).not.toBeNull();

    // Kenney authors -Z forward; normalizeGroups rotates 180 degrees so the
    // nose ends up at +Z, which is what cars.ts's yaw formula assumes. If
    // this fails, cars drive backwards.
    expect(front ?? 0).toBeGreaterThan(back ?? 0);
  });

  it.each(ALL_MODELS)('%s normalizes into the canonical unit box', async (name) => {
    const box = boxOf(await loadNormalized(name));
    const size = box.getSize(new Vector3());
    const center = box.getCenter(new Vector3());

    expect(size.x).toBeCloseTo(1, 6); // lateral extent exactly 1
    expect(size.z).toBeCloseTo(1, 6); // forward extent exactly 1
    expect(box.min.y).toBeCloseTo(0, 6); // rests on the road, not buried or floating
    expect(center.x).toBeCloseTo(0, 6); // centred laterally
    expect(center.z).toBeCloseTo(0, 6); // centred along its length
    expect(size.y).toBeGreaterThan(0);
  });

  it.each(ALL_MODELS)('%s splits per-material geometry rather than sharing one vertex buffer', async (name) => {
    const groups = await loadNormalized(name);
    const whole = boxOf(groups).getSize(new Vector3());

    // These are multi-primitive glTF meshes: all materials index into one
    // shared vertex buffer. Without the de-index in `toPositionNormalOnly`,
    // every group's `position` attribute still spans the entire car, so each
    // group's bounding box equals the whole model's. The taillights are a
    // small part of a car, so if this ever regresses, this is what catches it.
    const back = groups.find((g) => g.materialName === 'lightBack');
    expect(back).toBeDefined();
    back?.geometry.computeBoundingBox();
    const backSize = back?.geometry.boundingBox?.getSize(new Vector3());
    expect(backSize).toBeDefined();
    expect(backSize?.z ?? 1).toBeLessThan(whole.z * 0.5);
  });

  it('renders each vehicle type at exactly the length the engine spaces it by', async () => {
    for (const type of VEHICLE_TYPES) {
      const groups = await loadNormalized(modelNameFor(type.id, 0));
      const size = boxOf(groups).getSize(new Vector3());

      // cars.ts scales by (width, width, length); the engine leaves
      // car-following gaps based on this same `length`, so a mismatch would
      // show up as vehicles visibly overlapping.
      expect(size.z * type.length).toBeCloseTo(type.length, 6);
      expect(size.x * type.width).toBeCloseTo(type.width, 6);

      // Height is derived from the width factor on purpose (see
      // normalizeGroups). Pin that it stays in a plausible range rather than
      // the ~6.9 m a length-factor scale would give a box truck.
      const heightM = size.y * type.width;
      expect(heightM).toBeGreaterThan(1);
      expect(heightM).toBeLessThan(4.5);
    }
  });
});
