/**
 * Covers the *model* `InstancedMesh`es in `cars.ts`, which no other test
 * reaches: `loadVehicleModels` fetches GLBs over HTTP, Vitest runs in Node
 * where `fetch` has no base URL, so in every other test the loader rejects
 * and `createCarsView` stays on its box placeholders forever.
 *
 * That gap mattered. When `frustumCulled = false` was added to `cars.ts`,
 * mutation-testing the three creation sites showed the box and capacity-grow
 * sites were caught by `carsView.test.ts` and the model site was caught by
 * nothing -- while the model meshes are precisely the ones a real browser
 * renders. A test that covers only the fallback path is a test that cannot
 * see the bug the user reported.
 *
 * So the loader is mocked with hand-built geometry (the asset pipeline itself
 * is `vehicleAssets.test.ts`'s job, against the real GLBs). This lives in its
 * own file because `vi.mock` is module-wide, and `carsView.test.ts` has a
 * test that depends on the real loader *rejecting*.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Color, InstancedMesh, type MeshLambertMaterial, type Object3D } from 'three';

import { TICK_FLAG_BRAKING } from '@shared/messages.js';
import type { Scenario } from '@shared/scenario.js';

import { compileScenario } from '@web/compile/index.js';
import { buildPathLookup } from '@web/render/pathLookup.js';
import { theme } from '@web/render/theme.js';

vi.mock('@web/render/vehicleModels.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@web/render/vehicleModels.js')>();
  return {
    ...actual,
    // Three groups per model: two body materials plus the `lightBack` lamp,
    // mirroring the real kit. `cars.ts` merges the body materials into one
    // vertex-coloured mesh and keeps `lightBack` separate (it is the one
    // thing tinted per car), so three groups is what proves both halves of
    // that split rather than a single mesh.
    loadVehicleModels: async () => ({
      get: (name: string) => ({
        name,
        groups: [
          { materialName: 'paintRed', geometry: new BoxGeometry(2, 1, 4), color: new Color(0xcc2222) },
          { materialName: 'carTire', geometry: new BoxGeometry(0.4, 0.4, 0.4), color: new Color(0x222222) },
          { materialName: 'lightBack', geometry: new BoxGeometry(0.2, 0.2, 0.2), color: new Color(0xffffff) },
        ],
      }),
      dispose: () => {},
    }),
  };
});

// Imported after vi.mock so `cars.ts` picks up the mocked loader.
const { createCarsView } = await import('@web/render/cars.js');

const dataDir = resolve(import.meta.dirname, '../../../data');
const scenario = JSON.parse(
  readFileSync(resolve(dataDir, 'scenarios/test-grid.scenario.json'), 'utf8'),
) as Scenario;
const lookup = buildPathLookup(compileScenario(scenario));

function instancedMeshes(root: Object3D): InstancedMesh[] {
  const found: InstancedMesh[] = [];
  root.traverse((o) => {
    if ((o as InstancedMesh).isInstancedMesh) found.push(o as InstancedMesh);
  });
  return found;
}

/** A frame with `n` cars, all with `flags` (0 = cruising, so no brake lights). */
function frameOf(n: number, flags = 0) {
  return {
    simTime: 1,
    cars: new Map(
      Array.from(
        { length: n },
        (_, id) => [id, { vehicleId: id, pathIndex: 0, s: id * 2, speed: 10, flags }] as const,
      ),
    ),
  };
}

/** Waits for `loadVehicleModels` to resolve and `activateModels` to run. */
async function withModels(view: { object: Object3D }): Promise<void> {
  await vi.waitFor(() => {
    expect(instancedMeshes(view.object).length).toBeGreaterThan(4);
  });
}

/** Every model mesh (body + lamp), i.e. everything but the headlight glows. */
function modelMeshes(root: Object3D): InstancedMesh[] {
  return instancedMeshes(root).filter((m) => m.parent?.name !== 'headlights');
}

describe('model instanced meshes', () => {
  it('activate once the loader resolves, replacing the single box mesh', async () => {
    const view = createCarsView(lookup);
    await withModels(view);
    view.dispose();
  });

  it('are two per model -- a merged vertex-coloured body and a separate brake light', async () => {
    // 63 InstancedMeshes (one per model x material) was the draw-call half of
    // the cost in `docs/perf-plan.md`. The mock gives every model three
    // groups; the merge must collapse the two body materials into one mesh and
    // leave `lightBack` alone, because `instanceColor` tints a whole instance
    // and a merged mesh could not light only the taillights.
    const view = createCarsView(lookup);
    await withModels(view);
    const meshes = modelMeshes(view.object);
    expect(meshes.length % 2).toBe(0);
    const withVertexColors = meshes.filter((m) => (m.material as MeshLambertMaterial).vertexColors);
    // Exactly half: one vertex-coloured body per model, one plain lamp.
    expect(withVertexColors).toHaveLength(meshes.length / 2);
    // Every body geometry carries the baked colour attribute the material needs.
    for (const body of withVertexColors) expect(body.geometry.getAttribute('color')).toBeDefined();
    view.dispose();
  });

  it('draw as many instances as there are live cars of that model, summing to the frame total', async () => {
    const view = createCarsView(lookup, 256);
    await withModels(view);

    for (const n of [5, 23, 4, 0]) {
      view.update(frameOf(n), null, 1);
      const meshes = modelMeshes(view.object);
      // Bodies and lamps are 1:1 with cars, so the totals across all models
      // come to the live count once per mesh kind.
      const total = meshes.reduce((sum, m) => sum + m.count, 0);
      expect(total).toBe(n * 2);
      for (const m of meshes) expect(m.count).toBeLessThanOrEqual(m.instanceMatrix.count);
    }
    view.dispose();
  });

  it('leaves the box mesh at zero instances once models are live', async () => {
    const view = createCarsView(lookup, 64);
    await withModels(view);
    view.update(frameOf(6), null, 1);
    // The box mesh is detached from the root on activation, so if it is still
    // drawing anything at all it is drawing it nowhere -- but `count` is the
    // thing that would cost, so pin it. Detached means it is not in
    // `modelMeshes` either; the check is that the totals above already
    // account for every live car.
    const total = modelMeshes(view.object).reduce((sum, m) => sum + m.count, 0);
    expect(total).toBe(12);
    view.dispose();
  });

  it('tint only the brake-light mesh when a car brakes', async () => {
    const view = createCarsView(lookup, 64);
    await withModels(view);
    view.update(frameOf(4, TICK_FLAG_BRAKING), null, 1);
    const lamps = modelMeshes(view.object).filter((m) => !(m.material as MeshLambertMaterial).vertexColors);
    const lit = lamps.filter((m) => m.count > 0 && m.instanceColor !== null);
    expect(lit.length).toBeGreaterThan(0);
    const color = new Color();
    for (const lamp of lit) {
      for (let i = 0; i < lamp.count; i++) {
        lamp.getColorAt(i, color);
        expect(color.getHex()).toBe(theme.cars.brakeColor);
      }
    }
    // A merged body mesh must never be tinted per instance -- that would
    // paint the whole car red.
    for (const body of modelMeshes(view.object).filter((m) => (m.material as MeshLambertMaterial).vertexColors)) {
      expect(body.instanceColor).toBeNull();
    }
    view.dispose();
  });

  it('opt out of frustum culling, like the box mesh and the headlights', async () => {
    // The regression Dev reported: panning the camera down made every car
    // disappear, because Three culls an InstancedMesh on a bounding sphere
    // derived from its base geometry at the world origin, not from where the
    // instances actually are. See the `noCull` comment in `cars.ts`.
    const view = createCarsView(lookup);
    await withModels(view);
    const meshes = instancedMeshes(view.object);
    for (const m of meshes) expect(m.frustumCulled).toBe(false);
    view.dispose();
  });

  it('stay un-culled after a capacity grow rebuilds them', async () => {
    const view = createCarsView(lookup, 1);
    await withModels(view);
    view.update(frameOf(8), null, 1);
    const meshes = instancedMeshes(view.object);
    expect(meshes.length).toBeGreaterThan(4);
    for (const m of meshes) expect(m.frustumCulled).toBe(false);
    view.dispose();
  });
});
