/**
 * The DOM overlay: current selection, its options, Run/Pause, Revert all,
 * the preset picker, speed/skip/reset, the sim clock, the heatmap toggle,
 * metrics, and the OSM attribution (plan step 10). Plain DOM, no framework —
 * `lil-gui` is a dependency but a hand-rolled list gives better control over
 * per-option disabled/available/reason states than it does.
 *
 * This module only renders what it's told via `render(state)`; all the
 * decisions (what's available, what Run should do) live in the pure
 * `layoutState.ts` / `options.ts` / `runController.ts` modules. `main.ts`
 * wires DOM events to callbacks and calls `render` again after each change.
 */

import type { NodeScore, PlaybackSpeed, Scores } from '@shared/messages.js';

import { formatSimClock } from './clock.js';

export interface PanelOption {
  id: string;
  label: string;
  available: boolean;
  reason?: string;
  selected: boolean;
}

export interface PanelSelectionInfo {
  kind: 'edge' | 'node';
  id: string;
  name: string;
}

export interface PanelPreset {
  id: string;
  label: string;
}

/** Rolled-up view of `shared/messages.ts`'s `Metrics`, enough for a HUD readout. */
export interface PanelMetrics {
  carsActive: number;
  carsWaitingToEnter: number;
  parkingFailed: number;
  gridlockRemovals: number;
  completedTrips: number;
  /** Mean trip time over every completed trip seen so far, or null before any has finished. */
  meanTripTimeSec: number | null;
  /**
   * How the player's layout compares with the real one (PRD §9.2), or null
   * when the engine isn't scoring — an unedited layout, or the stub engine.
   */
  scores: Scores | null;
}

/** One intersection's score, with the name to show it under. */
export interface PanelNodeScore {
  id: string;
  name: string;
  score: NodeScore;
}

export interface PanelState {
  selection: PanelSelectionInfo | null;
  /** The selected intersection's own score, or null (nothing selected, a road section, or no baseline). */
  selectedNodeScore: PanelNodeScore | null;
  /** Every intersection the edits touch (`LayoutState.changedJunctions`), with a score. */
  changedNodeScores: PanelNodeScore[];
  options: PanelOption[];
  running: boolean;
  dirty: boolean;
  simTime: number;
  carCount: number;
  /** An error (from a failed edit/compile) or informational note to show, or null for none. */
  message: string | null;
  /** The engine is still fast-forwarding to the demand peak (load's warm-up skip). */
  warmingUp?: boolean;
  /** Any skip in flight, warm-up or the player's own. */
  skipping?: boolean;

  presets: PanelPreset[];
  /** The preset the next Run will use, or null before any preset has loaded. */
  presetId: string | null;
  speed: PlaybackSpeed;
  heatmapOn: boolean;
  /** Whether `heatmapGate` currently allows opening the heatmap. */
  heatmapReady: boolean;
  /** The gate's reason when not ready, so the button teaches the rule instead of silently doing nothing. */
  heatmapHint: string | null;
  /** `scenario.meta.attribution`, or null if the scenario doesn't carry one. */
  attribution: string | null;
  metrics: PanelMetrics | null;
}

export interface PanelCallbacks {
  onSelectOption(optionId: string): void;
  onRunPause(): void;
  onRevertAll(): void;
  onSelectPreset(presetId: string): void;
  onSetSpeed(speed: PlaybackSpeed): void;
  onSkip(): void;
  onReset(): void;
  onToggleHeatmap(): void;
}

const SPEEDS: readonly PlaybackSpeed[] = [1, 2, 4];

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  return node;
}

export class Panel {
  readonly root: HTMLElement;

  private readonly callbacks: PanelCallbacks;
  private readonly titleEl: HTMLElement;
  private readonly hintEl: HTMLElement;
  private readonly optionsEl: HTMLElement;
  private readonly messageEl: HTMLElement;
  private readonly runButton: HTMLButtonElement;
  private readonly revertButton: HTMLButtonElement;
  private readonly clockEl: HTMLElement;
  private readonly lockNoticeEl: HTMLElement;

  private readonly presetEl: HTMLElement;
  private readonly speedEl: HTMLElement;
  private readonly skipButton: HTMLButtonElement;
  private readonly warmupEl: HTMLElement;
  private readonly resetButton: HTMLButtonElement;
  private readonly heatmapButton: HTMLButtonElement;
  private readonly scoreEl: HTMLElement;
  private readonly metricsEl: HTMLElement;
  private readonly attributionEl: HTMLElement;

  constructor(container: HTMLElement, callbacks: PanelCallbacks) {
    this.callbacks = callbacks;

    this.root = el('div', 'panel');

    const header = el('div', 'panel-header');
    this.titleEl = el('div', 'panel-title');
    this.hintEl = el('div', 'panel-hint');
    header.append(this.titleEl, this.hintEl);

    this.lockNoticeEl = el('div', 'panel-lock-notice');
    this.lockNoticeEl.textContent = 'Editing is disabled while the simulation is running. Pause to make changes.';

    this.presetEl = el('div', 'panel-presets');
    this.speedEl = el('div', 'panel-speeds');

    this.optionsEl = el('div', 'panel-options');
    this.messageEl = el('div', 'panel-message');
    this.warmupEl = el('div', 'panel-warmup');

    const controls = el('div', 'panel-controls');
    this.runButton = el('button', 'panel-button panel-run');
    this.runButton.type = 'button';
    this.runButton.addEventListener('click', () => this.callbacks.onRunPause());

    this.revertButton = el('button', 'panel-button panel-revert');
    this.revertButton.type = 'button';
    this.revertButton.textContent = 'Revert all';
    this.revertButton.addEventListener('click', () => this.callbacks.onRevertAll());

    this.skipButton = el('button', 'panel-button');
    this.skipButton.type = 'button';
    this.skipButton.textContent = 'Skip 5 min';
    this.skipButton.addEventListener('click', () => this.callbacks.onSkip());

    this.resetButton = el('button', 'panel-button');
    this.resetButton.type = 'button';
    this.resetButton.textContent = 'Reset';
    this.resetButton.addEventListener('click', () => this.callbacks.onReset());

    controls.append(this.runButton, this.revertButton, this.skipButton, this.resetButton);

    const secondRow = el('div', 'panel-controls');
    this.heatmapButton = el('button', 'panel-button panel-heatmap');
    this.heatmapButton.type = 'button';
    this.heatmapButton.addEventListener('click', () => this.callbacks.onToggleHeatmap());

    this.clockEl = el('div', 'panel-clock');
    secondRow.append(this.heatmapButton, this.clockEl);

    this.scoreEl = el('div', 'panel-score');
    this.metricsEl = el('div', 'panel-metrics');
    this.attributionEl = el('div', 'panel-attribution');

    this.root.append(
      header,
      this.lockNoticeEl,
      this.presetEl,
      this.optionsEl,
      this.messageEl,
      this.warmupEl,
      controls,
      this.speedEl,
      secondRow,
      this.scoreEl,
      this.metricsEl,
      this.attributionEl,
    );
    container.appendChild(this.root);
  }

  render(state: PanelState): void {
    if (state.selection) {
      this.titleEl.textContent = `${state.selection.name} (${state.selection.kind})`;
      this.hintEl.textContent = '';
    } else {
      this.titleEl.textContent = 'Nothing selected';
      this.hintEl.textContent = 'Click a road or intersection to edit it.';
    }

    this.lockNoticeEl.style.display = state.running ? 'block' : 'none';

    // --- Preset picker ----------------------------------------------------
    this.presetEl.replaceChildren();
    if (state.presets.length > 0) {
      const label = el('div', 'panel-section-label');
      label.textContent = 'Time of day';
      this.presetEl.appendChild(label);
      const row = el('div', 'panel-preset-row');
      for (const preset of state.presets) {
        const button = el('button', 'panel-option panel-preset-option');
        button.type = 'button';
        button.textContent = preset.label;
        if (preset.id === state.presetId) button.classList.add('panel-option-selected');
        button.disabled = state.running;
        if (state.running) button.title = 'Pause to change the time of day';
        button.addEventListener('click', () => this.callbacks.onSelectPreset(preset.id));
        row.appendChild(button);
      }
      this.presetEl.appendChild(row);
    }

    // --- Edit options ------------------------------------------------------
    this.optionsEl.replaceChildren();
    if (state.selection) {
      for (const option of state.options) {
        const button = el('button', 'panel-option');
        button.type = 'button';
        button.textContent = option.label;
        if (option.selected) button.classList.add('panel-option-selected');
        const disabled = !option.available || state.running;
        button.disabled = disabled;
        if (!option.available && option.reason) {
          button.title = option.reason;
          button.classList.add('panel-option-unavailable');
          const reasonEl = el('span', 'panel-option-reason');
          reasonEl.textContent = option.reason;
          button.append(reasonEl);
        } else if (state.running) {
          button.title = 'Pause to edit';
        }
        button.addEventListener('click', () => this.callbacks.onSelectOption(option.id));
        this.optionsEl.appendChild(button);
      }
    }

    this.messageEl.textContent = state.message ?? '';
    this.messageEl.style.display = state.message ? 'block' : 'none';

    this.warmupEl.textContent = state.warmingUp
      ? 'Warming up\u2026 skipping ahead to peak demand'
      : state.skipping
        ? 'Skipping ahead\u2026'
        : '';
    this.warmupEl.style.display = state.warmingUp || state.skipping ? 'block' : 'none';

    this.runButton.textContent = state.running ? 'Pause' : state.dirty ? 'Run (restart)' : 'Run';
    this.revertButton.disabled = state.running;
    this.skipButton.disabled = false;
    this.resetButton.disabled = false;

    // --- Speed ---------------------------------------------------------
    this.speedEl.replaceChildren();
    const speedLabel = el('div', 'panel-section-label');
    speedLabel.textContent = 'Speed';
    this.speedEl.appendChild(speedLabel);
    const speedRow = el('div', 'panel-speed-row');
    for (const speed of SPEEDS) {
      const button = el('button', 'panel-option panel-speed-option');
      button.type = 'button';
      button.textContent = `${speed}x`;
      if (speed === state.speed) button.classList.add('panel-option-selected');
      button.addEventListener('click', () => this.callbacks.onSetSpeed(speed));
      speedRow.appendChild(button);
    }
    this.speedEl.appendChild(speedRow);

    // --- Heatmap toggle + clock -----------------------------------------
    // Turning it off is always allowed (it's already open); opening it is
    // gated by `heatmapGate` (CLAUDE.md / congestionField.ts: it's a paused
    // accumulated snapshot, not a live view). When not ready, the button's
    // own label carries the reason, so a click that would do nothing never
    // happens in the first place -- the player learns the rule from the
    // button, not from an unresponsive click.
    this.heatmapButton.disabled = !state.heatmapOn && !state.heatmapReady;
    const lowerFirst = (s: string): string => (s.length > 0 ? s[0]!.toLowerCase() + s.slice(1) : s);
    this.heatmapButton.textContent = state.heatmapOn
      ? 'Heatmap: on'
      : state.heatmapReady
        ? 'Heatmap: off'
        : `Heatmap: ${lowerFirst(state.heatmapHint ?? 'not ready')}`;
    this.heatmapButton.title = !state.heatmapOn && state.heatmapHint ? state.heatmapHint : '';
    this.heatmapButton.classList.toggle('panel-option-selected', state.heatmapOn);
    this.clockEl.textContent = `t = ${formatSimClock(state.simTime)}  cars = ${state.carCount}`;

    // --- Score (PRD §9.2) -------------------------------------------------
    // Only with a baseline to compare against. An unedited layout still gets a
    // `scores` object, but every part in it is exactly 50 by construction --
    // showing that would claim a comparison the engine never ran.
    this.scoreEl.replaceChildren();
    const scores = state.metrics?.scores ?? null;
    const comparable = scores && scores.baseline !== null ? scores : null;
    this.scoreEl.style.display = comparable ? 'flex' : 'none';
    if (comparable) {
      this.renderScores(comparable);
      this.renderNodeScores(state.selectedNodeScore, state.changedNodeScores);
    }

    // --- Metrics ----------------------------------------------------------
    this.metricsEl.replaceChildren();
    if (state.metrics) {
      const m = state.metrics;
      const lines = [
        `active ${m.carsActive}  waiting ${m.carsWaitingToEnter}`,
        `parking failed ${m.parkingFailed}  gridlock removed ${m.gridlockRemovals}`,
        `trips done ${m.completedTrips}  mean time ${m.meanTripTimeSec !== null ? `${m.meanTripTimeSec.toFixed(0)}s` : '-'}`,
      ];
      for (const line of lines) {
        const row = el('div', 'panel-metrics-row');
        row.textContent = line;
        this.metricsEl.appendChild(row);
      }
    }

    // --- Attribution --------------------------------------------------
    this.attributionEl.textContent = state.attribution ?? '';
    this.attributionEl.style.display = state.attribution ? 'block' : 'none';
  }

  /**
   * The score block: overall, the two headline scores with bars, and the six
   * parts behind them. 50 is "no different from the real layout", so the bars
   * are drawn from the middle outwards — a change that made things *worse*
   * should read as worse at a glance, not as a short green bar.
   */
  private renderScores(scores: Scores): void {
    const head = el('div', 'panel-score-head');
    const label = el('span', 'panel-score-label');
    label.textContent = 'vs. the real layout';
    const overall = el('span', 'panel-score-overall');
    overall.textContent = scores.ready ? String(Math.round(scores.overall)) : '--';
    overall.style.color = scoreColor(scores.ready ? scores.overall : 50);
    head.append(label, overall);
    this.scoreEl.appendChild(head);

    if (!scores.ready) {
      const note = el('div', 'panel-score-note');
      note.textContent = `scoring once ${READY_TRIPS} trips finish in both runs`;
      this.scoreEl.appendChild(note);
      return;
    }

    for (const [name, value] of [
      ['Efficiency', scores.efficiency],
      ['Happiness', scores.happiness],
    ] as const) {
      this.scoreEl.appendChild(scoreBar(name, value));
    }

    const p = scores.parts;
    for (const line of [
      `delay ${r(p.delay)}  throughput ${r(p.throughput)}  LOS ${r(p.los)}`,
      `travel ${r(p.travelTime)}  stopped ${r(p.stopped)}  penalties ${r(p.penalties)}`,
    ]) {
      const row = el('div', 'panel-score-parts');
      row.textContent = line;
      this.scoreEl.appendChild(row);
    }
  }

  /**
   * Per-intersection scores under the overall one: the selected junction in
   * full, then a compact row per junction the edits touched. Downtown has ~250
   * junctions, so this is where a handful of edits actually shows up.
   */
  private renderNodeScores(selected: PanelNodeScore | null, changed: PanelNodeScore[]): void {
    if (selected) {
      const head = el('div', 'panel-score-subhead');
      head.textContent = 'This intersection';
      const name = el('div', 'panel-score-junction');
      name.textContent = selected.name;
      name.title = selected.name;
      this.scoreEl.append(head, name);
      if (selected.score.ready) {
        this.scoreEl.appendChild(scoreBar('Score', selected.score.score));
      } else {
        const note = el('div', 'panel-score-note');
        note.textContent = `scoring once ${BUSY_NODE_SERVED} cars get through in both runs`;
        this.scoreEl.appendChild(note);
      }
      const line = el('div', 'panel-score-parts');
      line.textContent = formatNodeScoreLine(selected.score);
      this.scoreEl.appendChild(line);
    }

    const rows = changed.filter((c) => c.id !== selected?.id).slice(0, MAX_CHANGED_ROWS);
    if (rows.length === 0) return;
    const head = el('div', 'panel-score-subhead');
    head.textContent = 'Your changes';
    this.scoreEl.appendChild(head);
    for (const c of rows) {
      const row = el('div', 'panel-score-change');
      const name = el('span', 'panel-score-change-name');
      name.textContent = c.name;
      name.title = c.name;
      const los = el('span', 'panel-score-change-los');
      los.textContent = `${c.score.baseline.los}\u2192${c.score.edited.los}`;
      const num = el('span', 'panel-score-value');
      num.textContent = c.score.ready ? r(c.score.score) : '--';
      num.style.color = scoreColor(c.score.ready ? c.score.score : 50);
      row.append(name, los, num);
      this.scoreEl.appendChild(row);
    }
    const more = changed.filter((c) => c.id !== selected?.id).length - rows.length;
    if (more > 0) {
      const note = el('div', 'panel-score-note');
      note.textContent = `+${more} more`;
      this.scoreEl.appendChild(note);
    }
  }
}

/** A junction needs this many vehicles through it in both runs before its score counts (`BUSY_NODE_SERVED`, `engine/src/score.ts`). */
const BUSY_NODE_SERVED = 20;
/** How many changed junctions the panel lists before "+N more". */
const MAX_CHANGED_ROWS = 6;

/** `LOS C → B · 31s → 14s · 412 → 455 cars`: real layout first, the player's second. */
export function formatNodeScoreLine(s: NodeScore): string {
  const b = s.baseline;
  const e = s.edited;
  return `LOS ${b.los} \u2192 ${e.los} \u00b7 ${Math.round(b.avgControlDelaySec)}s \u2192 ${Math.round(e.avgControlDelaySec)}s delay \u00b7 ` +
    `${b.carsServed} \u2192 ${e.carsServed} cars`;
}

/** Both runs need this many finished trips before the engine calls the scores meaningful (`engine/src/score.ts`). */
const READY_TRIPS = 20;

function r(value: number): string {
  return String(Math.round(value));
}

/** Red below 50, green above, neutral either side of it — 50 means "no change". */
export function scoreColor(value: number): string {
  if (value >= 55) return '#6fbf73';
  if (value <= 45) return '#d1685f';
  return '#9aa4ad';
}

/**
 * One labelled bar, filled from the 50 mark outwards: right for an
 * improvement, left for a regression. Returns the offset and width as
 * percentages of the full track.
 */
export function barGeometry(value: number): { leftPct: number; widthPct: number } {
  const clamped = Math.max(0, Math.min(100, value));
  return { leftPct: Math.min(clamped, 50), widthPct: Math.abs(clamped - 50) };
}

function scoreBar(name: string, value: number): HTMLElement {
  const row = el('div', 'panel-score-row');
  const label = el('span', 'panel-score-name');
  label.textContent = name;
  const track = el('span', 'panel-score-track');
  const fill = el('span', 'panel-score-fill');
  const { leftPct, widthPct } = barGeometry(value);
  fill.style.left = `${leftPct}%`;
  fill.style.width = `${widthPct}%`;
  fill.style.background = scoreColor(value);
  track.appendChild(fill);
  const num = el('span', 'panel-score-value');
  num.textContent = r(value);
  num.style.color = scoreColor(value);
  row.append(label, track, num);
  return row;
}
