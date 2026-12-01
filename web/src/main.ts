import { Color, Group, Mesh, PerspectiveCamera, Scene, WebGLRenderer } from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

import type { Metrics, PlaybackSpeed } from '@shared/messages.js';
import { isConnectorPath, isLanePath, type CompiledNetwork } from '@shared/network.js';
import { PRESET_IDS, type Preset } from '@shared/preset.js';
import type { Edge, Node, Scenario } from '@shared/scenario.js';
import { compileScenario } from '@web/compile/index.js';
import {
  applyLighting,
  buildGround,
  buildNetworkView,
  buildPathLookup,
  buildScenery,
  configureShadowCamera,
  createCarsView,
  createCongestionField,
  createCongestionOverlay,
  createLightingRig,
  enableShadows,
  frameBounds,
  refreshLighting,
  SCENE_BACKGROUND,
  subscribeTheme,
  theme,
  type CarsView,
  type CongestionField,
  type CongestionOverlay,
  type GroundView,
  type LightingRig,
  type NetworkView,
  type SceneryView,
} from '@web/render/index.js';
import { createTransport, EngineClient, type TickFrame } from '@web/sim/index.js';

import { LayoutState } from './ui/layoutState.js';
import { edgeOptionsFor, nodeOptionsFor } from './ui/options.js';
import { heatmapGate, heatmapToggle, shouldRefreshHeatmap } from './ui/heatmapGate.js';
import { nodesWithLeftTurns } from './ui/leftTurns.js';
import { decideRunAction } from './ui/runController.js';
import { isClick, pick, toNdc, type PointerPos } from './ui/picking.js';
import { Panel, type PanelMetrics, type PanelNodeScore, type PanelPreset, type PanelSelectionInfo, type PanelState } from './ui/panel.js';
import { createTuningPanel } from './ui/tuningPanel.js';

const query = new URLSearchParams(window.location.search);
// Downtown Dallas is the map we demo on (`docs/demo-script.md`), so it is the
// default: opening the app without a query string has to be the thing we show.
// `?scenario=test-grid` still loads the small hand-built grid, which is what
// the engine tuning and the golden compile are measured against.
const scenarioId = query.get('scenario') ?? 'downtown-dallas';
const SCENARIO_URL = `/data/scenarios/${scenarioId}.scenario.json`;
const presetUrl = (id: string): string => `/data/presets/${id}.json`;

// Swap point for step 6: ?engine=stub forces the fallback stub engine; the
// real engine (finished and the primary target, see docs/frontend-plan.md
// step 6) is the default otherwise.
const engineKind = query.get('engine') === 'stub' ? 'stub' : 'worker';

const app = document.getElementById('app');
if (!app) throw new Error('#app container is missing from index.html');

const renderer = new WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
enableShadows(renderer); // all three times of day cast (see render/lighting.ts)
app.appendChild(renderer.domElement);

const scene = new Scene();
scene.background = new Color(SCENE_BACKGROUND);

const camera = new PerspectiveCamera(55, 1, 0.5, 8000);
// Local meters are x = east, y = north, z = up; Three.js gets (x, y, z) -> (x, z, -y).
camera.position.set(0, 320, 420);

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.maxPolarAngle = Math.PI * 0.49;
controls.target.set(0, 0, 0);

// Lighting (step 11): one reused ambient + directional pair, driven by
// `preset.lighting` through `render/lighting.ts`. Starts on morning.
const lightingRig: LightingRig = createLightingRig(scene);

// The ground (with the freeway trench cut into it) and the static scenery are
// both derived from the scenario, so they are built in `rebuildStaticScene`
// once it has loaded.
let groundView: GroundView | null = null;
let sceneryView: SceneryView | null = null;
let loadedScenario: Scenario | null = null;

let networkGroup: Group | null = null;
let networkView: NetworkView | null = null;

// --- Sim + editing state (step 7) ---------------------------------------
let client: EngineClient | null = null;
let carsView: CarsView | null = null;
let layoutState: LayoutState | null = null;
/**
 * Nodes with a left-turn movement, so the panel can grey out
 * `signalProtectedLeft` where there is no left to protect. Depends only on the
 * road geometry, not on the selected control, so it is computed once per
 * scenario rather than on every panel render.
 */
let leftTurnNodeIds: ReadonlySet<string> = new Set();
let currentPreset: Preset | null = null;
let lastRunHash: string | null = null;
let lastRunPresetId: string | null = null;
let runInFlight = false;

// --- HUD state (step 10) -------------------------------------------------
const presetsById = new Map<string, Preset>();
let attribution: string | null = null;
let speed: PlaybackSpeed = 1;
// Congestion heatmap (P2 rewrite, then made live): `field` accumulates
// every sim second the sim is running, folding each tick into a per-cell
// EWMA (congestionField.ts). While the overlay is visible, `onStats` also
// rebuilds and re-uploads the grid -- throttled to ~6 Hz wall-clock so it
// doesn't re-blur faster than the eye can read, independent of playback
// speed. Opening the heatmap no longer requires pausing (heatmapGate.ts).
let congestionField: CongestionField | null = null;
const congestionOverlay: CongestionOverlay = createCongestionOverlay();
scene.add(congestionOverlay.object);
let heatmapOn = false;
/** `performance.now()` of the last overlay refresh, for the 6 Hz throttle. */
let lastHeatmapRefreshAt = 0;
const HEATMAP_REFRESH_INTERVAL_MS = 1000 / 6;
let latestMetrics: Metrics | null = null;
let completedTripCount = 0;
let completedTripTimeSum = 0;

// Current selection, or null for "nothing picked".
let selection: { kind: 'edge' | 'node'; id: string } | null = null;
let panelMessage: string | null = null;

// Real wall-clock timestamps (performance.now(), ms) of the two most recent
// ticks, so the render loop can compute how far between them "now" sits,
// independent of playback speed or frame rate.
let latestTickAt = 0;
let previousTickAt = 0;

function resize(): void {
  const width = window.innerWidth;
  const height = window.innerHeight;
  renderer.setSize(width, height, false);
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
}
resize();
window.addEventListener('resize', resize);

renderer.setAnimationLoop(() => {
  controls.update();
  if (client && carsView) {
    const latest = client.latestTick();
    const previous = client.previousTick();
    if (latest) {
      const span = latestTickAt - previousTickAt;
      const alpha = span > 0 ? Math.min(Math.max((performance.now() - latestTickAt) / span, 0), 1) : 1;
      carsView.update(latest, previous, alpha);
    }
  }
  renderer.render(scene, camera);
});

// --- Panel ----------------------------------------------------------------

const panel = new Panel(document.body, {
  onSelectOption: (optionId) => applySelection(optionId),
  onRunPause: () => {
    void runOrPause();
  },
  onRevertAll: () => revertAll(),
  onSelectPreset: (presetId) => selectPreset(presetId),
  onSetSpeed: (next) => setSpeed(next),
  onSkip: () => {
    client?.skip(300);
    renderPanel();
  },
  onReset: () => {
    completedTripCount = 0;
    completedTripTimeSum = 0;
    latestMetrics = null;
    client?.reset();
    // Reset throws the sim back to empty, so anything accumulated over the
    // old run no longer means anything -- hide the overlay and start the
    // field over.
    heatmapOn = false;
    congestionOverlay.hide();
    congestionField?.reset();
  },
  onToggleHeatmap: () => toggleHeatmap(),
});

function selectPreset(presetId: string): void {
  if (client?.running) return; // editing/preset changes only allowed while paused
  const preset = presetsById.get(presetId);
  if (!preset) return;
  currentPreset = preset;
  // Lighting is a look change, not a sim change: switch it immediately rather
  // than waiting for the next Run (plan step 11).
  applyLighting(scene, lightingRig, preset.lighting);
  carsView?.setHeadlights(lightingRig.headlights);
  renderPanel();
}

function setSpeed(next: PlaybackSpeed): void {
  speed = next;
  client?.setSpeed(next);
  renderPanel();
}

/** Current `heatmapGate` verdict, from live sim/field state. */
function currentHeatmapGate() {
  return heatmapGate({
    simTime: client?.simTime ?? 0,
    samples: congestionField?.sampleCount() ?? 0,
  });
}

function toggleHeatmap(): void {
  const decision = heatmapToggle({
    visible: heatmapOn,
    simTime: client?.simTime ?? 0,
    samples: congestionField?.sampleCount() ?? 0,
  });

  switch (decision.kind) {
    case 'hide':
      heatmapOn = false;
      congestionOverlay.hide();
      renderPanel();
      return;
    case 'reject':
      panelMessage = decision.reason;
      renderPanel();
      return;
    case 'show':
      if (!congestionField) return; // nothing accumulated yet (shouldn't happen if the gate said ready)
      // Show immediately from the current field rather than waiting for the
      // next stats message -- the warm-up already happened while it was off.
      congestionOverlay.show(congestionField.build());
      lastHeatmapRefreshAt = performance.now();
      heatmapOn = true;
      renderPanel();
      return;
  }
}

/** Builds the HUD's rolled-up metrics view from the latest `Metrics` message, if any. */
function metricsSummary(): PanelMetrics | null {
  if (!latestMetrics) return null;
  const { counts } = latestMetrics;
  return {
    carsActive: counts.carsActive,
    carsWaitingToEnter: counts.carsWaitingToEnter,
    parkingFailed: counts.parkingFailed,
    gridlockRemovals: counts.gridlockRemovals,
    completedTrips: completedTripCount,
    meanTripTimeSec: completedTripCount > 0 ? completedTripTimeSum / completedTripCount : null,
    scores: latestMetrics.scores ?? null,
  };
}

function findEdge(id: string): Edge | undefined {
  return layoutState?.scenario.edges.find((e) => e.id === id);
}

function findNode(id: string): Node | undefined {
  return layoutState?.scenario.nodes.find((n) => n.id === id);
}

function renderPanel(): void {
  let selectionInfo: PanelSelectionInfo | null = null;
  let options: PanelState['options'] = [];

  if (selection && layoutState) {
    if (selection.kind === 'edge') {
      const edge = findEdge(selection.id);
      if (edge) {
        selectionInfo = { kind: 'edge', id: edge.id, name: edge.name };
        options = edgeOptionsFor(edge).map((o) => ({ ...o, selected: o.id === edge.selected }));
      }
    } else {
      const node = findNode(selection.id);
      if (node) {
        selectionInfo = { kind: 'node', id: node.id, name: node.name };
        options = nodeOptionsFor(node, leftTurnNodeIds).map((o) => ({ ...o, selected: o.id === node.selected }));
      }
    }
  }

  const presets: PanelPreset[] = PRESET_IDS.map((id) => {
    const preset = presetsById.get(id);
    return { id, label: preset?.label ?? id };
  }).filter((p) => presetsById.has(p.id));

  const heatmapGateResult = currentHeatmapGate();

  // Per-intersection scores (only when the engine is scoring against a baseline).
  const nodeScores = latestMetrics?.scores?.baseline ? latestMetrics.scores.nodes : undefined;
  const nodeRow = (id: string): PanelNodeScore | null => {
    const score = nodeScores?.[id];
    return score ? { id, name: findNode(id)?.name ?? id, score } : null;
  };
  const selectedNodeScore = selection?.kind === 'node' ? nodeRow(selection.id) : null;
  const changedNodeScores = (layoutState?.changedJunctions() ?? [])
    .map(nodeRow)
    .filter((row): row is PanelNodeScore => row !== null);

  const state: PanelState = {
    selection: selectionInfo,
    selectedNodeScore,
    changedNodeScores,
    options,
    running: client?.running ?? false,
    dirty: layoutState?.isDirty() ?? false,
    simTime: client?.simTime ?? 0,
    carCount: client?.carCount ?? 0,
    message: panelMessage,
    warmingUp: client?.warmingUp ?? false,
    skipping: client?.skipping ?? false,
    presets,
    presetId: currentPreset?.id ?? null,
    speed,
    heatmapOn,
    heatmapReady: heatmapGateResult.ready,
    heatmapHint: heatmapGateResult.ready ? null : heatmapGateResult.reason,
    attribution,
    metrics: metricsSummary(),
  };
  panel.render(state);
}

/** Applies the picked option to the current selection, recompiles, rebuilds just the touched geometry, and re-renders the panel. Reverts and reports on a compile failure instead of leaving the app broken. */
function applySelection(optionId: string): void {
  if (!layoutState || !networkView || !selection) return;
  if (client?.running) return; // editing is only allowed while paused

  panelMessage = null;

  if (selection.kind === 'edge') {
    const edge = findEdge(selection.id);
    if (!edge) return;
    const previous = edge.selected;
    if (previous === optionId) return;
    try {
      layoutState.selectEdgeOption(edge.id, optionId);
      const network = compileScenario(layoutState.scenario);
      networkView.rebuild(layoutState.scenario, network, { edges: [edge.id], nodes: [edge.from, edge.to] });
    } catch (err: unknown) {
      layoutState.selectEdgeOption(edge.id, previous);
      panelMessage = err instanceof Error ? err.message : String(err);
    }
  } else {
    const node = findNode(selection.id);
    if (!node) return;
    const previous = node.selected;
    if (previous === optionId) return;
    try {
      layoutState.selectNodeOption(node.id, optionId);
      const network = compileScenario(layoutState.scenario);
      networkView.rebuild(layoutState.scenario, network, { edges: [], nodes: [node.id] });
    } catch (err: unknown) {
      layoutState.selectNodeOption(node.id, previous);
      panelMessage = err instanceof Error ? err.message : String(err);
    }
  }

  renderPanel();
}

function revertAll(): void {
  if (!layoutState || !networkView) return;
  if (client?.running) return;
  panelMessage = null;
  layoutState.revertAll();
  const network = compileScenario(layoutState.scenario);
  networkView.rebuild(layoutState.scenario, network, {
    edges: layoutState.scenario.edges.map((e) => e.id),
    nodes: layoutState.scenario.nodes.map((n) => n.id),
  });
  renderPanel();
}

/** Rebuilds the car renderer + arc-length lookup to match a freshly-loaded network's path indices. */
function swapSimNetwork(network: CompiledNetwork): void {
  const lookup = buildPathLookup(network);
  if (carsView) {
    scene.remove(carsView.object);
    carsView.dispose();
  }
  carsView = createCarsView(lookup);
  carsView.setHeadlights(lightingRig.headlights);
  scene.add(carsView.object);
}

/**
 * (Re)builds the congestion field for a freshly-loaded network, and hides
 * the overlay if it's on screen -- a layout/preset change means the sim is
 * about to restart from empty, and the new compile reassigns every path's
 * `index`, so neither the old field's accumulated EWMA (keyed by the
 * previous compile's indices) nor anything drawn from it is valid for what's
 * about to run. Needs `loadedScenario` for `meta.bounds`; a no-op before a
 * scenario has loaded.
 */
function recreateCongestionField(network: CompiledNetwork): void {
  if (!loadedScenario) return;
  congestionField = createCongestionField(network, loadedScenario.meta.bounds, { hotAt: theme.heatmap.hotAt });
  heatmapOn = false;
  congestionOverlay.hide();
}

async function runOrPause(): Promise<void> {
  if (runInFlight) return;
  if (!client || !layoutState) {
    // Startup failed (see `loadScenario`'s catch). Say so rather than
    // swallowing the click.
    panelMessage ??= 'The simulation failed to start -- see the browser console.';
    renderPanel();
    return;
  }

  if (client.running) {
    client.pause();
    renderPanel();
    return;
  }

  const action = decideRunAction(layoutState.hash(), lastRunHash, currentPreset?.id ?? null, lastRunPresetId);
  if (action === 'resume') {
    // The heatmap is live now, so resuming doesn't invalidate it the way a
    // paused snapshot used to be invalidated by new sim state moving
    // underneath it -- leave it exactly as it was (on or off) and let
    // `onStats` keep refreshing it.
    client.run();
    renderPanel();
    return;
  }

  // 'compile-load-run': the layout or the preset changed since the last run
  // (or there was no last run) -> compile, load, run, restart from empty on
  // the same seed. See CLAUDE.md's "Run semantics" paragraph. This is also
  // the one place a *new* compiled network gets loaded into the engine after
  // startup, so it is where `congestionField` has to be rebuilt too: path
  // indices are reassigned on every compile, and an old `heatSum` keyed by
  // the previous network's indices would silently misattribute heat to the
  // wrong roads once the new network is running.
  if (!currentPreset) return;
  runInFlight = true;
  try {
    // Re-running after an *edit* should pick the day back up where it was, not
    // throw the player back to the preset's warm-up target: the whole point is
    // comparing the new layout against the old one at the same moment of the
    // day. A *preset* change is different -- the new time of day has its own
    // demand curve, so it warms up to its own peak (null = preset default).
    const samePreset = lastRunPresetId !== null && lastRunPresetId === currentPreset.id;
    client.setWarmupTarget(samePreset && client.simTime > 0 ? client.simTime : null);

    const network = compileScenario(layoutState.scenario);
    // Scoring (PRD §9.2) needs the real layout to compare against, so an
    // edited scenario is compiled twice and the engine runs both in lockstep.
    // Only when it *is* edited: an untouched layout would score exactly 50 on
    // every part, and the second sim would be pure cost for no information.
    const baseline = layoutState.isEdited() ? compileScenario(layoutState.baselineScenario()) : undefined;
    swapSimNetwork(network);
    recreateCongestionField(network);
    completedTripCount = 0;
    completedTripTimeSum = 0;
    latestMetrics = null;
    client.setSpeed(speed);
    await client.load(network, currentPreset, currentPreset.seed, baseline);
    client.run();
    layoutState.markRunBaseline();
    lastRunHash = layoutState.hash();
    lastRunPresetId = currentPreset.id;
  } catch (err: unknown) {
    panelMessage = err instanceof Error ? err.message : String(err);
  } finally {
    runInFlight = false;
    renderPanel();
  }
}

// --- Picking ----------------------------------------------------------------

let pointerDownPos: PointerPos | null = null;

renderer.domElement.addEventListener('pointerdown', (e) => {
  pointerDownPos = { x: e.clientX, y: e.clientY };
});

renderer.domElement.addEventListener('pointerup', (e) => {
  const down = pointerDownPos;
  pointerDownPos = null;
  if (!down || !networkGroup) return;
  const up = { x: e.clientX, y: e.clientY };
  if (!isClick(down, up)) return; // was a camera drag, not a click

  const rect = renderer.domElement.getBoundingClientRect();
  const ndc = toNdc(e.clientX, e.clientY, rect);
  const result = pick(ndc, camera, networkGroup);

  selection = result ? { kind: result.kind, id: result.id } : null;
  panelMessage = null;
  // One call does both halves: the view drops the old highlight mesh and
  // builds a new one. Nothing is re-tinted, because a merged tile cannot be
  // tinted per element (see `networkView.ts`).
  networkView?.setSelection(selection);

  renderPanel();
});

// --- Keyboard shortcuts (kept from step 6) ---------------------------------

window.addEventListener('keydown', (e) => {
  if (!client) return;
  switch (e.key) {
    case ' ':
      e.preventDefault();
      void runOrPause();
      break;
    case '1':
      setSpeed(1);
      break;
    case '2':
      setSpeed(2 as PlaybackSpeed);
      break;
    case '4':
      setSpeed(4 as PlaybackSpeed);
      break;
    case 's':
      client.skip(300);
      break;
    case 'r':
      completedTripCount = 0;
      completedTripTimeSum = 0;
      latestMetrics = null;
      client.reset();
      break;
    case 'h':
      toggleHeatmap();
      break;
    default:
      break;
  }
});
// The look-tuning panel (step 11). Hidden until `g`; top-left so it never
// overlaps the HUD. Development tool only -- nothing in the demo needs it.
const tuningPanel = createTuningPanel();
console.log(
  'keyboard: space = run/pause, 1/2/4 = speed, s = skip 300s, r = reset, h = heatmap toggle, g = look tuning panel',
);
void tuningPanel;

let lastLogAt = 0;
function maybeLogSimStatus(): void {
  if (!client) return;
  const now = performance.now();
  if (now - lastLogAt < 1000) return;
  lastLogAt = now;
  console.log(`sim: t=${client.simTime.toFixed(1)}s cars=${client.carCount} running=${client.running}`);
  renderPanel();
}
setInterval(maybeLogSimStatus, 1000);

/**
 * (Re)builds everything static about the scene that is derived from the
 * scenario: the ground with the freeway trench cut into it, and the scenery
 * (buildings, parks, freeway surfaces). Called once on load, and again whenever
 * the tuning panel moves a number that is baked into that geometry.
 */
function rebuildStaticScene(scenario: Scenario): void {
  if (groundView) {
    scene.remove(groundView.group);
    groundView.dispose();
  }
  groundView = buildGround(scenario);
  scene.add(groundView.group);

  if (sceneryView) {
    scene.remove(sceneryView.group);
    sceneryView.dispose();
  }
  sceneryView = buildScenery(scenario);
  scene.add(sceneryView.group);
}

// Theme edits from the tuning panel: colours and intensities re-tint themselves
// (every view subscribes to the theme), but the lighting rig has to be
// re-applied by hand, and structural numbers need their geometry rebuilt.
subscribeTheme((change) => {
  refreshLighting(scene, lightingRig);
  if (loadedScenario) configureShadowCamera(lightingRig, loadedScenario.meta.bounds);
  carsView?.setHeadlights(lightingRig.headlights);
  if (change.structural && loadedScenario) {
    rebuildStaticScene(loadedScenario);
    // The network view bakes `theme.roads.connectorWidth` into its connector
    // ribbons, so a structural change has to rebuild it too.
    if (networkView && layoutState) {
      try {
        const network = compileScenario(layoutState.scenario);
        networkView.rebuild(layoutState.scenario, network, {
          edges: layoutState.scenario.edges.map((e) => e.id),
          nodes: layoutState.scenario.nodes.map((n) => n.id),
        });
      } catch (err: unknown) {
        console.error('theme rebuild failed:', err);
      }
    }
  }
});

/**
 * Points the camera at the middle of the map, far enough back to see it.
 *
 * The test grid is ~700 m across and the hard-coded start sat right for it;
 * downtown Dallas is 1.8 km by 1.4 km and nowhere near the origin, which put
 * the opening view off the edge of the map entirely.
 */
function frameCamera(bounds: Scenario['meta']['bounds']): void {
  const cx = (bounds.minX + bounds.maxX) / 2;
  const cy = (bounds.minY + bounds.maxY) / 2;
  const span = Math.max(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY);
  controls.target.set(cx, 0, -cy);
  camera.position.set(cx, span * 0.45, -cy + span * 0.6);
  controls.update();
}

async function loadScenario(): Promise<void> {
  const res = await fetch(SCENARIO_URL);
  if (!res.ok) throw new Error(`${SCENARIO_URL} -> HTTP ${res.status}`);
  const scenario = (await res.json()) as Scenario;

  console.log(
    `${scenario.meta.name} (${scenario.format} v${scenario.version}): ${scenario.nodes.length} nodes, ${scenario.edges.length} edges`,
  );

  loadedScenario = scenario;
  frameCamera(scenario.meta.bounds);
  configureShadowCamera(lightingRig, scenario.meta.bounds);
  rebuildStaticScene(scenario);
  layoutState = new LayoutState(scenario);
  leftTurnNodeIds = nodesWithLeftTurns(scenario);
  attribution = scenario.meta.attribution;

  try {
    const network = compileScenario(layoutState.scenario);
    const lanePaths = network.paths.filter(isLanePath).length;
    const connectorPaths = network.paths.filter(isConnectorPath).length;

    if (networkGroup) {
      scene.remove(networkGroup);
      networkView?.dispose();
    }
    const view = buildNetworkView(layoutState.scenario, network);
    networkView = view;
    networkGroup = view.group;
    scene.add(networkGroup);

    let meshCount = 0;
    let lineCount = 0;
    networkGroup.traverse((obj) => {
      if ((obj as Mesh).isMesh) meshCount++;
      if ((obj as { isLineSegments?: boolean }).isLineSegments) lineCount++;
    });

    console.log(
      `compiled: ${lanePaths} lanes, ${connectorPaths} connectors, ${network.nodes.length} nodes` +
        ` -> drawn: ${meshCount} meshes, ${lineCount} line sets`,
    );

    frameBounds(camera, controls, scenario.meta.bounds);

    await startSim(network);
    renderPanel();
  } catch (err: unknown) {
    // Make the failure *visible*. A throw in here (the headlights TDZ bug,
    // 2026-11-28) leaves `client` null, which silently turns every button in
    // the HUD into a no-op -- the UI looks intact and simply ignores clicks,
    // which is the worst possible way for this to fail. Surfacing it in the
    // panel, and still rendering the panel at all, turns that into something
    // diagnosable from the screen instead of only from the console.
    console.error('Failed to compile/render the network:', err);
    panelMessage = `Startup failed: ${err instanceof Error ? err.message : String(err)}`;
    renderPanel();
  }
}

/**
 * Sets up the engine transport + client and loads the compiled network, but
 * does not auto-run: the player presses Run (step 7). Isolated from
 * `loadScenario`'s render setup so a sim failure (e.g. the real engine
 * worker failing to start) doesn't also take down the static network view.
 */
async function startSim(network: CompiledNetwork): Promise<void> {
  presetsById.clear();
  for (const id of PRESET_IDS) {
    const res = await fetch(presetUrl(id));
    if (!res.ok) throw new Error(`${presetUrl(id)} -> HTTP ${res.status}`);
    presetsById.set(id, (await res.json()) as Preset);
  }
  // Morning is the default time of day; fall back to whatever loaded first
  // if a future scenario ever omits it.
  currentPreset = presetsById.get('morning') ?? presetsById.values().next().value ?? null;
  if (!currentPreset) throw new Error('no presets loaded');
  applyLighting(scene, lightingRig, currentPreset.lighting);

  const transport = createTransport(engineKind);
  swapSimNetwork(network);
  recreateCongestionField(network);

  if (client) client.dispose();
  client = new EngineClient({
    transport,
    onTick: (_frame: TickFrame) => {
      previousTickAt = latestTickAt;
      latestTickAt = performance.now();
    },
    onStats: (_simTime, buf) => {
      // Accumulation is cheap (congestionField.ts) and runs every tick,
      // unthrottled, regardless of whether the overlay is on screen -- the
      // EWMA must see every sample or it isn't tracking the live sim.
      congestionField?.accumulate(buf);

      // Rebuilding + re-uploading the grid is more work, and the player
      // can't read faster than ~6 Hz anyway, so throttle *that* by
      // wall-clock time -- independent of playback speed, so 4x doesn't
      // quadruple the refresh rate for no visible benefit.
      if (!heatmapOn || !congestionField) return;
      const now = performance.now();
      if (!shouldRefreshHeatmap({ nowMs: now, lastRefreshAtMs: lastHeatmapRefreshAt, intervalMs: HEATMAP_REFRESH_INTERVAL_MS })) return;
      lastHeatmapRefreshAt = now;
      congestionOverlay.show(congestionField.build());
    },
    onMetrics: (_simTime, metrics) => {
      latestMetrics = metrics;
      for (const trip of metrics.completedTrips) {
        completedTripCount++;
        completedTripTimeSum += trip.tripTimeSec;
      }
      renderPanel();
    },
    onError: (message) => {
      console.error(`engine (${engineKind}) error:`, message);
      panelMessage = message;
      renderPanel();
    },
  });

  console.log(`sim: starting ${engineKind} engine, loading network (${network.paths.length} paths)`);
  await client.load(network, currentPreset, currentPreset.seed);
  layoutState?.markRunBaseline();
  lastRunHash = layoutState?.hash() ?? null;
  lastRunPresetId = currentPreset.id;
  console.log(`sim: ready, ${client.carCount} cars after warm-up`);
}

loadScenario().catch((err: unknown) => {
  console.error('Failed to load scenario:', err);
});
