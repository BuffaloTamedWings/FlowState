/**
 * Renders a `FieldGrid` (`congestionField.ts`) as one blurred ground-plane
 * overlay (P2 rewrite, see `docs/frontend-plan.md`). This replaces the old
 * per-lane heatmap (`heatmap.ts`'s colour logic is still used, but
 * `heatmapView.ts` — which tinted individual lane meshes — is gone): instead
 * of colouring ribbons, the whole blurred field is uploaded as one texture
 * and painted across a single plane, so it reads as a weather-map blob
 * rather than a patchwork of coloured streets.
 *
 * No DOM beyond what Three.js itself touches (a `<canvas>` via the shared
 * renderer) — this module just builds geometry/material/texture and exposes
 * show/hide. `main.ts` owns when to call them.
 */

import {
  ClampToEdgeWrapping,
  DataTexture,
  LinearFilter,
  Mesh,
  type Object3D,
  PlaneGeometry,
  RGBAFormat,
  ShaderMaterial,
  UnsignedByteType,
  Vector3,
} from 'three';

import type { FieldGrid } from './congestionField.js';
import { toThree, Z } from './coords.js';
import { subscribeTheme, theme, type ThemeRGB } from './theme.js';

export interface CongestionOverlay {
  object: Object3D;
  /** Uploads a built grid and makes the overlay visible. */
  show(grid: FieldGrid): void;
  hide(): void;
  isVisible(): boolean;
  dispose(): void;
}

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, Number.isFinite(v) ? v : 0));
}

// ---------------------------------------------------------------------------
// Shaders
// ---------------------------------------------------------------------------

const VERTEX_SHADER = /* glsl */ `
varying vec2 vUv;

void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const FRAGMENT_SHADER = /* glsl */ `
uniform sampler2D uTexture;
uniform vec3 uRed;
uniform vec3 uYellow;
uniform vec3 uGreen;
uniform float uYellowAt;
uniform float uGreenAt;
uniform float uMinOpacity;
uniform float uMaxOpacity;

varying vec2 vUv;

void main() {
  vec4 texel = texture2D(uTexture, vUv);
  float heat = texel.r;
  float coverage = texel.a;

  // Off-road areas (no nearby path deposited anything there) stay clear
  // rather than painting a flat tint over the whole ground plane.
  if (coverage < 0.004) {
    discard;
  }

  // Mirrors heatmap.ts's speedRatioColor: red at goodness = 0, yellow at
  // uYellowAt, green at uGreenAt and above, linearly blended between and
  // held flat outside those stops. Expressed as two mixes (red->yellow,
  // yellow->green) selected by which side of uYellowAt 'goodness' falls on
  // -- a mix-based select (step), not a branch.
  float goodness = clamp(1.0 - heat, 0.0, 1.0);
  float lowT = uYellowAt > 0.0 ? clamp(goodness / uYellowAt, 0.0, 1.0) : 1.0;
  vec3 lowSeg = mix(uRed, uYellow, lowT);
  float highSpan = max(uGreenAt - uYellowAt, 1e-6);
  float highT = clamp((goodness - uYellowAt) / highSpan, 0.0, 1.0);
  vec3 highSeg = mix(uYellow, uGreen, highT);
  float seg = step(uYellowAt, goodness);
  vec3 color = mix(lowSeg, highSeg, seg);

  // Alpha ramps with congestion rather than sitting at one flat value: a
  // shade of green barely differs from another shade of green (same for
  // red), so a uniform-alpha wash hides exactly the hot spots it should be
  // showing. Ramping opacity with heat lets jams pop out of a faint
  // "measured, fine here" background -- the same trick precipitation maps
  // use (light drizzle barely visible, a storm cell solid).
  float alpha = coverage * mix(uMinOpacity, uMaxOpacity, heat);

  gl_FragColor = vec4(color, alpha);
}
`;

/**
 * Pure mirror of the fragment shader's colour ramp above, in TypeScript.
 * Exists only so tests can check the GLSL math without a WebGL context --
 * it is never called at runtime by the renderer. Keep this in lockstep with
 * `FRAGMENT_SHADER` by hand; the two are not generated from one source (see
 * the module comment in `congestionOverlay.test.ts` for why a single shared
 * source wasn't practical here: GLSL's `mix`/`step`/`clamp` don't have a
 * drop-in TS equivalent worth building just for this one ramp, and
 * `heatmap.ts`'s own `speedRatioColor` already is that shared source for the
 * *values* — this function exists to prove the shader's piecewise arithmetic
 * reduces to the same stops, not to replace it).
 */
export function glslRampColor(
  goodness: number,
  red: ThemeRGB,
  yellow: ThemeRGB,
  green: ThemeRGB,
  yellowAt: number,
  greenAt: number,
): ThemeRGB {
  const mixRGB = (a: ThemeRGB, b: ThemeRGB, t: number): ThemeRGB => ({
    r: a.r + (b.r - a.r) * t,
    g: a.g + (b.g - a.g) * t,
    b: a.b + (b.b - a.b) * t,
  });

  const g = clamp01(goodness);
  const lowT = yellowAt > 0 ? clamp01(g / yellowAt) : 1;
  const lowSeg = mixRGB(red, yellow, lowT);
  const highSpan = Math.max(greenAt - yellowAt, 1e-6);
  const highT = clamp01((g - yellowAt) / highSpan);
  const highSeg = mixRGB(yellow, green, highT);
  const seg = g >= yellowAt ? 1 : 0; // step(yellowAt, g)
  return mixRGB(lowSeg, highSeg, seg);
}

// ---------------------------------------------------------------------------
// Overlay
// ---------------------------------------------------------------------------

export function createCongestionOverlay(): CongestionOverlay {
  const material = new ShaderMaterial({
    uniforms: {
      uTexture: { value: null as DataTexture | null },
      uRed: { value: new Vector3() },
      uYellow: { value: new Vector3() },
      uGreen: { value: new Vector3() },
      uYellowAt: { value: 0 },
      uGreenAt: { value: 0 },
      uMinOpacity: { value: 0 },
      uMaxOpacity: { value: 0 },
    },
    vertexShader: VERTEX_SHADER,
    fragmentShader: FRAGMENT_SHADER,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    fog: false, // unaffected by scene fog, and (being a ShaderMaterial with no light uniforms) already unaffected by scene lighting
  });

  function applyThemeToUniforms(): void {
    const h = theme.heatmap;
    (material.uniforms.uRed!.value as Vector3).set(h.red.r, h.red.g, h.red.b);
    (material.uniforms.uYellow!.value as Vector3).set(h.yellow.r, h.yellow.g, h.yellow.b);
    (material.uniforms.uGreen!.value as Vector3).set(h.green.r, h.green.g, h.green.b);
    material.uniforms.uYellowAt!.value = h.yellowAt;
    material.uniforms.uGreenAt!.value = h.greenAt;
    material.uniforms.uMinOpacity!.value = h.minOpacity;
    material.uniforms.uMaxOpacity!.value = h.maxOpacity;
  }
  applyThemeToUniforms();
  const unsubscribe = subscribeTheme(() => applyThemeToUniforms());

  const mesh = new Mesh(new PlaneGeometry(1, 1), material);
  mesh.name = 'congestionOverlay';
  mesh.visible = false;

  // `PlaneGeometry` is built flat in its own XY plane with vertices at
  // local (x, y, 0) for x in [-w/2, w/2], y in [-h/2, h/2] (y increasing
  // "up" the plane) and its normal along local +Z. We need it lying flat on
  // the ground with local +x -> world east and local +y -> world north.
  //
  // Rotating `Math.PI / -2` (i.e. -90 degrees) about the local X axis sends
  // a point (x, y, 0) to (x, y*cos(-90) - 0*sin(-90), y*sin(-90) + 0*cos(-90))
  // = (x, 0, -y). Composed with the mesh's own position offset (set in
  // `show()` via `toThree`, which maps local (gx, gy, z) -> three (gx, z,
  // -gy)), a plane-local point (x, y, 0) with the plane centered at grid
  // point (cx, cy) therefore lands at three (cx + x, Z.heatmap, -(cy + y)) --
  // exactly `toThree(cx + x, cy + y, Z.heatmap)`. So local plane +x is grid
  // +x (east) and local plane +y is grid +y (north), unflipped: no mirror,
  // no transpose.
  mesh.rotation.x = -Math.PI / 2;

  let currentCols = 0;
  let currentRows = 0;
  let currentGeomWidth = -1;
  let currentGeomHeight = -1;
  let texture: DataTexture | null = null;
  let disposed = false;

  function show(grid: FieldGrid): void {
    if (disposed) return;
    const { cols, rows, cellSize, originX, originY } = grid;
    const width = cols * cellSize;
    const height = rows * cellSize;

    if (width !== currentGeomWidth || height !== currentGeomHeight) {
      mesh.geometry.dispose();
      mesh.geometry = new PlaneGeometry(width, height);
      currentGeomWidth = width;
      currentGeomHeight = height;
    }

    const centerX = originX + width / 2;
    const centerY = originY + height / 2;
    mesh.position.copy(toThree(centerX, centerY, Z.heatmap));

    if (!texture || cols !== currentCols || rows !== currentRows) {
      texture?.dispose();
      const data = new Uint8Array(Math.max(1, cols) * Math.max(1, rows) * 4);
      texture = new DataTexture(data, cols, rows, RGBAFormat, UnsignedByteType);
      texture.minFilter = LinearFilter;
      texture.magFilter = LinearFilter;
      texture.wrapS = ClampToEdgeWrapping;
      texture.wrapT = ClampToEdgeWrapping;
      currentCols = cols;
      currentRows = rows;
      material.uniforms.uTexture!.value = texture;
    }

    const data = texture.image.data as Uint8Array;
    for (let i = 0; i < cols * rows; i++) {
      const heat = clamp01(grid.heat[i] ?? 0);
      const coverage = clamp01(grid.coverage[i] ?? 0);
      const base = i * 4;
      data[base] = Math.round(heat * 255);
      data[base + 1] = 0;
      data[base + 2] = 0;
      data[base + 3] = Math.round(coverage * 255);
    }
    texture.needsUpdate = true;

    mesh.visible = true;
  }

  function hide(): void {
    mesh.visible = false;
  }

  return {
    object: mesh,
    show,
    hide,
    isVisible(): boolean {
      return mesh.visible;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      unsubscribe();
      mesh.geometry.dispose();
      material.dispose();
      texture?.dispose();
    },
  };
}
