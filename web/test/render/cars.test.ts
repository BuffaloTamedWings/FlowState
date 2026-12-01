/**
 * Exercises the pure part of car rendering (`carsCore.ts`) -- the x/y
 * interpolation rule -- without touching the Three.js wrapper (`cars.ts`), so
 * these run with no GPU and no DOM.
 *
 * `SlotAllocator`'s tests used to live here. Both it and `ModelSlotTracker`
 * are gone: `cars.ts` reassigns dense per-model instance indices every frame
 * instead of keeping stable per-car slots. The invariant that replaced them
 * -- `count` equals the live car total -- is a property of the Three.js
 * wrapper, so it is pinned in `carsView.test.ts` and
 * `carsModelMeshes.test.ts` rather than here.
 */
import { describe, expect, it } from 'vitest';

import type { TickCar } from '@shared/messages.js';

import type { ArcTable } from '@web/geometry/index.js';
import { buildArcTable } from '@web/geometry/index.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import type { CompiledNetwork } from '@shared/network.js';
import { interpolateCarPose, MAX_INTERP_DISTANCE_M } from '@web/render/carsCore.js';
import { buildPathLookup, samplePath } from '@web/render/pathLookup.js';

function car(overrides: Partial<TickCar>): TickCar {
  return { vehicleId: 0, pathIndex: 0, s: 0, speed: 10, flags: 0, ...overrides };
}

describe('interpolateCarPose', () => {
  // A straight 10m polyline along +x, so x = s, y = 0, heading = [1, 0].
  const straight: ArcTable = buildArcTable([
    [0, 0],
    [10, 0],
  ]);
  const lookup = [straight];

  it('lerps x/y between the previous and current tick at alpha=0.5', () => {
    const prev = car({ pathIndex: 0, s: 2 });
    const curr = car({ pathIndex: 0, s: 6 });
    const pose = interpolateCarPose(lookup, prev, curr, 0.5);
    expect(pose.x).toBeCloseTo(4, 6);
    expect(pose.y).toBeCloseTo(0, 6);
  });

  it('draws at the newest position outright when there is no previous tick', () => {
    const curr = car({ pathIndex: 0, s: 6 });
    const pose = interpolateCarPose(lookup, undefined, curr, 0.5);
    expect(pose.x).toBeCloseTo(6, 6);
  });

  it('keeps interpolating across a path change, because consecutive paths touch', () => {
    // Two paths joined end to start, the way compile/connectors.ts builds a
    // connector onto the lane it feeds. Crossing that boundary must slide,
    // not snap: a car crosses one every time it passes through a junction,
    // so snapping here would hitch every car at every intersection.
    const second: ArcTable = buildArcTable([
      [10, 0],
      [20, 0],
    ]);
    const joined = [straight, second];
    const prev = car({ pathIndex: 0, s: 9 }); // 1 m from the end of path 0
    const curr = car({ pathIndex: 1, s: 1 }); // 1 m onto path 1
    const pose = interpolateCarPose(joined, prev, curr, 0.5);
    expect(pose.x).toBeCloseTo(10, 6); // halfway between x=9 and x=11
    expect(pose.y).toBeCloseTo(0, 6);
  });

  it('snaps instead of sliding when the two samples are further apart than a car can drive in one tick', () => {
    // Not driving: a reset, a gridlock removal, or a recycled vehicleId
    // landing on a live slot. Sliding across the map would look far worse.
    const far: ArcTable = buildArcTable([
      [1000, 1000],
      [1010, 1000],
    ]);
    const twoPathLookup = [straight, far];
    const prev = car({ pathIndex: 0, s: 9 });
    const curr = car({ pathIndex: 1, s: 1 });
    const pose = interpolateCarPose(twoPathLookup, prev, curr, 0.5);
    const atCurrent = interpolateCarPose(twoPathLookup, undefined, curr, 0.5);
    expect(pose).toEqual(atCurrent);
    expect(pose.x).toBeCloseTo(1001, 6);
  });

  it('every lane -> connector handoff in the real test grid is continuous, so none of them snap', () => {
    const network = JSON.parse(
      readFileSync(resolve(import.meta.dirname, '../../../data/compiled/test-grid.compiled.json'), 'utf8'),
    ) as CompiledNetwork;
    const lookup = buildPathLookup(network);
    const byId = new Map(network.paths.map((p) => [p.id, p]));

    let checked = 0;
    for (const path of network.paths) {
      for (const nextId of path.next) {
        const next = byId.get(nextId);
        if (!next) throw new Error(`${path.id} -> unknown next ${nextId}`);
        // A car at the very end of `path` and one at the very start of
        // `next` must be within a tick's travel of each other.
        const endA = samplePath(lookup, path.index, path.length);
        const startB = samplePath(lookup, next.index, 0);
        expect(
          Math.hypot(endA.x - startB.x, endA.y - startB.y),
          `${path.id} -> ${nextId} is discontinuous`,
        ).toBeLessThan(MAX_INTERP_DISTANCE_M);
        checked++;
      }
    }
    // 93 connectors, each reached from one lane and leading to one lane.
    expect(checked).toBe(186);
  });

  it('clamps alpha into [0, 1]', () => {
    const prev = car({ pathIndex: 0, s: 2 });
    const curr = car({ pathIndex: 0, s: 6 });
    expect(interpolateCarPose(lookup, prev, curr, -1).x).toBeCloseTo(2, 6);
    expect(interpolateCarPose(lookup, prev, curr, 2).x).toBeCloseTo(6, 6);
  });
});
