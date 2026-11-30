/**
 * Car rendering. `createCarsView` stays synchronous (so `main.ts` can keep
 * calling it unchanged) and starts in a plain-box representation built from
 * `BoxGeometry` -- one `InstancedMesh`, same as before step 11's follow-up.
 * In the background it kicks off `loadVehicleModels()` (real Kenney Car Kit
 * GLBs); when that resolves it swaps every car over to real model meshes, and
 * if it fails it logs a warning and stays on boxes forever, so the app can
 * never end up rendering nothing.
 *
 * Model rendering is one `InstancedMesh` per (model name, material group) --
 * e.g. "sedan"/paintRed, "sedan"/window, "sedan"/carTire, ..., "van"/paintBlue,
 * etc. Slot indices are global and shared across every one of those meshes:
 * a car in slot `s` is written at index `s` in its own model's meshes, and
 * must be zero-scaled at index `s` in every *other* model's meshes (handled
 * by `ModelSlotTracker` in `carsModels.ts`, which is what makes that
 * bookkeeping unit-testable without a GPU).
 *
 * The pure bookkeeping (slot allocation, x/y interpolation) lives in
 * `carsCore.ts`; the pure slot<->model bookkeeping lives in `carsModels.ts`.
 * This file is the thin Three.js wrapper gluing both to the renderer.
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
  type Object3D,
} from 'three';

import { TICK_FLAG_BRAKING, TICK_FLAG_STOPPED, hasFlag, vehicleCodeOf, type TickCar } from '@shared/messages.js';
import { VEHICLE_TYPES, vehicleTypeByCode } from '@shared/vehicles.js';

import type { ArcTable } from '@web/geometry/index.js';
import type { TickFrame } from '@web/sim/engineClient.js';

import { interpolateCarPose, SlotAllocator } from './carsCore.js';
import { ModelSlotTracker } from './carsModels.js';
import { toThree } from './coords.js';
import { createHeadlightsView } from './headlights.js';
import { subscribeTheme, theme } from './theme.js';
import { CAR_MODELS, loadVehicleModels, modelNameFor, type VehicleModelSet } from './vehicleModels.js';

/**
 * Box-mode body/brake colour come from `theme.cars` (plan step 11) so the
 * tuning panel can move them live; `NORMAL_COLOR`/`BRAKE_COLOR` are scratch
 * `Color` objects refreshed from the theme on every `update()`. Once model
 * rendering is active, `theme.cars.bodyColor` and `theme.cars.height` are
 * dead for every car on screen -- a model's body colour comes from its own
 * glTF paint material (see `BRAKE_COLOR` reuse below for the one place
 * `brakeColor` still matters: taillights). They are kept here, and still
 * read, only because the box fallback must keep working if the model load
 * never completes.
 */
const NORMAL_COLOR = new Color();
const BRAKE_COLOR = new Color();

/** Shared "hidden" matrix for zero-scaling an instance; never mutated. */
const ZERO_MATRIX = new Matrix4().makeScale(0, 0, 0);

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
 * Culling is no loss here anyway: the instances span the entire network, so a
 * correctly-sized bounding sphere would be on screen essentially always.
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

/** One `InstancedMesh` for one (model name, material group) pair. */
interface ModelMesh {
  materialName: string;
  mesh: InstancedMesh<BufferGeometry, MeshLambertMaterial>;
  /** The glTF material's own colour -- the taillight mesh's unlit (non-braking) look. */
  baseColor: Color;
}

interface ModelMeshGroup {
  meshes: ModelMesh[];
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

export function createCarsView(lookup: ArcTable[], capacity = 2048): CarsView {
  const geometry = new BoxGeometry(1, 1, 1);
  const material = new MeshLambertMaterial({ color: 0xffffff });

  let allocator = new SlotAllocator(capacity);
  let mesh: InstancedMesh<BoxGeometry, MeshLambertMaterial> = makeBoxMesh(allocator.capacity);

  // The cars' instanced mesh(es) and the headlight glows share one root so
  // main.ts adds and removes a single object, and growth/model-swap can
  // replace meshes underneath it without touching the lamps.
  const root = new Group();
  root.name = 'cars';
  const headlights = createHeadlightsView(allocator.capacity);
  root.add(mesh, headlights.object);

  /**
   * Per-slot brake state, so a body/brake colour change in the tuning panel can
   * re-tint every live car immediately -- including while the sim is paused,
   * when no `update()` is coming to do it.
   */
  let brakingBySlot = new Uint8Array(allocator.capacity);

  // Model rendering state. `modelMeshGroups` is null until `loadVehicleModels`
  // resolves (or forever, if it fails) -- `usingModels` is the single switch
  // `update()` reads to decide which representation is authoritative this
  // frame. `slotTracker` only matters once models are active, but it costs
  // nothing to keep it alive and grown in step with the allocator regardless.
  let usingModels = false;
  let modelMeshGroups: Map<string, ModelMeshGroup> | null = null;
  let modelSet: VehicleModelSet | null = null;
  const slotTracker = new ModelSlotTracker(allocator.capacity);
  let disposed = false;

  const unsubscribe = subscribeTheme(() => {
    retint();
  });

  function retint(): void {
    NORMAL_COLOR.setHex(theme.cars.bodyColor);
    BRAKE_COLOR.setHex(theme.cars.brakeColor);
    for (const slot of allocator.slots.values()) {
      mesh.setColorAt(slot, brakingBySlot[slot] ? BRAKE_COLOR : NORMAL_COLOR);
    }
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;

    if (modelMeshGroups) {
      for (const slot of allocator.slots.values()) {
        const modelName = slotTracker.modelAt(slot);
        if (!modelName) continue;
        const group = modelMeshGroups.get(modelName);
        if (!group) continue;
        for (const mm of group.meshes) {
          if (mm.materialName !== BRAKE_LIGHT_MATERIAL) continue;
          mm.mesh.setColorAt(slot, brakingBySlot[slot] ? BRAKE_COLOR : mm.baseColor);
        }
      }
      for (const group of modelMeshGroups.values()) {
        for (const mm of group.meshes) {
          if (mm.mesh.instanceColor) mm.mesh.instanceColor.needsUpdate = true;
        }
      }
    }
  }

  const matrix = new Matrix4();
  const scale = new Vector3();
  const color = new Color();

  function makeBoxMesh(cap: number): InstancedMesh<BoxGeometry, MeshLambertMaterial> {
    const m = noCull(new InstancedMesh(geometry, material, cap));
    m.count = cap;
    for (let i = 0; i < cap; i++) m.setMatrixAt(i, ZERO_MATRIX);
    m.instanceMatrix.needsUpdate = true;
    return m;
  }

  /**
   * Rebuilds `old` at a larger capacity, carrying over its existing matrices
   * and colours and zero-scaling the new slots, swapping it into whatever
   * parent `old` currently has (or none, if it was already removed from the
   * scene by a model swap). Used for both the box mesh and every model mesh.
   */
  function rebuildInstancedMesh<G extends BufferGeometry, M extends MeshLambertMaterial>(
    old: InstancedMesh<G, M>,
    cap: number,
  ): InstancedMesh<G, M> {
    const next = noCull(new InstancedMesh(old.geometry, old.material, cap));
    next.count = cap;
    for (let i = 0; i < cap; i++) next.setMatrixAt(i, ZERO_MATRIX);
    for (let i = 0; i < old.count; i++) {
      old.getMatrixAt(i, matrix);
      next.setMatrixAt(i, matrix);
      if (old.instanceColor) {
        old.getColorAt(i, color);
        next.setColorAt(i, color);
      }
    }
    next.instanceMatrix.needsUpdate = true;
    if (next.instanceColor) next.instanceColor.needsUpdate = true;
    const parent = old.parent;
    if (parent) {
      parent.add(next);
      parent.remove(old);
    }
    old.dispose();
    return next;
  }

  /** Builds every (model name, material group) `InstancedMesh`, zero-scaled at every slot, at the given capacity. */
  function buildModelMeshGroups(models: VehicleModelSet, cap: number): Map<string, ModelMeshGroup> {
    const result = new Map<string, ModelMeshGroup>();
    for (const name of allModelNames()) {
      const model = models.get(name);
      if (!model) continue;
      const meshes: ModelMesh[] = model.groups.map((group) => {
        const groupMaterial = new MeshLambertMaterial({ color: group.color });
        const groupMesh = noCull(new InstancedMesh(group.geometry, groupMaterial, cap));
        groupMesh.count = cap;
        for (let i = 0; i < cap; i++) groupMesh.setMatrixAt(i, ZERO_MATRIX);
        groupMesh.instanceMatrix.needsUpdate = true;
        return { materialName: group.materialName, mesh: groupMesh, baseColor: group.color.clone() };
      });
      result.set(name, { meshes });
    }
    return result;
  }

  /** Swaps from box rendering to model rendering. No-op (and disposes `set`) if `dispose()` already ran. */
  function activateModels(set: VehicleModelSet): void {
    if (disposed) {
      set.dispose();
      return;
    }
    modelSet = set;
    modelMeshGroups = buildModelMeshGroups(set, allocator.capacity);
    for (const group of modelMeshGroups.values()) {
      for (const mm of group.meshes) root.add(mm.mesh);
    }
    root.remove(mesh); // boxes are no longer drawn, but `mesh` lives on for growMesh/dispose bookkeeping
    usingModels = true;
  }

  loadVehicleModels()
    .then(activateModels)
    .catch((err: unknown) => {
      console.warn('createCarsView: failed to load vehicle models, staying on box placeholders:', err);
    });

  /** Zero-scales `slot` in every mesh of model `modelName`, if that model has been built yet. */
  function zeroSlotInModel(modelName: string, slot: number): void {
    const group = modelMeshGroups?.get(modelName);
    if (!group) return;
    for (const mm of group.meshes) mm.mesh.setMatrixAt(slot, ZERO_MATRIX);
  }

  function hideSlot(slot: number): void {
    mesh.setMatrixAt(slot, ZERO_MATRIX);
    const previousModel = slotTracker.clear(slot);
    if (previousModel) zeroSlotInModel(previousModel, slot);
    headlights.hideSlot(slot);
  }

  /** Rebuilds every mesh (box + every model's) at the allocator's new capacity, carrying over existing instances. */
  function growCapacity(): void {
    mesh = rebuildInstancedMesh(mesh, allocator.capacity);
    headlights.ensureCapacity(allocator.capacity);
    const grown = new Uint8Array(allocator.capacity);
    grown.set(brakingBySlot);
    brakingBySlot = grown;
    slotTracker.grow(allocator.capacity);
    if (modelMeshGroups) {
      for (const group of modelMeshGroups.values()) {
        for (const mm of group.meshes) mm.mesh = rebuildInstancedMesh(mm.mesh, allocator.capacity);
      }
    }
  }

  function update(frame: TickFrame, prev: TickFrame | null, alpha: number): void {
    const presentIds = new Set(frame.cars.keys());
    const carHeight = theme.cars.height; // box fallback only, see the comment on NORMAL_COLOR above
    NORMAL_COLOR.setHex(theme.cars.bodyColor);
    BRAKE_COLOR.setHex(theme.cars.brakeColor);

    // Slot allocation: a `vehicleId` not present in the newest tick (whether
    // it left the map or the engine recycled its id into a different car — an
    // open question for Sashank) loses its slot, which is zero-scaled so it
    // disappears, and only a fresh `allocate` call ever hands that slot out
    // again.
    const freed = allocator.release(presentIds);
    for (const slot of freed) hideSlot(slot);

    const capacityBefore = allocator.capacity;
    for (const id of frame.cars.keys()) allocator.allocate(id);
    if (allocator.capacity !== capacityBefore) growCapacity();

    for (const [id, car] of frame.cars) {
      const slot = allocator.allocate(id);
      const prevCar: TickCar | undefined = prev?.cars.get(id);
      const pose = interpolateCarPose(lookup, prevCar, car, alpha);
      const type = vehicleTypeByCode(vehicleCodeOf(car.flags));
      const braking = hasFlag(car.flags, TICK_FLAG_BRAKING) || hasFlag(car.flags, TICK_FLAG_STOPPED);
      brakingBySlot[slot] = braking ? 1 : 0;

      // Heading [hx, hy] is a local (east, north) unit vector. Mapped through
      // the same convention as coords.ts (x -> x, y -> -z), forward (+Z)
      // should point along (hx, -hy) in Three space; atan2(x, z) is the
      // standard "yaw that points +Z at (x, z)" formula for Three's
      // right-handed, Y-up rotation. If cars visibly face the wrong way (e.g.
      // backing through turns) in the browser, this is the line to flip.
      const yaw = Math.atan2(pose.heading[0], -pose.heading[1]);

      if (usingModels && modelMeshGroups) {
        const modelName = modelNameFor(type.id, id);
        const previousModel = slotTracker.assign(slot, modelName);
        if (previousModel) zeroSlotInModel(previousModel, slot);

        const group = modelMeshGroups.get(modelName);
        if (group) {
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
          for (const mm of group.meshes) {
            mm.mesh.setMatrixAt(slot, matrix);
            if (mm.materialName === BRAKE_LIGHT_MATERIAL) {
              mm.mesh.setColorAt(slot, braking ? BRAKE_COLOR : mm.baseColor);
            }
          }
        }
      } else {
        const pos = toThree(pose.x, pose.y, 0);
        pos.y += carHeight / 2; // lift the box so it sits on the road, not half-buried in it
        scale.set(type.width, carHeight, type.length);
        matrix.makeRotationY(yaw);
        matrix.scale(scale);
        matrix.setPosition(pos);
        mesh.setMatrixAt(slot, matrix);
        mesh.setColorAt(slot, braking ? BRAKE_COLOR : NORMAL_COLOR);
      }

      headlights.place(slot, pose.x, pose.y, pose.heading[0], pose.heading[1], type.length);
    }

    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    if (modelMeshGroups) {
      for (const group of modelMeshGroups.values()) {
        for (const mm of group.meshes) {
          mm.mesh.instanceMatrix.needsUpdate = true;
          if (mm.mesh.instanceColor) mm.mesh.instanceColor.needsUpdate = true;
        }
      }
    }
    headlights.commit();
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
      if (modelMeshGroups) {
        for (const group of modelMeshGroups.values()) {
          for (const mm of group.meshes) {
            mm.mesh.dispose();
            mm.mesh.material.dispose();
          }
        }
      }
      // Geometries are owned by `modelSet`, not by the meshes built from
      // them, so dispose it last (and separately) rather than per-mesh.
      modelSet?.dispose();
    },
  };
}
