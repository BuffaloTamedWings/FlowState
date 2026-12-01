/**
 * Constructs the real `CarsView` / `HeadlightsView` (not just their pure
 * halves in `carsCore.ts`). `InstancedMesh` needs no WebGL context to be
 * built, so these run in plain Node.
 *
 * This file exists because of a shipped bug: `headlights.ts` called the
 * hoisted `makeMesh` before the `const hidden` it reads was initialised, so
 * `createHeadlightsView` threw `ReferenceError: Cannot access 'hidden' before
 * initialization` on the very first call. Nothing caught it -- every car test
 * covered `carsCore.ts`'s pure functions and no test had ever constructed the
 * view itself. In the browser it took down `startSim`, which left `main.ts`'s
 * `client` null and made every button in the HUD a silent no-op.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { InstancedMesh, type Object3D } from 'three';

import type { Scenario } from '@shared/scenario.js';

import { compileScenario } from '@web/compile/index.js';
import { createCarsView } from '@web/render/cars.js';
import { createHeadlightsView } from '@web/render/headlights.js';
import { buildPathLookup } from '@web/render/pathLookup.js';

const dataDir = resolve(import.meta.dirname, '../../../data');
const scenario = JSON.parse(
  readFileSync(resolve(dataDir, 'scenarios/test-grid.scenario.json'), 'utf8'),
) as Scenario;
const lookup = buildPathLookup(compileScenario(scenario));

describe('createHeadlightsView', () => {
  it('constructs without throwing', () => {
    expect(() => createHeadlightsView(64)).not.toThrow();
  });

  it('starts hidden, and tracks setEnabled', () => {
    const view = createHeadlightsView(64);
    expect(view.isEnabled()).toBe(false);
    expect(view.object.visible).toBe(false);
    view.setEnabled(true);
    expect(view.isEnabled()).toBe(true);
    expect(view.object.visible).toBe(true);
    view.dispose();
  });

  it('places a slot, and grows capacity, without throwing', () => {
    const view = createHeadlightsView(4);
    view.setEnabled(true);
    view.place(0, 10, 20, 1, 0, 4.5);
    view.ensureCapacity(256);
    view.place(200, 10, 20, 0, 1, 4.5);
    view.commit(201);
    view.dispose();
  });

  it('draws two lamps per live car, not two per slot of capacity', () => {
    // The whole reason `commit` takes a count. At capacity 512 the old code
    // left `count` at 1024 lamps forever, so a map with three cars on it ran
    // the vertex shader 1024 times per mesh per frame.
    const view = createHeadlightsView(512);
    view.setEnabled(true);
    for (let slot = 0; slot < 3; slot++) view.place(slot, slot * 10, 0, 1, 0, 4.5);
    view.commit(3);
    for (const mesh of instancedMeshes(view.object)) expect(mesh.count).toBe(6);

    // ...and it comes back down when cars leave.
    view.commit(1);
    for (const mesh of instancedMeshes(view.object)) expect(mesh.count).toBe(2);
    view.dispose();
  });

  it('clamps the live count to capacity rather than reading past the buffer', () => {
    const view = createHeadlightsView(4);
    view.setEnabled(true);
    view.commit(1000);
    for (const mesh of instancedMeshes(view.object)) {
      expect(mesh.count).toBe(8); // 4 cars x 2 lamps, not 2000
      expect(mesh.count).toBeLessThanOrEqual(mesh.instanceMatrix.count);
    }
    view.dispose();
  });
});

describe('createCarsView', () => {
  it('constructs without throwing (this is what startSim does on load)', () => {
    expect(() => createCarsView(lookup)).not.toThrow();
  });

  it('exposes an object to parent into the scene, and accepts a headlight toggle', () => {
    const view = createCarsView(lookup);
    expect(view.object).toBeDefined();
    view.setHeadlights(true);
    view.setHeadlights(false);
    view.dispose();
  });

  it('renders a tick without throwing, with and without a previous tick', () => {
    const view = createCarsView(lookup);
    const frame = (simTime: number, s: number) => ({
      simTime,
      cars: new Map([[1, { vehicleId: 1, pathIndex: 0, s, speed: 12, flags: 0 }]]),
    });
    view.update(frame(1, 5), null, 1);
    view.update(frame(1.1, 6), frame(1, 5), 0.5);
    // A car leaving the map frees its slot; the next update must not throw.
    view.update({ simTime: 1.2, cars: new Map() }, frame(1.1, 6), 1);
    view.dispose();
  });

  it('grows capacity beyond the initial allocation without throwing', () => {
    const view = createCarsView(lookup, 1);
    const cars = new Map<number, { vehicleId: number; pathIndex: number; s: number; speed: number; flags: number }>();
    for (let id = 0; id < 5; id++) {
      cars.set(id, { vehicleId: id, pathIndex: 0, s: id, speed: 10, flags: 0 });
    }
    expect(() => view.update({ simTime: 1, cars }, null, 1)).not.toThrow();
    view.dispose();
  });

  it('box mode: the mesh draws exactly as many instances as there are live cars', () => {
    // This is the regression `docs/perf-plan.md` item 1 is about: `count` was
    // pinned at the capacity (2048 by default) for the life of the view, so
    // the GPU ran the vertex shader for 2048 cars whether 3 were on the map
    // or 300. Mutation-check it by setting `mesh.count = cap` in `cars.ts`.
    const view = createCarsView(lookup, 256);
    const frame = (n: number) => ({
      simTime: 1,
      cars: new Map(
        Array.from({ length: n }, (_, id) => [id, { vehicleId: id, pathIndex: 0, s: id, speed: 10, flags: 0 }] as const),
      ),
    });

    view.update(frame(3), null, 1);
    expect(boxMesh(view.object).count).toBe(3);

    view.update(frame(17), null, 1);
    expect(boxMesh(view.object).count).toBe(17);

    // And back down when they leave -- a released slot is not "still drawn,
    // just zero-scaled" any more, it is simply outside `count`.
    view.update(frame(2), null, 1);
    expect(boxMesh(view.object).count).toBe(2);

    view.update({ simTime: 2, cars: new Map() }, null, 1);
    expect(boxMesh(view.object).count).toBe(0);
    view.dispose();
  });

  it('never draws more instances than the buffer holds, even right after a grow', () => {
    const view = createCarsView(lookup, 1);
    const cars = new Map(
      Array.from({ length: 70 }, (_, id) => [id, { vehicleId: id, pathIndex: 0, s: id, speed: 10, flags: 0 }] as const),
    );
    view.update({ simTime: 1, cars }, null, 1);
    const mesh = boxMesh(view.object);
    expect(mesh.count).toBe(70);
    expect(mesh.instanceMatrix.count).toBeGreaterThanOrEqual(70);
    view.dispose();
  });

  it('disposing immediately (before loadVehicleModels can resolve) does not throw', () => {
    // Vitest's jsdom/node environment has no `fetch`, so the background
    // `loadVehicleModels()` call this kicks off is guaranteed to reject --
    // this just checks that a dispose() landing before (or racing) that
    // rejection is safe, per the `disposed` guard in cars.ts.
    const view = createCarsView(lookup);
    expect(() => view.dispose()).not.toThrow();
  });
});


/**
 * Regression: cars vanished entirely as soon as the camera panned down.
 *
 * `InstancedMesh` takes its bounding sphere from the *base* geometry -- one
 * car at the model origin -- not from where the instances are, and the mesh
 * object itself never moves because the instances carry every transform. So
 * Three was culling the whole mesh, and every car with it, the moment that
 * two-metre sphere at the world origin left the frustum. `headlights.ts` had
 * already set `frustumCulled = false` for exactly this reason; `cars.ts` had
 * not, at any of its three `InstancedMesh` creation sites.
 *
 * Asserting on the flag rather than on rendering is deliberate: reproducing
 * the symptom needs a camera, a frustum and a render pass, none of which
 * exist in Node. The flag is the whole fix, so the flag is what gets pinned.
 */
/**
 * The box fallback's single `InstancedMesh`. Node has no `fetch`, so
 * `loadVehicleModels()` always rejects here and the box mesh is the only
 * non-headlight instanced mesh in the tree (the headlights live under a child
 * `Group` named 'headlights').
 */
function boxMesh(root: Object3D): InstancedMesh {
  const found = instancedMeshes(root).filter((m) => m.parent?.name !== 'headlights');
  if (found.length !== 1) throw new Error(`expected exactly one box mesh, found ${found.length}`);
  return found[0]!;
}

function instancedMeshes(root: Object3D): InstancedMesh[] {
  const found: InstancedMesh[] = [];
  root.traverse((o) => {
    if ((o as InstancedMesh).isInstancedMesh) found.push(o as InstancedMesh);
  });
  return found;
}

function expectNoneCulled(root: Object3D, atLeast: number): void {
  const meshes = instancedMeshes(root);
  // Guard against the assertion passing vacuously over an empty list.
  expect(meshes.length).toBeGreaterThanOrEqual(atLeast);
  for (const m of meshes) expect(m.frustumCulled).toBe(false);
}

describe('car instanced meshes opt out of frustum culling', () => {
  it('box mode: every instanced mesh has frustumCulled false', () => {
    const view = createCarsView(lookup);
    expectNoneCulled(view.object, 1);
    view.dispose();
  });

  it('stays false after a capacity grow rebuilds the meshes', () => {
    // `rebuildInstancedMesh` constructs a *new* InstancedMesh, so the flag has
    // to be reapplied there too -- setting it only at first construction would
    // leave cars disappearing again the moment traffic outgrew the initial
    // capacity.
    const view = createCarsView(lookup, 1);
    const cars = new Map<number, { vehicleId: number; pathIndex: number; s: number; speed: number; flags: number }>();
    for (let id = 0; id < 8; id++) {
      cars.set(id, { vehicleId: id, pathIndex: 0, s: id * 2, speed: 10, flags: 0 });
    }
    view.update({ simTime: 1, cars }, null, 1);
    expectNoneCulled(view.object, 1);
    view.dispose();
  });

  it('headlight meshes too', () => {
    const view = createHeadlightsView(64);
    expectNoneCulled(view.object, 1);
    view.dispose();
  });
});
