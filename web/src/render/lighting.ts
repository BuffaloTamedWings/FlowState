/**
 * The three times of day (plan step 11).
 *
 * `preset.lighting` ('morning' | 'afternoon' | 'night') was dead data until
 * now: all three presets rendered under the same flat white rig, which made the
 * demo's whole "pick a time of day" framing invisible. This module turns that
 * string into a sun direction/colour/intensity, an ambient fill, a scene
 * background and a fog band, all read from `theme.lighting[mode]`.
 *
 * It is a *look* change, not a sim change: `main.ts` applies it the moment the
 * preset picker changes, without waiting for a Run.
 *
 * Reusing one `DirectionalLight` and one `AmbientLight` for every mode (rather
 * than swapping rigs) keeps Three's material shader programs stable — changing
 * the *number* of lights in a scene forces a shader recompile and a visible
 * hitch on every material.
 */

import { AmbientLight, Color, DirectionalLight, Fog, PCFSoftShadowMap, type Scene, type WebGLRenderer } from 'three';

import type { Bounds } from '@shared/common.js';

import { toThree } from './coords.js';
import { lightingMode, resolveLightingName, theme, type LightingModeTheme } from './theme.js';

export interface LightingRig {
  sun: DirectionalLight;
  ambient: AmbientLight;
  /** The mode name currently applied. */
  mode: 'morning' | 'afternoon' | 'night';
  /** True when the applied mode wants the fake car headlights on. */
  headlights: boolean;
  /**
   * Local-meter point the sun aims at, set by `configureShadowCamera` from
   * the scenario bounds. Held on the rig because `applyLighting` reruns on
   * every preset change and would otherwise re-aim the sun at the origin.
   */
  shadowCenter: { x: number; y: number };
}

/**
 * Where to put the shadow camera and how big to make it, in local meters.
 *
 * The old version measured `max(hypot(corner))` -- distance from the *origin*
 * -- which only sizes correctly for bounds centred on it. Downtown Dallas is
 * not: it got a 2570 m frustum for a 1442 x 1803 m map, 1.25 m per shadow
 * texel against the test grid's 0.33, which is why its shadows read as mush.
 *
 * Centring on the bounds and sizing to them fixes that. The half-extent is
 * half the bounds *diagonal* rather than half the larger side, because the
 * sun comes in at an angle and the frustum is axis-aligned to the light, not
 * to the map -- anything smaller clips shadows off the corners as the azimuth
 * changes between times of day.
 */
export function shadowFrustum(bounds: Bounds, padding: number): { centerX: number; centerY: number; half: number } {
  const width = Math.max(0, bounds.maxX - bounds.minX);
  const height = Math.max(0, bounds.maxY - bounds.minY);
  return {
    centerX: (bounds.minX + bounds.maxX) / 2,
    centerY: (bounds.minY + bounds.maxY) / 2,
    half: Math.max(1, Math.hypot(width, height) / 2 + Math.max(0, padding)),
  };
}

/** Creates the rig and adds both lights to the scene. Apply a mode afterwards. */
export function createLightingRig(scene: Scene): LightingRig {
  const ambient = new AmbientLight(0xffffff, 1);
  ambient.name = 'ambient';
  const sun = new DirectionalLight(0xffffff, 1);
  sun.name = 'sun';
  // The target has to be in the scene graph: Three reads its `matrixWorld`,
  // which only gets updated for objects the renderer walks. It was previously
  // left out and happened to work because the target never moved off the
  // origin -- it does now.
  scene.add(ambient, sun, sun.target);
  const rig: LightingRig = { sun, ambient, mode: 'morning', headlights: false, shadowCenter: { x: 0, y: 0 } };
  applyLighting(scene, rig, 'morning');
  return rig;
}

/**
 * Sun position from `(elevation, azimuth)` in local meters, where azimuth is
 * degrees clockwise from north (0 = north, 90 = east, 180 = south) and
 * elevation is degrees above the horizon. The light is *directional*, so only
 * the direction from the origin matters; `sunDistance` just parks it far enough
 * out to look like a sky light.
 */
export function sunPosition(mode: LightingModeTheme): { x: number; y: number; z: number } {
  const azimuth = (mode.sunAzimuthDeg * Math.PI) / 180;
  const elevation = (mode.sunElevationDeg * Math.PI) / 180;
  const horizontal = Math.cos(elevation) * mode.sunDistance;
  return {
    x: horizontal * Math.sin(azimuth),
    y: horizontal * Math.cos(azimuth),
    z: Math.sin(elevation) * mode.sunDistance,
  };
}

/**
 * Applies a time of day to the scene and rig. `mode` comes straight from
 * `preset.lighting`; anything unrecognised (an older preset, a typo, a future
 * value) falls back to morning rather than throwing — a wrong-looking scene is
 * always better than a dead one mid-demo.
 */
export function applyLighting(scene: Scene, rig: LightingRig, mode: string | null | undefined): LightingRig {
  const name = resolveLightingName(mode);
  const settings = lightingMode(name);

  rig.sun.color.setHex(settings.sunColor);
  rig.sun.intensity = settings.sunIntensity;
  // Aimed at the scenario's centre, not the origin, so the shadow frustum can
  // be sized to the bounds rather than to their distance from (0, 0).
  const pos = sunPosition(settings);
  const c = rig.shadowCenter;
  rig.sun.position.copy(toThree(c.x + pos.x, c.y + pos.y, pos.z));
  rig.sun.target.position.copy(toThree(c.x, c.y, 0));

  // Shadows: configured here, aimed by `configureShadowCamera` once the
  // scenario's bounds are known. Night casts none -- there is no sun to cast
  // them, and the map would only get muddier.
  rig.sun.castShadow = theme.shadows.enabled && settings.shadows;
  rig.sun.shadow.mapSize.set(theme.shadows.mapSize, theme.shadows.mapSize);
  rig.sun.shadow.bias = theme.shadows.bias;
  rig.sun.shadow.normalBias = theme.shadows.normalBias;
  rig.sun.shadow.needsUpdate = true;

  rig.ambient.color.setHex(settings.ambientColor);
  rig.ambient.intensity = settings.ambientIntensity;

  const background = scene.background;
  if (background instanceof Color) background.setHex(settings.backgroundColor);
  else scene.background = new Color(settings.backgroundColor);

  if (settings.fogEnabled) {
    const fog = scene.fog;
    if (fog instanceof Fog) {
      fog.color.setHex(settings.fogColor);
      fog.near = settings.fogNear;
      fog.far = settings.fogFar;
    } else {
      scene.fog = new Fog(settings.fogColor, settings.fogNear, settings.fogFar);
    }
  } else {
    scene.fog = null;
  }

  rig.mode = name;
  rig.headlights = settings.headlights;
  return rig;
}

/**
 * Turns on shadow mapping. Call once, on the renderer, before the first frame.
 */
export function enableShadows(renderer: WebGLRenderer): void {
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = PCFSoftShadowMap;
}

/**
 * Aims the sun at the scenario's centre and sizes its orthographic shadow
 * camera to the bounds (plus `theme.shadows.padding`, for building shadows
 * falling outside the road network). See `shadowFrustum` for why the centre
 * and the diagonal, and not the origin and the furthest corner.
 */
export function configureShadowCamera(rig: LightingRig, bounds: Bounds): void {
  const { centerX, centerY, half } = shadowFrustum(bounds, theme.shadows.padding);

  // Re-aim the sun at the new centre before sizing the frustum around it.
  rig.shadowCenter = { x: centerX, y: centerY };
  const pos = sunPosition(lightingMode(rig.mode));
  rig.sun.position.copy(toThree(centerX + pos.x, centerY + pos.y, pos.z));
  rig.sun.target.position.copy(toThree(centerX, centerY, 0));
  rig.sun.target.updateMatrixWorld();

  const cam = rig.sun.shadow.camera;
  cam.left = -half;
  cam.right = half;
  cam.top = half;
  cam.bottom = -half;
  cam.near = 1;
  // The light sits `sunDistance` out; it has to see past the scene behind it.
  cam.far = Math.max(1000, half * 2 + lightingMode(rig.mode).sunDistance * 2);
  cam.updateProjectionMatrix();
  rig.sun.shadow.needsUpdate = true;
}

/** Re-applies the rig's current mode. Call after a theme edit so lighting sliders take effect live. */
export function refreshLighting(scene: Scene, rig: LightingRig): LightingRig {
  return applyLighting(scene, rig, rig.mode);
}

/** The lighting block names, in demo order. Handy for the tuning panel. */
export const LIGHTING_MODE_NAMES = Object.keys(theme.lighting) as Array<'morning' | 'afternoon' | 'night'>;
