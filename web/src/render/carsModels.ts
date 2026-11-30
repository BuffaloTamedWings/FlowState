/**
 * Pure, GPU-free slot <-> model-name bookkeeping for `cars.ts`'s real-vehicle
 * rendering (plan step 11 follow-up: Kenney models instead of boxes).
 *
 * `cars.ts` shares one "slot" namespace (`SlotAllocator`, in `carsCore.ts`)
 * across every vendored model's `InstancedMesh`es: a car in slot `s` must be
 * drawn at index `s` in *its* model's meshes and zero-scaled at index `s` in
 * every *other* model's meshes, or a car that switches model (new vehicle
 * reusing a recycled slot) or leaves the map leaves a stale, invisible-to-
 * the-allocator copy of itself behind in whichever model it used to be.
 *
 * This class is only the bookkeeping -- it hands back the model name that
 * just lost the slot (if any) and leaves actually zeroing that model's
 * meshes to the caller, which is why it has no Three.js import and can be
 * unit tested with no GPU at all.
 */

/** Maps `slot -> model name`, `null` meaning "no model assigned to this slot". */
export class ModelSlotTracker {
  private modelBySlot: (string | null)[];

  constructor(capacity: number) {
    this.modelBySlot = new Array(capacity).fill(null) as (string | null)[];
  }

  get capacity(): number {
    return this.modelBySlot.length;
  }

  /** The model currently assigned to `slot`, or `null` if none. */
  modelAt(slot: number): string | null {
    return this.modelBySlot[slot] ?? null;
  }

  /**
   * Assigns `model` to `slot`. Returns the *previous* model name occupying
   * `slot` if it differs from `model` -- the caller must zero that model's
   * meshes at this slot index, since it is no longer this car's model -- or
   * `null` if the slot already held this exact model (nothing to zero) or
   * held nothing at all.
   */
  assign(slot: number, model: string): string | null {
    const previous = this.modelBySlot[slot] ?? null;
    this.modelBySlot[slot] = model;
    return previous !== null && previous !== model ? previous : null;
  }

  /**
   * Clears `slot` (its car left the map this tick). Returns the model that
   * held it, if any, so the caller knows which model's meshes to zero.
   */
  clear(slot: number): string | null {
    const previous = this.modelBySlot[slot] ?? null;
    this.modelBySlot[slot] = null;
    return previous;
  }

  /** Grows the tracker to `capacity` slots, leaving existing assignments intact. */
  grow(capacity: number): void {
    while (this.modelBySlot.length < capacity) this.modelBySlot.push(null);
  }
}
