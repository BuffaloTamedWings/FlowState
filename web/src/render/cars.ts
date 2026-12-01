/**
 * Car rendering. `createCarsView` stays synchronous (so `main.ts` can keep
 * calling it unchanged) and starts in a plain-box representation built from
 * `BoxGeometry` -- one `InstancedMesh`. In the background it kicks off
 * `loadVehicleModels()` (real Kenney Car Kit GLBs); when that resolves it
 * swaps every car over to real model meshes, and if it fails it logs a
 * warning and stays on boxes forever, so the app can never end up rendering
 * nothing.
 *
 * ## Instancing: two meshes per model, and `count` tracks live cars
 *
 * Model rendering is **two** `InstancedMesh`es per model name:
 *
 * - `body` -- every material group except the brake light, collapsed into one
 *   vertex-coloured geometry by `bakeVertexColors`. Kenney's kit is
 *   untextured (flat `baseColorFactor` per material), so a vertex colour
 *   reproduces each material exactly.
 * - `lamp` -- the `lightBack` group alone, kept out of the merge *because* it
 *   is the one thing tinted per car: `instanceColor` tints a whole instance,
 *   so a merged mesh could not light only the taillights.
 *
 * Instance indices are **per model and dense, reassigned every frame** in
 * `frame.cars` iteration order, and each mesh's `count` is set to that
 * model's live car total. Both of those matter, and both are reversals of how
 * this file used to work (see `docs/perf-plan.md` for the measurements):
 *
 * - It previously built one `InstancedMesh` per (model, material) -- 63 of
 *   them -- and left `count` at the full capacity forever. A zero-scaled
 *   instance still runs the vertex shader; it is only discarded at
 *   rasterisation. So the renderer chewed through 63 x 2048 instances and
 *   ~150 M vertex invocations **per frame regardless of how many cars were on
 *   the map**, which was the frame rate, and made raising the capacity for
 *   "more cars downtown" actively ruinous.
 * - Indices had to be globally unique across models under the old scheme (a
 *   car in slot `s` had to be zero-scaled at `s` in every *other* model's
 *   meshes, the job of the now-deleted `ModelSlotTracker`). Per-model indices
 *   delete that whole class of bug: a model's mesh only ever holds its own
 *   cars, and anything past `count` is simply not drawn.
 * - Stable per-car slots (the now-deleted `SlotAllocator`) bought nothing,
 *   because `update()` rewrites every live car's matrix every frame anyway.
 *   Reassigning from scratch each frame is what keeps the indices dense, and
 *   it is why no instance ever needs zeroing: there is no such thing as a
 *   stale drawn instance.
 *
 * Headlight lamps follow the same rule on a *global* dense index (they are
 * two shared meshes, not per model); `headlights.ts` takes the live count in
 * `commit()`.
 *
 * The pure x/y interpolation rule lives in `carsCore.ts`. This file is the
 * thin Three.js wrapper gluing it to the renderer.
 */
import {
  BoxGeometry,
  type BufferGeometry,
  Color,
  Group,
  InstancedMesh,
  Matrix4,
  MeshLambertMaterial,
  Vector3,
  type InstancedBufferAttribute,
  type Object3D,
} from 'three';

import { TICK_FLAG_BRAKING, TICK_FLAG_STOPPED, hasFlag, vehicleCodeOf, type TickCar } from '@shared/messages.js';
import { VEHICLE_TYPES, vehicleTypeByCode } from '@shared/vehicles.js';

import type { ArcTable } from '@web/geometry/index.js';
import type { TickFrame } from '@web/sim/engineClient.js';

import { interpolateCarPose } from './carsCore.js';
import { toThree } from './coords.js';
import { createHeadlightsView } from './headlights.js';
import { subscribeTheme, theme } from './theme.js';
import {
  CAR_MODELS,
  bakeVertexColors,
  loadVehicleModels,
  modelNameFor,
  type VehicleModelSet,
} from './vehicleModels.js';

/**
 * Box-mode body/brake colour come from `theme.cars` (plan step 11) so the
 * tuning panel can move them live; `NORMAL_COLOR`/`BRAKE_COLOR` are scratch
 * `Color` objects refreshed from the theme on every `update()`. Once model
 * rendering is active, `theme.cars.bodyColor` and `theme.cars.height` are
 * dead for every car on screen -- a model's body colour comes from its own
 * glTF paint material. They are kept here, and still read, only because the
 * box fallback must keep working if the model load never completes.
 */
const NORMAL_COLOR = new Color();
const BRAKE_COLOR = new Color();

/**
 * Opts a car `InstancedMesh` out of frustum culling. **Every `InstancedMesh`
 * in this file must go through here**, for the same reason `headlights.ts`
 * sets the flag directly.
 *
 * Three computes an `InstancedMesh`'s bounding sphere from its *base*
 * geometry -- a single car sitting at the model origin -- and not from where
 * the instances actually are. The mesh itself is never moved (instances carry
 * all the transforms), so that sphere stays a couple of metres wide at the
 * world origin while the cars are spread across the whole map. Three then
 * culls the entire mesh the instant that tiny sphere leaves the frustum, and
 * every car on the map disappears at once.
 *
 * Dev hit this by panning the camera down, which is enough to push the world
 * origin out of view. Headlights stayed visible, because `headlights.ts`
 * already had the flag and `cars.ts` did not.
 *
 * Culling is no loss here anyway: one mesh per model holds cars spread across
 * the entire network, so a correctly-sized bounding sphere would be on screen
 * essentially always. Per-car culling would need per-car objects, which is
 * the opposite of the point of instancing.
 */
function noCull<T extends Object3D>(mesh: T): T {
  mesh.frustumCulled = false;
  return mesh;
}

/** The glTF material name whose colour is swapped for `theme.cars.brakeColor` while braking/stopped. */
const BRAKE_LIGHT_MATERIAL = 'lightBack';

export interface CarsView {
  readonly object: Object3D;
  update(frame: TickFrame, prev: TickFrame | null, alpha: number): void;
  /** Night only: the fake headlight/taillight glows (`headlights.ts`). Off by default. */
  setHeadlights(on: boolean): void;
  headlightsOn(): boolean;
  dispose(): void;
}

/** The two `InstancedMesh`es one model name renders through. */
interface ModelMeshes {
  /** Every material group but the brake light, merged and vertex-coloured. */
  body: InstancedMesh<BufferGeometry, MeshLambertMaterial>;
  /**
   * The brake-light group, if the model has one -- separate so `setColorAt`
   * can light only the taillights.
   */
  lamp: InstancedMesh<BufferGeometry, MeshLambertMaterial> | null;
  /** The brake light's unlit (non-braking) glTF colour. */
  lampBaseColor: Color;
  /**
   * The merged body geometry, allocated here (not by `VehicleModelSet`) and
   * therefore disposed here. The lamp geometry is the model set's and must
   * not be.
   */
  ownedGeometry: BufferGeometry;
}

/** One live car's position in the instance buffers, so `retint()` can find it between frames. */
interface LiveCar {
  /** `null` while the box fallback is what's drawn. */
  modelName: string | null;
  index: number;
  braking: boolean;
}

/**
 * Every model name `modelNameFor` can ever return: `CAR_MODELS` plus whatever
 * each `VEHICLE_TYPES` entry maps to (truck -> delivery, semi -> truckFlat).
 * `vehicleId` doesn't matter for the non-hashed truck/semi cases, and 0 is a
 * harmless stand-in for the hashed car case -- this only wants the name
 * space, not any particular instance's pick (same reasoning as
 * `loadVehicleModels`'s own name-gathering).
 */
function allModelNames(): Set<string> {
  const names = new Set<string>(CAR_MODELS);
  for (const type of VEHICLE_TYPES) names.add(modelNameFor(type.id, 0));
  return names;
}

/**
 * Uploads just the first `count` instances of `attr` instead of the whole
 * capacity-sized buffer. At capacity 2048 a matrix buffer is 8.3 MB; with 40
 * cars on screen only 160 kB of it has changed, and `needsUpdate` alone would
 * re-send all of it every frame.
 */
function uploadPrefix(attr: InstancedBufferAttribute | null, count: number): void {
  if (!attr) return;
  attr.clearUpdateRanges();
  if (count > 0) attr.addUpdateRange(0, count * attr.itemSize);
  attr.needsUpdate = true;
}

export function createCarsView(lookup: ArcTable[], capacity = 2048): CarsView {
  const geometry = new BoxGeometry(1, 1, 1);
  const material = new MeshLambertMaterial({ color: 0xffffff });

  /**
   * Instance capacity, i.e. how many cars the buffers can hold. Grown (by
   * doubling) when a tick carries more cars than that; never shrunk. Every
   * model's meshes are allocated at the same capacity because any one model
   * could in principle be every car on the map, and an unused instance past
   * `count` costs memory only, never a vertex shader run.
   */
  let cap = Math.max(1, capacity);
  let mesh: InstancedMesh<BoxGeometry, MeshLambertMaterial> = makeBoxMesh(cap);

  // The cars' instanced mesh(es) and the headlight glows share one root so
  // main.ts adds and removes a single object, and growth/model-swap can
  // replace meshes underneath it without touching the lamps.
  const root = new Group();
  root.name = 'cars';
  const headlights = createHeadlightsView(cap);
  root.add(mesh, headlights.object);

  /**
   * Where each live car sits in the instance buffers, as of the last
   * `update()`. Exists so a body/brake colour change in the tuning panel can
   * re-tint every live car immediately -- including while the sim is paused,
   * when no `update()` is coming to do it.
   */
  let liveCars: LiveCar[] = [];

  // Model rendering state. `modelMeshes` is null until `loadVehicleModels`
  // resolves (or forever, if it fails) -- `usingModels` is the single switch
  // `update()` reads to decide which representation is authoritative this
  // frame.
  let usingModels = false;
  let modelMeshes: Map<string, ModelMeshes> | null = null;
  let modelSet: VehicleModelSet | null = null;
  let disposed = false;

  const unsubscribe = subscribeTheme(() => {
    retint();
  });

  function retint(): void {
    NORMAL_COLOR.setHex(theme.cars.bodyColor);
    BRAKE_COLOR.setHex(theme.cars.brakeColor);

    for (const live of liveCars) {
      if (live.modelName === null) {
        mesh.setColorAt(live.index, live.braking ? BRAKE_COLOR : NORMAL_COLOR);
        continue;
      }
      const mm = modelMeshes?.get(live.modelName);
      if (!mm?.lamp) continue;
      mm.lamp.setColorAt(live.index, live.braking ? BRAKE_COLOR : mm.lampBaseColor);
    }

    if (mesh.instanceColor) uploadPrefix(mesh.instanceColor, mesh.count);
    if (modelMeshes) {
      for (const mm of modelMeshes.values()) {
        if (mm.lamp?.instanceColor) uploadPrefix(mm.lamp.instanceColor, mm.lamp.count);
      }
    }
  }

  const matrix = new Matrix4();
  const scale = new Vector3();

  function makeBoxMesh(size: number): InstancedMesh<BoxGeometry, MeshLambertMaterial> {
    const m = noCull(new InstancedMesh(geometry, material, size));
    // `count` starts at 0 and only ever rises to the live car total, so the
    // untouched instances this buffer was just allocated with are never
    // drawn. That is what makes zero-filling it unnecessary.
    m.count = 0;
    return m;
  }

  /** Builds both `InstancedMesh`es for every model name, at `size` instances each. */
  function buildModelMeshes(models: VehicleModelSet, size: number): Map<string, ModelMeshes> {
    const result = new Map<string, ModelMeshes>();
    for (const name of allModelNames()) {
      const model = models.get(name);
      if (!model) continue;

      const lampGroup = model.groups.find((g) => g.materialName === BRAKE_LIGHT_MATERIAL) ?? null;
      const bodyGroups = model.groups.filter((g) => g !== lampGroup);
      const bodyGeometry = bakeVertexColors(bodyGroups);
      if (!bodyGeometry) continue; // a model that is nothing but a brake light isn't a car

      const bodyMaterial = new MeshLambertMaterial({ color: 0xffffff, vertexColors: true });
      const body = noCull(new InstancedMesh(bodyGeometry, bodyMaterial, size));
      body.count = 0;

      let lamp: InstancedMesh<BufferGeometry, MeshLambertMaterial> | null = null;
      if (lampGroup) {
        const lampMaterial = new MeshLambertMaterial({ color: 0xffffff });
        lamp = noCull(new InstancedMesh(lampGroup.geometry, lampMaterial, size));
        lamp.count = 0;
      }

      result.set(name, {
        body,
        lamp,
        lampBaseColor: lampGroup ? lampGroup.color.clone() : new Color(0xffffff),
        ownedGeometry: bodyGeometry,
      });
    }
    return result;
  }

  function addModelMeshes(meshes: Map<string, ModelMeshes>): void {
    for (const mm of meshes.values()) {
      root.add(mm.body);
      if (mm.lamp) root.add(mm.lamp);
    }
  }

  function disposeModelMeshes(meshes: Map<string, ModelMeshes>): void {
    for (const mm of meshes.values()) {
      root.remove(mm.body);
      mm.body.dispose();
      mm.body.material.dispose();
      if (mm.lamp) {
        root.remove(mm.lamp);
        mm.lamp.dispose();
        mm.lamp.material.dispose();
      }
      mm.ownedGeometry.dispose();
    }
  }

  /** Swaps from box rendering to model rendering. No-op (and disposes `set`) if `dispose()` already ran. */
  function activateModels(set: VehicleModelSet): void {
    if (disposed) {
      set.dispose();
      return;
    }
    modelSet = set;
    modelMeshes = buildModelMeshes(set, cap);
    addModelMeshes(modelMeshes);
    root.remove(mesh); // boxes are no longer drawn, but `mesh` lives on for grow/dispose bookkeeping
    mesh.count = 0;
    usingModels = true;
    // Whatever `liveCars` holds was indexed into the box mesh; the next
    // `update()` repopulates it against the model meshes. Dropping it keeps
    // a `retint()` landing in between from writing into the wrong buffers.
    liveCars = [];
  }

  loadVehicleModels()
    .then(activateModels)
    .catch((err: unknown) => {
      console.warn('createCarsView: failed to load vehicle models, staying on box placeholders:', err);
    });

  /**
   * Grows every buffer to hold at least `needed` cars, by doubling. Nothing is
   * carried over: `update()` is about to rewrite every live instance anyway,
   * and `count` keeps the rest from being drawn.
   */
  function ensureCapacity(needed: number): void {
    if (needed <= cap) return;
    while (cap < needed) cap *= 2;

    root.remove(mesh);
    mesh.dispose();
    mesh = makeBoxMesh(cap);
    if (!usingModels) root.add(mesh);

    headlights.ensureCapacity(cap);

    if (modelMeshes && modelSet) {
      disposeModelMeshes(modelMeshes);
      modelMeshes = buildModelMeshes(modelSet, cap);
      addModelMeshes(modelMeshes);
    }
    liveCars = [];
  }

  function update(frame: TickFrame, prev: TickFrame | null, alpha: number): void {
    const carHeight = theme.cars.height; // box fallback only, see the comment on NORMAL_COLOR above
    NORMAL_COLOR.setHex(theme.cars.bodyColor);
    BRAKE_COLOR.setHex(theme.cars.brakeColor);

    ensureCapacity(frame.cars.size);

    // Instance indices are handed out fresh every frame: `liveCount` for the
    // box mesh and the headlight lamps, and a per-model counter for the model
    // meshes. Nothing persists between frames, so nothing can go stale.
    const perModel = new Map<string, number>();
    let liveCount = 0;
    liveCars = [];

    for (const [id, car] of frame.cars) {
      const prevCar: TickCar | undefined = prev?.cars.get(id);
      const pose = interpolateCarPose(lookup, prevCar, car, alpha);
      const type = vehicleTypeByCode(vehicleCodeOf(car.flags));
      const braking = hasFlag(car.flags, TICK_FLAG_BRAKING) || hasFlag(car.flags, TICK_FLAG_STOPPED);

      // Heading [hx, hy] is a local (east, north) unit vector. Mapped through
      // the same convention as coords.ts (x -> x, y -> -z), forward (+Z)
      // should point along (hx, -hy) in Three space; atan2(x, z) is the
      // standard "yaw that points +Z at (x, z)" formula for Three's
      // right-handed, Y-up rotation. If cars visibly face the wrong way (e.g.
      // backing through turns) in the browser, this is the line to flip.
      const yaw = Math.atan2(pose.heading[0], -pose.heading[1]);

      const modelName = usingModels && modelMeshes ? modelNameFor(type.id, id) : null;
      const mm = modelName !== null ? modelMeshes?.get(modelName) : undefined;
      if (mm && modelName !== null) {
        const index = perModel.get(modelName) ?? 0;
        perModel.set(modelName, index + 1);

        // The model rests on y = 0 in its own (normalized) space, so unlike
        // the box there is no height lift here -- adding one would float
        // it above the road.
        const pos = toThree(pose.x, pose.y, 0);
        // y uses type.width, not type.height (there is no such field): see
        // the long comment on `normalizeGroups` in vehicleModels.ts for why
        // the model's own baked-in height/width proportion must drive this,
        // not a uniform scale or the real vehicle length.
        scale.set(type.width, type.width, type.length);
        matrix.makeRotationY(yaw);
        matrix.scale(scale);
        matrix.setPosition(pos);
        mm.body.setMatrixAt(index, matrix);
        if (mm.lamp) {
          mm.lamp.setMatrixAt(index, matrix);
          mm.lamp.setColorAt(index, braking ? BRAKE_COLOR : mm.lampBaseColor);
        }
        liveCars.push({ modelName, index, braking });
      } else {
        const pos = toThree(pose.x, pose.y, 0);
        pos.y += carHeight / 2; // lift the box so it sits on the road, not half-buried in it
        scale.set(type.width, carHeight, type.length);
        matrix.makeRotationY(yaw);
        matrix.scale(scale);
        matrix.setPosition(pos);
        mesh.setMatrixAt(liveCount, matrix);
        mesh.setColorAt(liveCount, braking ? BRAKE_COLOR : NORMAL_COLOR);
        liveCars.push({ modelName: null, index: liveCount, braking });
      }

      headlights.place(liveCount, pose.x, pose.y, pose.heading[0], pose.heading[1], type.length);
      liveCount++;
    }

    // This is the whole point of the rewrite: what the GPU draws is the live
    // car total, not the capacity.
    mesh.count = usingModels ? 0 : liveCount;
    uploadPrefix(mesh.instanceMatrix, mesh.count);
    uploadPrefix(mesh.instanceColor, mesh.count);

    if (modelMeshes) {
      for (const [name, mm] of modelMeshes) {
        const count = perModel.get(name) ?? 0;
        mm.body.count = count;
        uploadPrefix(mm.body.instanceMatrix, count);
        if (mm.lamp) {
          mm.lamp.count = count;
          uploadPrefix(mm.lamp.instanceMatrix, count);
          uploadPrefix(mm.lamp.instanceColor, count);
        }
      }
    }

    headlights.commit(liveCount);
  }

  return {
    get object() {
      return root;
    },
    update,
    setHeadlights(on: boolean): void {
      headlights.setEnabled(on);
    },
    headlightsOn(): boolean {
      return headlights.isEnabled();
    },
    dispose() {
      disposed = true; // guards a loadVehicleModels() resolution landing after dispose
      unsubscribe();
      headlights.dispose();
      geometry.dispose();
      material.dispose();
      mesh.dispose();
      if (modelMeshes) disposeModelMeshes(modelMeshes);
      // The lamp geometries are owned by `modelSet`, not by the meshes built
      // from them, so dispose it last (and separately).
      modelSet?.dispose();
    },
  };
}
