/**
 * The congestion heatmap (`congestionField.ts`) is live: it keeps refreshing
 * while the sim runs, not just a paused snapshot. But it still needs a short
 * warm-up before it means anything -- the field's exponential moving average
 * needs a few half-lives of data before its "hot" cells reflect anything
 * real, rather than whatever the first couple of ticks happened to look
 * like. This file is the pure gating policy for when the heatmap can be
 * opened, isolated from the UI so it can be tested without a DOM.
 */

import { formatSimClock } from './clock.js';

/**
 * Minimum sim seconds a run must cover before the heatmap can be opened.
 * Roughly `congestionField.ts`'s default EWMA half-life, so by the time this
 * elapses the average actually means something.
 */
export const HEATMAP_WARMUP_SEC = 20;

export type HeatmapGate = { ready: true } | { ready: false; reason: string };

export function heatmapGate(input: {
  simTime: number;
  /** `CongestionField.sampleCount()`. */
  samples: number;
}): HeatmapGate {
  const { simTime, samples } = input;

  if (samples === 0) {
    return { ready: false, reason: 'Run the sim to collect data' };
  }

  if (simTime < HEATMAP_WARMUP_SEC) {
    return { ready: false, reason: `Needs ${formatSimClock(HEATMAP_WARMUP_SEC - simTime)} more` };
  }

  return { ready: true };
}

/** `toggleHeatmap`'s decision, as a pure function of gate state -- see `main.ts`. */
export type HeatmapToggle = { kind: 'hide' } | { kind: 'show' } | { kind: 'reject'; reason: string };

/**
 * Decides what toggling the heatmap button should do, without touching the
 * DOM or the overlay/field objects themselves -- so `main.ts`'s
 * `toggleHeatmap` can be a thin switch over this, and the decision itself
 * can be unit-tested (`main.ts` has top-level side effects -- a
 * `WebGLRenderer`, DOM, fetches -- and can't be imported in a test).
 */
export function heatmapToggle(input: { visible: boolean; simTime: number; samples: number }): HeatmapToggle {
  if (input.visible) {
    return { kind: 'hide' };
  }
  const gate = heatmapGate({ simTime: input.simTime, samples: input.samples });
  if (!gate.ready) {
    return { kind: 'reject', reason: gate.reason };
  }
  return { kind: 'show' };
}

/**
 * Whether `main.ts`'s live `onStats` handler should rebuild + re-upload the
 * overlay this tick. Pulled out as a pure function (rather than an inline
 * `if` in `main.ts`) purely so the throttle direction itself is
 * unit-testable -- `main.ts` can't be imported in a test (top-level
 * `WebGLRenderer`/DOM/fetch side effects), so without this the throttle's
 * sense (refresh when *enough* time has passed, not when *too little* has)
 * had no automated coverage at all.
 */
export function shouldRefreshHeatmap(input: { nowMs: number; lastRefreshAtMs: number; intervalMs: number }): boolean {
  return input.nowMs - input.lastRefreshAtMs >= input.intervalMs;
}
