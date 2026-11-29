/**
 * Exercises `ModelSlotTracker`, the pure slot<->model-name bookkeeping
 * `render/cars.ts` uses to keep its per-model `InstancedMesh`es in lockstep
 * when a slot is (re)assigned to a different vendored vehicle model, or
 * freed entirely. No Three.js, no GPU, no network -- plain data.
 */
import { describe, expect, it } from 'vitest';

import { ModelSlotTracker } from '@web/render/carsModels.js';

describe('ModelSlotTracker', () => {
  it('starts every slot unassigned', () => {
    const tracker = new ModelSlotTracker(4);
    expect(tracker.modelAt(0)).toBeNull();
    expect(tracker.modelAt(3)).toBeNull();
    expect(tracker.capacity).toBe(4);
  });

  it('assigning a fresh slot to a model returns null (nothing to zero)', () => {
    const tracker = new ModelSlotTracker(4);
    expect(tracker.assign(3, 'sedan')).toBeNull();
    expect(tracker.modelAt(3)).toBe('sedan');
  });

  it('re-assigning a slot to the same model it already holds returns null', () => {
    const tracker = new ModelSlotTracker(4);
    tracker.assign(3, 'sedan');
    expect(tracker.assign(3, 'sedan')).toBeNull();
    expect(tracker.modelAt(3)).toBe('sedan');
  });

  it('assigning slot 3 to model A then to model B returns A, so the caller zeroes slot 3 in model A', () => {
    const tracker = new ModelSlotTracker(4);
    tracker.assign(3, 'sedan');
    const previous = tracker.assign(3, 'van');
    expect(previous).toBe('sedan');
    expect(tracker.modelAt(3)).toBe('van');
  });

  it('clearing a slot returns the model that held it, and the slot becomes unassigned', () => {
    const tracker = new ModelSlotTracker(4);
    tracker.assign(2, 'taxi');
    expect(tracker.clear(2)).toBe('taxi');
    expect(tracker.modelAt(2)).toBeNull();
    // Clearing an already-empty slot returns null, not the stale name.
    expect(tracker.clear(2)).toBeNull();
  });

  it('grow extends capacity and leaves existing assignments untouched', () => {
    const tracker = new ModelSlotTracker(2);
    tracker.assign(1, 'suv');
    tracker.grow(5);
    expect(tracker.capacity).toBe(5);
    expect(tracker.modelAt(1)).toBe('suv');
    expect(tracker.modelAt(4)).toBeNull();
  });

  it('grow is a no-op if the requested capacity is not larger', () => {
    const tracker = new ModelSlotTracker(4);
    tracker.assign(0, 'hatchbackSports');
    tracker.grow(2);
    expect(tracker.capacity).toBe(4);
    expect(tracker.modelAt(0)).toBe('hatchbackSports');
  });

  it('independent slots keep independent model assignments', () => {
    const tracker = new ModelSlotTracker(4);
    tracker.assign(0, 'sedan');
    tracker.assign(1, 'van');
    tracker.assign(2, 'taxi');
    expect(tracker.assign(1, 'suv')).toBe('van');
    expect(tracker.modelAt(0)).toBe('sedan');
    expect(tracker.modelAt(1)).toBe('suv');
    expect(tracker.modelAt(2)).toBe('taxi');
  });
});
