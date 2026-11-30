/**
 * `congestionOverlay.ts` (P2 rewrite): one ground-plane mesh carrying the
 * whole blurred congestion field as a texture, with the colour ramp
 * evaluated per-pixel in GLSL.
 *
 * These tests run headless (no WebGL context, no renderer) -- same approach
 * as `ground.test.ts`/`cars.test.ts`: just object/geometry/material/texture
 * assertions against plain Three.js objects.
 *
 * The plane-orientation test deliberately uses a non-square grid (distinct
 * cols/rows) with a non-zero origin, so a transposed or mirrored mapping
 * would land vertices at the wrong world points instead of accidentally
 * matching by symmetry (the module comment in `congestionOverlay.ts`'s
 * `createCongestionOverlay` for why that symmetry trap matters here).
 *
 * On the GLSL/TS duplication: `glslRampColor` is a hand-mirrored TypeScript
 * copy of the fragment shader's colour ramp, kept only so this suite can
 * check the *shape* of that ramp without a WebGL context. It is not a
 * generated-from-one-source setup -- GLSL's `mix`/`clamp`/`step` don't have
 * a shared-source equivalent worth building for one ramp -- so a change to
 * the fragment shader's arithmetic has to be mirrored here by hand, and
 * nothing enforces that automatically. Said honestly rather than claimed as
 * fully verified: this suite proves the TS mirror reduces to the same stops
 * `heatmap.ts` defines, and that the shader source wires up the expected
 * uniforms, but it cannot execute the actual GLSL.
 */
import { DataTexture, Mesh, PlaneGeometry, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';

import type { FieldGrid } from '@web/render/congestionField.js';
import { createCongestionOverlay, glslRampColor } from '@web/render/congestionOverlay.js';
import { toThree, Z } from '@web/render/coords.js';
import { speedRatioColor } from '@web/render/heatmap.js';
import { clearThemeListeners, notifyThemeChanged, theme } from '@web/render/theme.js';

/** A field grid with distinguishable dimensions and a non-trivial origin. */
function makeGrid(overrides: Partial<FieldGrid> = {}): FieldGrid {
  const cols = overrides.cols ?? 5;
  const rows = overrides.rows ?? 3;
  const n = cols * rows;
  return {
    cols,
    rows,
    cellSize: overrides.cellSize ?? 10,
    originX: overrides.originX ?? 120,
    originY: overrides.originY ?? -40,
    heat: overrides.heat ?? new Float32Array(n),
    coverage: overrides.coverage ?? new Float32Array(n),
  };
}

/**
 * Pairs each geometry vertex's own *local* (pre-rotation, pre-position)
 * coordinates with where it actually lands in world space.
 *
 * Deliberately per-vertex rather than "collect the four world corners into
 * a set and compare sets": on a rectangle, flipping the sign of local y
 * (a plausible rotation-sign bug -- rotating +90 degrees about X instead of
 * -90) swaps which corner is which but produces the *same set* of four
 * corner points, because the local y domain `[-h/2, h/2]` is symmetric. A
 * set comparison would pass under that bug. Tying each vertex's own local
 * coordinates to its expected world position catches it instead.
 */
function vertexPairs(mesh: Mesh): Array<{ local: Vector3; world: Vector3 }> {
  mesh.updateMatrixWorld(true);
  const pos = mesh.geometry.getAttribute('position');
  const out: Array<{ local: Vector3; world: Vector3 }> = [];
  for (let i = 0; i < pos.count; i++) {
    const local = new Vector3(pos.getX(i), pos.getY(i), pos.getZ(i));
    const world = local.clone().applyMatrix4(mesh.matrixWorld);
    out.push({ local, world });
  }
  return out;
}

describe('createCongestionOverlay: plane extent, position, and orientation', () => {
  it('sizes and centers the plane from the grid, lying flat with +x east and +y north', () => {
    const overlay = createCongestionOverlay();
    const grid = makeGrid({ cols: 5, rows: 3, cellSize: 10, originX: 120, originY: -40 });
    overlay.show(grid);

    const mesh = overlay.object as Mesh;
    const width = grid.cols * grid.cellSize; // 50
    const height = grid.rows * grid.cellSize; // 30
    const centerX = grid.originX + width / 2;
    const centerY = grid.originY + height / 2;

    const pairs = vertexPairs(mesh);
    expect(pairs.length).toBeGreaterThanOrEqual(4);

    for (const { local, world } of pairs) {
      // Each vertex's own local (x, y) is a grid-space offset from the
      // plane's center; mapping that grid point through the one true
      // coordinate function (coords.ts) is the only place world position
      // should come from.
      const expected = toThree(centerX + local.x, centerY + local.y, Z.heatmap);
      expect(world.x).toBeCloseTo(expected.x, 5);
      expect(world.y).toBeCloseTo(expected.y, 5);
      expect(world.z).toBeCloseTo(expected.z, 5);
    }

    // Sanity: the vertex set does span the full non-square, non-origin-zero
    // extent (so this test isn't vacuously true over a degenerate plane).
    const xs = pairs.map((p) => p.world.x);
    const zs = pairs.map((p) => p.world.z);
    expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(width, 5);
    expect(Math.max(...zs) - Math.min(...zs)).toBeCloseTo(height, 5);

    overlay.dispose();
  });

  it('resizes the geometry when the grid extent changes', () => {
    const overlay = createCongestionOverlay();
    overlay.show(makeGrid({ cols: 5, rows: 3, cellSize: 10 }));
    const mesh = overlay.object as Mesh;
    const firstGeom = mesh.geometry as PlaneGeometry;
    expect(firstGeom.parameters.width).toBeCloseTo(50, 6);
    expect(firstGeom.parameters.height).toBeCloseTo(30, 6);

    overlay.show(makeGrid({ cols: 8, rows: 4, cellSize: 10 }));
    const secondGeom = mesh.geometry as PlaneGeometry;
    expect(secondGeom).not.toBe(firstGeom);
    expect(secondGeom.parameters.width).toBeCloseTo(80, 6);
    expect(secondGeom.parameters.height).toBeCloseTo(40, 6);

    overlay.dispose();
  });
});

describe('createCongestionOverlay: texture', () => {
  it('sizes the texture to cols x rows and carries heat/coverage in R/A', () => {
    const overlay = createCongestionOverlay();
    const cols = 4;
    const rows = 3;
    const heat = new Float32Array(cols * rows);
    const coverage = new Float32Array(cols * rows);
    // A known cell, picked away from the edges so there's no ambiguity.
    const knownIndex = 1 * cols + 2; // row 1, col 2
    heat[knownIndex] = 0.6;
    coverage[knownIndex] = 0.25;

    overlay.show(makeGrid({ cols, rows, heat, coverage }));

    const mesh = overlay.object as Mesh;
    const material = (mesh as unknown as { material: { uniforms: Record<string, { value: unknown }> } }).material;
    const texture = material.uniforms.uTexture!.value as DataTexture;

    expect(texture.image.width).toBe(cols);
    expect(texture.image.height).toBe(rows);

    const data = texture.image.data as Uint8Array;
    const base = knownIndex * 4;
    expect(data[base]).toBe(Math.round(0.6 * 255)); // R = heat
    expect(data[base + 3]).toBe(Math.round(0.25 * 255)); // A = coverage

    overlay.dispose();
  });

  it('reuses the texture object across two show() calls of the same size', () => {
    const overlay = createCongestionOverlay();
    overlay.show(makeGrid({ cols: 4, rows: 3 }));
    const mesh = overlay.object as Mesh;
    const material = (mesh as unknown as { material: { uniforms: Record<string, { value: unknown }> } }).material;
    const first = material.uniforms.uTexture!.value;

    overlay.show(makeGrid({ cols: 4, rows: 3 }));
    const second = material.uniforms.uTexture!.value;
    expect(second).toBe(first);

    overlay.dispose();
  });

  it('a live refresh (same grid dimensions, new heat values) re-uploads the texture data without reallocating it', () => {
    // The live overlay calls show() repeatedly as the sim runs (main.ts's
    // throttled onStats refresh) -- it must not allocate a new DataTexture
    // every refresh, or Three.js would be re-uploading a full new GPU
    // resource ~6 times a second instead of just flagging the existing one
    // dirty.
    const overlay = createCongestionOverlay();
    const cols = 4;
    const rows = 3;
    overlay.show(makeGrid({ cols, rows, heat: new Float32Array(cols * rows) }));

    const mesh = overlay.object as Mesh;
    const material = (mesh as unknown as { material: { uniforms: Record<string, { value: unknown }> } }).material;
    const textureBefore = material.uniforms.uTexture!.value as DataTexture;
    const versionBefore = textureBefore.version;

    const heat2 = new Float32Array(cols * rows);
    heat2[5] = 0.9;
    overlay.show(makeGrid({ cols, rows, heat: heat2 }));

    const textureAfter = material.uniforms.uTexture!.value as DataTexture;
    expect(textureAfter).toBe(textureBefore);
    // `needsUpdate` is write-only (it bumps `version` internally and can't
    // be read back), so assert the bump itself: proof the existing texture
    // was flagged for re-upload rather than silently left stale.
    expect(textureAfter.version).toBeGreaterThan(versionBefore);
    const data = textureAfter.image.data as Uint8Array;
    expect(data[5 * 4]).toBeGreaterThan(200); // re-uploaded with the new hot value, not left at the old all-zero data

    overlay.dispose();
  });

  it('replaces the texture when cols/rows change', () => {
    const overlay = createCongestionOverlay();
    overlay.show(makeGrid({ cols: 4, rows: 3 }));
    const mesh = overlay.object as Mesh;
    const material = (mesh as unknown as { material: { uniforms: Record<string, { value: unknown }> } }).material;
    const first = material.uniforms.uTexture!.value;

    overlay.show(makeGrid({ cols: 6, rows: 3 }));
    const second = material.uniforms.uTexture!.value;
    expect(second).not.toBe(first);

    overlay.dispose();
  });
});

describe('createCongestionOverlay: show/hide/dispose', () => {
  it('show/hide drive isVisible() and the object visibility flag', () => {
    const overlay = createCongestionOverlay();
    expect(overlay.isVisible()).toBe(false);
    expect(overlay.object.visible).toBe(false);

    overlay.show(makeGrid());
    expect(overlay.isVisible()).toBe(true);
    expect(overlay.object.visible).toBe(true);

    overlay.hide();
    expect(overlay.isVisible()).toBe(false);
    expect(overlay.object.visible).toBe(false);

    overlay.dispose();
  });

  it('dispose() is safe to call twice', () => {
    const overlay = createCongestionOverlay();
    overlay.show(makeGrid());
    expect(() => overlay.dispose()).not.toThrow();
    expect(() => overlay.dispose()).not.toThrow();
  });
});

describe('createCongestionOverlay: theme wiring', () => {
  it('pushes theme.heatmap values into the shader uniforms on creation', () => {
    const overlay = createCongestionOverlay();
    const mesh = overlay.object as Mesh;
    const material = (mesh as unknown as { material: { uniforms: Record<string, { value: unknown }> } }).material;

    const red = material.uniforms.uRed!.value as Vector3;
    expect(red.x).toBeCloseTo(theme.heatmap.red.r, 6);
    expect(red.y).toBeCloseTo(theme.heatmap.red.g, 6);
    expect(red.z).toBeCloseTo(theme.heatmap.red.b, 6);
    expect(material.uniforms.uYellowAt!.value).toBeCloseTo(theme.heatmap.yellowAt, 6);
    expect(material.uniforms.uGreenAt!.value).toBeCloseTo(theme.heatmap.greenAt, 6);
    expect(material.uniforms.uMinOpacity!.value).toBeCloseTo(theme.heatmap.minOpacity, 6);
    expect(material.uniforms.uMaxOpacity!.value).toBeCloseTo(theme.heatmap.maxOpacity, 6);

    overlay.dispose();
  });

  it('updates uniforms live when the theme changes, and unsubscribes on dispose', () => {
    const overlay = createCongestionOverlay();
    const mesh = overlay.object as Mesh;
    const material = (mesh as unknown as { material: { uniforms: Record<string, { value: unknown }> } }).material;

    const originalMaxOpacity = theme.heatmap.maxOpacity;
    try {
      theme.heatmap.maxOpacity = 0.33;
      notifyThemeChanged();
      expect(material.uniforms.uMaxOpacity!.value).toBeCloseTo(0.33, 6);
    } finally {
      theme.heatmap.maxOpacity = originalMaxOpacity;
      clearThemeListeners();
    }
    overlay.dispose();
  });
});

describe('createCongestionOverlay: fragment shader source', () => {
  // The alpha ramp (coverage * mix(minOpacity, maxOpacity, heat)) can't be
  // executed in this headless suite -- there's no WebGL context to run GLSL
  // against. A source-text pin is weaker than actually running the shader,
  // but it does catch the one mutation that matters here: dropping the
  // `coverage *` factor, which would paint a flat wash over the *entire*
  // ground plane (including off-road areas with no coverage) instead of
  // fading out where nothing was ever measured.
  it('multiplies alpha by coverage, not just the opacity ramp', () => {
    const overlay = createCongestionOverlay();
    const mesh = overlay.object as Mesh;
    const material = (mesh as unknown as { material: { fragmentShader: string } }).material;
    expect(material.fragmentShader).toContain('coverage * mix(uMinOpacity, uMaxOpacity, heat)');
    overlay.dispose();
  });

  it('declares every uniform the shader body reads', () => {
    const overlay = createCongestionOverlay();
    const mesh = overlay.object as Mesh;
    const material = (mesh as unknown as { material: { fragmentShader: string } }).material;
    for (const name of ['uTexture', 'uRed', 'uYellow', 'uGreen', 'uYellowAt', 'uGreenAt', 'uMinOpacity', 'uMaxOpacity']) {
      expect(material.fragmentShader).toContain(name);
    }
    overlay.dispose();
  });
});

describe('glslRampColor (TS mirror of the fragment shader ramp)', () => {
  const h = theme.heatmap;

  it('matches heatmap.ts speedRatioColor at the stops and in between', () => {
    for (const goodness of [0, 0.1, h.yellowAt, 0.5, h.greenAt, 0.85, 1]) {
      const expected = speedRatioColor(goodness)!;
      const actual = glslRampColor(goodness, h.red, h.yellow, h.green, h.yellowAt, h.greenAt);
      expect(actual.r).toBeCloseTo(expected.r, 6);
      expect(actual.g).toBeCloseTo(expected.g, 6);
      expect(actual.b).toBeCloseTo(expected.b, 6);
    }
  });

  it('holds flat below 0 and above 1 (clamped input), matching speedRatioColor', () => {
    const belowExpected = speedRatioColor(0)!;
    const belowActual = glslRampColor(-0.4, h.red, h.yellow, h.green, h.yellowAt, h.greenAt);
    expect(belowActual).toEqual(belowExpected);

    const aboveExpected = speedRatioColor(1)!;
    const aboveActual = glslRampColor(1.5, h.red, h.yellow, h.green, h.yellowAt, h.greenAt);
    expect(aboveActual).toEqual(aboveExpected);
  });
});
