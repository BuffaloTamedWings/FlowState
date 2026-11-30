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
import { BoxGeometry, Color, InstancedMesh, type Object3D } from 'three';

import type { Scenario } from '@shared/scenario.js';

import { compileScenario } from '@web/compile/index.js';
import { buildPathLookup } from '@web/render/pathLookup.js';

vi.mock('@web/render/vehicleModels.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@web/render/vehicleModels.js')>();
  return {
    ...actual,
    // Two groups per model, mirroring the real kit's split between a body
    // material and a lamp material -- `buildModelMeshGroups` makes one
    // InstancedMesh per group, so more than one group is what makes this a
    // real test of the loop rather than of a single mesh.
    loadVehicleModels: async () => ({
      get: (name: string) => ({
        name,
        groups: [
          { materialName: 'paintRed', geometry: new BoxGeometry(2, 1, 4), color: new Color(0xcc2222) },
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

describe('model instanced meshes', () => {
  it('activate once the loader resolves, replacing the single box mesh', async () => {
    const view = createCarsView(lookup);
    await vi.waitFor(() => {
      // The box fallback is one mesh; every model contributes two groups, so
      // crossing well past that proves activateModels actually ran.
      expect(instancedMeshes(view.object).length).toBeGreaterThan(4);
    });
    view.dispose();
  });

  it('opt out of frustum culling, like the box mesh and the headlights', async () => {
    // The regression Dev reported: panning the camera down made every car
    // disappear, because Three culls an InstancedMesh on a bounding sphere
    // derived from its base geometry at the world origin, not from where the
    // instances actually are. See the `noCull` comment in `cars.ts`.
    const view = createCarsView(lookup);
    await vi.waitFor(() => {
      expect(instancedMeshes(view.object).length).toBeGreaterThan(4);
    });
    const meshes = instancedMeshes(view.object);
    for (const m of meshes) expect(m.frustumCulled).toBe(false);
    view.dispose();
  });

  it('stay un-culled after a capacity grow rebuilds them', async () => {
    const view = createCarsView(lookup, 1);
    await vi.waitFor(() => {
      expect(instancedMeshes(view.object).length).toBeGreaterThan(4);
    });
    const cars = new Map<number, { vehicleId: number; pathIndex: number; s: number; speed: number; flags: number }>();
    for (let id = 0; id < 8; id++) {
      cars.set(id, { vehicleId: id, pathIndex: 0, s: id * 2, speed: 10, flags: 0 });
    }
    view.update({ simTime: 1, cars }, null, 1);
    const meshes = instancedMeshes(view.object);
    expect(meshes.length).toBeGreaterThan(4);
    for (const m of meshes) expect(m.frustumCulled).toBe(false);
    view.dispose();
  });
});
