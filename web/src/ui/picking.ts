/**
 * Pointer-down -> pointer-up raycast picking against the network group.
 *
 * `networkView.ts` merges the network into one mesh per (tile, material), so
 * there is no longer one object per lane to hang a pick tag on. Instead each
 * merged mesh carries `userData.pickRanges`: a list of triangle ranges and
 * what each one selects. A raycast hit gives `faceIndex`, and the range
 * holding it gives the edge or node. That is exact (elevation and all), and
 * it raycasts a few dozen objects where it used to walk 7,000.
 */

import { Raycaster, Vector2, type Camera, type Object3D } from 'three';

import { pickRangesOf, type PickTag } from '@web/render/index.js';

export type PickResult = PickTag | null;

/** Pointer moved more than this many CSS pixels between down and up counts as a drag, not a click. */
const CLICK_MOVE_THRESHOLD_PX = 4;

export interface PointerPos {
  x: number;
  y: number;
}

/** True if `up` is close enough to `down` to treat the gesture as a click rather than a camera drag. */
export function isClick(down: PointerPos, up: PointerPos, threshold = CLICK_MOVE_THRESHOLD_PX): boolean {
  const dx = up.x - down.x;
  const dy = up.y - down.y;
  return Math.hypot(dx, dy) <= threshold;
}

/**
 * Raycasts from a normalized-device-coordinate pointer position (`-1..1` on
 * both axes) through `camera` against `root`, returning what the nearest
 * pickable hit selects, or `null` if nothing pickable was hit.
 */
export function pick(ndc: PointerPos, camera: Camera, root: Object3D): PickResult {
  const raycaster = new Raycaster();
  raycaster.setFromCamera(new Vector2(ndc.x, ndc.y), camera);
  const hits = raycaster.intersectObject(root, true);
  for (const hit of hits) {
    const tag = findPickTag(hit.object, hit.faceIndex);
    if (tag) return tag;
  }
  return null;
}

/**
 * Resolves one raycast hit into what it selects, or `null` if that object is
 * not pickable (the merged boundary lines, and the selection highlight, both
 * carry no ranges -- the loop above just moves on to the next hit).
 */
export function findPickTag(object: Object3D, faceIndex: number | null | undefined): PickTag | null {
  const ranges = pickRangesOf(object);
  if (!ranges || faceIndex === undefined || faceIndex === null) return null;
  for (const range of ranges) {
    if (faceIndex >= range.tri0 && faceIndex < range.tri0 + range.triCount) return range.pick;
  }
  return null;
}

/** Converts a pointer event's client coordinates + the canvas's bounding rect into NDC `(-1..1)`. */
export function toNdc(clientX: number, clientY: number, rect: { left: number; top: number; width: number; height: number }): PointerPos {
  return {
    x: ((clientX - rect.left) / rect.width) * 2 - 1,
    y: -(((clientY - rect.top) / rect.height) * 2 - 1),
  };
}
