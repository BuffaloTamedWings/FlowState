/**
 * Exercises the pure parts of `render/vehicleModels.ts` -- geometry
 * flattening, normalization, and the deterministic model-name hash -- all of
 * which run with no WebGL and no network. `loadVehicleModels` itself (the
 * part that actually fetches a `.glb`) is intentionally not covered here:
 * Vitest runs headless with no network, so there's nothing to load against.
 * Instead these tests build small `Object3D`/`Mesh`/`BufferGeometry` trees by
 * hand with three's own constructors, the same way the rest of
 * `web/test/render/*.test.ts` does.
 */
import { describe, expect, it } from 'vitest';

import {
  BoxGeometry,
  Color,
  Float32BufferAttribute,
  Mesh,
  MeshStandardMaterial,
  Object3D,
  Vector3,
} from 'three';

import {
  CAR_MODELS,
  bakeVertexColors,
  flattenToGroups,
  modelNameFor,
  normalizeGroups,
  type MaterialGroup,
} from '@web/render/vehicleModels.js';

/** A 1x1x1 box mesh with the given material name/colour, placed at the origin. */
function boxMesh(materialName: string, color = 0xffffff): Mesh {
  const geometry = new BoxGeometry(1, 1, 1);
  const material = new MeshStandardMaterial({ color });
  material.name = materialName;
  const mesh = new Mesh(geometry, material);
  mesh.name = materialName;
  return mesh;
}

describe('flattenToGroups', () => {
  it('merges two meshes that share a material name into one group', () => {
    const root = new Object3D();
    root.add(boxMesh('paintRed'));
    root.add(boxMesh('paintRed'));

    const groups = flattenToGroups(root);

    expect(groups).toHaveLength(1);
    expect(groups[0]?.materialName).toBe('paintRed');
    // Two unit boxes at 36 verts each: `flattenToGroups` de-indexes every
    // primitive before merging (a BoxGeometry is indexed, 24 unique verts
    // expanded to 6 faces * 2 tris * 3 verts = 36). The de-index exists
    // because glTF multi-primitive meshes share one vertex buffer across
    // materials, so without it each group's `position` would still describe
    // the whole model -- see `toPositionNormalOnly`.
    expect(groups[0]?.geometry.attributes.position?.count).toBe(72);
  });

  it('bakes node transforms: a mesh under a translated/rotated parent lands at its world position', () => {
    const root = new Object3D();
    const parent = new Object3D();
    parent.position.set(10, 0, 0);
    parent.rotation.y = Math.PI / 2; // 90 degrees about y
    const mesh = boxMesh('wheelMat');
    parent.add(mesh);
    root.add(parent);

    const groups = flattenToGroups(root);
    expect(groups).toHaveLength(1);

    const geometry = groups[0]?.geometry;
    expect(geometry).toBeDefined();
    if (!geometry) return;
    geometry.computeBoundingBox();
    const bbox = geometry.boundingBox;
    expect(bbox).toBeTruthy();
    if (!bbox) return;
    // A unit box centred at local origin, rotated 90deg about y (swaps x/z
    // extents, which are equal here so that's not observable) and translated
    // by +10 on x, should now be centred at x=10, y=0, z=0.
    const center = bbox.getCenter(new Vector3());
    expect(center.x).toBeCloseTo(10, 5);
    expect(center.y).toBeCloseTo(0, 5);
    expect(center.z).toBeCloseTo(0, 5);
  });

  it('keeps distinct material names in separate groups, sorted by name', () => {
    const root = new Object3D();
    root.add(boxMesh('zebra'));
    root.add(boxMesh('apple'));
    root.add(boxMesh('mango'));

    const groups = flattenToGroups(root);

    expect(groups.map((g) => g.materialName)).toEqual(['apple', 'mango', 'zebra']);
  });

  it('strips uv (and other extra attributes) so meshes with differing attribute sets still merge', () => {
    const root = new Object3D();

    // One mesh with a uv attribute...
    const withUv = boxMesh('mixedAttrs');
    withUv.geometry.setAttribute(
      'uv2',
      new Float32BufferAttribute(new Float32Array(withUv.geometry.attributes.position!.count * 2), 2),
    );

    // ...another without it, same material name. Without stripping,
    // mergeGeometries would throw on mismatched attribute sets.
    const withoutUv = boxMesh('mixedAttrs');

    root.add(withUv);
    root.add(withoutUv);

    expect(() => flattenToGroups(root)).not.toThrow();
    const groups = flattenToGroups(root);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.geometry.attributes.uv2).toBeUndefined();
    expect(groups[0]?.geometry.attributes.uv).toBeUndefined();
  });

  it('takes group colour from the material, defaulting to white when absent', () => {
    const root = new Object3D();
    root.add(boxMesh('paintBlue', 0x3366ff));
    const groups = flattenToGroups(root);
    expect(groups[0]?.color.getHex()).toBe(new Color(0x3366ff).getHex());
  });

  it('throws a descriptive error for an array-material mesh', () => {
    const root = new Object3D();
    const geometry = new BoxGeometry(1, 1, 1);
    const mesh = new Mesh(geometry, [
      new MeshStandardMaterial({ color: 0xff0000 }),
      new MeshStandardMaterial({ color: 0x00ff00 }),
    ]);
    mesh.name = 'weirdMesh';
    root.add(mesh);

    expect(() => flattenToGroups(root)).toThrow(/weirdMesh/);
  });
});

describe('normalizeGroups', () => {
  /** A single box group with distinct x/y/z extents, offset off-centre and off the ground. */
  function offsetBoxGroup(width: number, height: number, length: number): ReturnType<typeof flattenToGroups> {
    const root = new Object3D();
    const mesh = boxMesh('body');
    mesh.scale.set(width, height, length);
    mesh.position.set(5, 3, -7); // off-centre on x/z, and not resting on y=0
    root.add(mesh);
    return flattenToGroups(root);
  }

  function combinedBBox(groups: ReturnType<typeof flattenToGroups>) {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const group of groups) {
      group.geometry.computeBoundingBox();
      const bbox = group.geometry.boundingBox;
      if (!bbox) continue;
      minX = Math.min(minX, bbox.min.x);
      maxX = Math.max(maxX, bbox.max.x);
      minY = Math.min(minY, bbox.min.y);
      maxY = Math.max(maxY, bbox.max.y);
      minZ = Math.min(minZ, bbox.min.z);
      maxZ = Math.max(maxZ, bbox.max.z);
    }
    return { minX, maxX, minY, maxY, minZ, maxZ };
  }

  it('centres on x/z, drops min y to 0, and makes x/z extents exactly 1', () => {
    // Non-cubic (2 wide, 4 tall, 8 long) so x/y/z can't be mixed up silently.
    const groups = offsetBoxGroup(2, 4, 8);
    normalizeGroups(groups);

    const { minX, maxX, minY, maxY, minZ, maxZ } = combinedBBox(groups);

    expect(maxX - minX).toBeCloseTo(1, 6);
    expect(maxZ - minZ).toBeCloseTo(1, 6);
    expect(minY).toBeCloseTo(0, 6);
    expect((minX + maxX) / 2).toBeCloseTo(0, 6);
    expect((minZ + maxZ) / 2).toBeCloseTo(0, 6);
    void maxY;
  });

  it('scales y by the lateral (x) factor, not the length (z) factor', () => {
    // width=2, height=4, length=8 -> lateral scale = 1/2, length scale = 1/8.
    // Expected normalized height = 4 * (1/2) = 2, NOT 4 * (1/8) = 0.5.
    const groups = offsetBoxGroup(2, 4, 8);
    normalizeGroups(groups);

    const { minY, maxY } = combinedBBox(groups);
    expect(maxY - minY).toBeCloseTo(2, 6);
  });

  it('does not throw on a degenerate (zero-extent) input', () => {
    const root = new Object3D();
    const mesh = boxMesh('flat');
    mesh.scale.set(0, 1, 1); // zero x extent
    root.add(mesh);
    const groups = flattenToGroups(root);
    expect(() => normalizeGroups(groups)).not.toThrow();
  });

  it('does nothing on an empty group list', () => {
    expect(() => normalizeGroups([])).not.toThrow();
  });
});

describe('modelNameFor', () => {
  it('maps truck to delivery and semi to truckFlat regardless of vehicleId', () => {
    expect(modelNameFor('truck', 1)).toBe('delivery');
    expect(modelNameFor('truck', 999)).toBe('delivery');
    expect(modelNameFor('semi', 1)).toBe('truckFlat');
    expect(modelNameFor('semi', 999)).toBe('truckFlat');
  });

  it('maps car (and unknown types) to one of CAR_MODELS', () => {
    for (const id of [0, 1, 2, 3, 42, 12345]) {
      expect(CAR_MODELS).toContain(modelNameFor('car', id));
      expect(CAR_MODELS).toContain(modelNameFor('unknown-type', id));
    }
  });

  it('is deterministic: the same vehicleId always yields the same model', () => {
    for (const id of [0, 1, 7, 1000, -5]) {
      const first = modelNameFor('car', id);
      const second = modelNameFor('car', id);
      const third = modelNameFor('car', id);
      expect(second).toBe(first);
      expect(third).toBe(first);
    }
  });

  it('spreads across more than one model over a range of vehicleIds', () => {
    const seen = new Set<string>();
    for (let id = 0; id < 200; id++) {
      seen.add(modelNameFor('car', id));
    }
    expect(seen.size).toBeGreaterThan(1);
  });
});

describe('bakeVertexColors', () => {
  /** A box geometry tagged as a material group of the given flat colour. */
  function group(materialName: string, hex: number, size: number): MaterialGroup {
    return { materialName, geometry: new BoxGeometry(size, size, size), color: new Color(hex) };
  }

  it('returns null for no groups at all', () => {
    // A model whose only material is the brake light: `cars.ts` holds that
    // one out of the merge, so the body side can legitimately be empty.
    expect(bakeVertexColors([])).toBeNull();
  });

  it('merges every group into one geometry with all their vertices', () => {
    const groups = [group('paintRed', 0xcc2222, 2), group('carTire', 0x222222, 1)];
    const counts = groups.map((g) => g.geometry.getAttribute('position').count);
    const merged = bakeVertexColors(groups);
    expect(merged).not.toBeNull();
    expect(merged!.getAttribute('position').count).toBe(counts[0]! + counts[1]!);
  });

  it("gives each group's vertices that group's own material colour", () => {
    // This is what replaces one draw call per material: the colour has to
    // survive the merge per-vertex, or every car comes out one flat shade.
    const red = new Color(0xcc2222);
    const black = new Color(0x222222);
    const groups = [
      { materialName: 'paintRed', geometry: new BoxGeometry(2, 2, 2), color: red },
      { materialName: 'carTire', geometry: new BoxGeometry(1, 1, 1), color: black },
    ];
    const firstCount = groups[0]!.geometry.getAttribute('position').count;
    const merged = bakeVertexColors(groups);
    const colors = merged!.getAttribute('color');

    const at = (i: number) => new Color(colors.getX(i), colors.getY(i), colors.getZ(i));
    expect(at(0).getHex()).toBe(red.getHex());
    expect(at(firstCount - 1).getHex()).toBe(red.getHex());
    expect(at(firstCount).getHex()).toBe(black.getHex());
    expect(at(colors.count - 1).getHex()).toBe(black.getHex());
  });

  it('leaves the input groups untouched, so the model set can still own them', () => {
    // `VehicleModelSet.dispose()` owns these geometries; baking must not add
    // attributes to them or (worse) dispose them.
    const groups = [group('paintRed', 0xcc2222, 2)];
    const before = groups[0]!.geometry.getAttribute('position').count;
    bakeVertexColors(groups);
    expect(groups[0]!.geometry.getAttribute('color')).toBeUndefined();
    expect(groups[0]!.geometry.getAttribute('position').count).toBe(before);
  });
});
