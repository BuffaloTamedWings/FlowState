/**
 * Scoring (PRD §9.2): how much the player's layout improves on the real one.
 *
 * The host runs two sims in lockstep with the same preset and seed: the edited
 * layout and a **baseline** (every element on "Current"). Every part compares
 * running totals since load, at the same sim time:
 *
 *     part = 50 + 50 · clamp(log2(baseline / edited), −1, 1)     (lower is better)
 *
 * so 50 = no change, half as bad = 100, twice as bad = 0. Higher-is-better
 * measures flip the ratio. A small additive floor on each measure keeps
 * near-zero values (no gridlock in either run, say) from swinging the score.
 *
 * Efficiency = delay 50% + throughput 25% + intersection LOS 25%.
 * Happiness  = travel time (TTI) 40% + stopped time 40% + penalties 20%.
 * Overall    = the mean of the two.
 *
 * **Per intersection** (`scoreNodes`): the same scale on each junction's average
 * control delay per vehicle, so the player can see what one edit did locally
 * even when ~250 junctions keep the overall near 50. Per vehicle, not total, so
 * an edit that just sends cars down another street isn't counted as a win.
 */
import type { NodeRunSummary, NodeScore, RunSummary, ScoreParts, Scores } from '@shared/messages.js';
import { levelOfService, type Los } from './metrics.js';
import type { Sim } from './sim.js';

/** Intersections must serve this many vehicles before their LOS counts. */
export const BUSY_NODE_SERVED = 20;
/** Both runs must finish this many trips before scores are `ready`. */
export const READY_TRIPS = 20;

/** Additive floor on per-junction delay (s/veh): a few seconds either way at a quiet junction is noise. */
export const NODE_DELAY_FLOOR_SEC = 2;

/** Additive floors per measure (same units as the measure). */
const FLOOR = {
  delayVehHours: 0.05,
  trips: 5,
  losShare: 0.05,
  tti: 0,
  stoppedSec: 1,
  penalty: 20,
};

/** Penalty points: a gridlock removal is far worse than one failed parking attempt or one vehicle stuck at the edge. */
const PENALTY_WEIGHTS = { gridlockRemovals: 5, parkingFailed: 1, carsWaitingToEnter: 1 };

const LOS_ORDER: Los[] = ['A', 'B', 'C', 'D', 'E', 'F'];

/** Current totals of one run. */
export function summarize(sim: Sim): RunSummary {
  const nodes = sim.metrics.nodes();
  let busy = 0;
  let good = 0;
  let worst: Los | null = null;
  for (const n of sim.net.nodes.values()) {
    if (n.control === 'none') continue;
    const m = nodes[n.id];
    if (!m || m.carsServed < BUSY_NODE_SERVED) continue;
    busy++;
    const los = levelOfService(m.avgControlDelaySec, n.control);
    if (LOS_ORDER.indexOf(los) <= LOS_ORDER.indexOf('D')) good++;
    if (worst === null || LOS_ORDER.indexOf(los) > LOS_ORDER.indexOf(worst)) worst = los;
  }
  const t = sim.tripTotals;
  const c = sim.counts();
  return {
    totalDelayVehHours: sim.totalDelaySec() / 3600,
    tripsFinished: c.finished,
    meanTti: t.count > 0 ? t.tti / t.count : 1,
    meanStoppedSecPerTrip: t.count > 0 ? t.stoppedSec / t.count : 0,
    losShareDOrBetter: busy > 0 ? good / busy : 1,
    worstLos: worst,
    gridlockRemovals: c.gridlockRemovals,
    parkingFailed: c.parkingFailed,
    carsWaitingToEnter: c.carsWaitingToEnter,
  };
}

/** 50 + 50·clamp(log2(better / worse ratio)), with `floor` added to both sides. */
export function compare(edited: number, baseline: number, floor: number, lowerIsBetter: boolean): number {
  const e = Math.max(0, edited) + floor;
  const b = Math.max(0, baseline) + floor;
  if (e <= 0 || b <= 0) return 50;
  const r = Math.log2(lowerIsBetter ? b / e : e / b);
  return 50 + 50 * Math.max(-1, Math.min(1, r));
}

export function penaltyPoints(s: RunSummary): number {
  return s.gridlockRemovals * PENALTY_WEIGHTS.gridlockRemovals + s.parkingFailed * PENALTY_WEIGHTS.parkingFailed +
    s.carsWaitingToEnter * PENALTY_WEIGHTS.carsWaitingToEnter;
}

/** Score `edited` against `baseline` (or all 50s with no baseline). */
export function scoreRuns(edited: RunSummary, baseline: RunSummary | null): Scores {
  const b = baseline ?? edited;
  const parts: ScoreParts = {
    delay: compare(edited.totalDelayVehHours, b.totalDelayVehHours, FLOOR.delayVehHours, true),
    throughput: compare(edited.tripsFinished, b.tripsFinished, FLOOR.trips, false),
    los: compare(edited.losShareDOrBetter, b.losShareDOrBetter, FLOOR.losShare, false),
    travelTime: compare(edited.meanTti, b.meanTti, FLOOR.tti, true),
    stopped: compare(edited.meanStoppedSecPerTrip, b.meanStoppedSecPerTrip, FLOOR.stoppedSec, true),
    penalties: compare(penaltyPoints(edited), penaltyPoints(b), FLOOR.penalty, true),
  };
  const efficiency = 0.5 * parts.delay + 0.25 * parts.throughput + 0.25 * parts.los;
  const happiness = 0.4 * parts.travelTime + 0.4 * parts.stopped + 0.2 * parts.penalties;
  const ready = edited.tripsFinished >= READY_TRIPS && (baseline === null || baseline.tripsFinished >= READY_TRIPS);
  return { efficiency, happiness, overall: (efficiency + happiness) / 2, parts, edited, baseline, ready };
}

/**
 * Every intersection, edited run vs baseline, keyed by node ID. Nodes with no
 * control in either layout are left out (nothing to grade), as are nodes
 * missing from one of the layouts.
 */
export function scoreNodes(edited: Sim, baseline: Sim): Record<string, NodeScore> {
  const em = edited.metrics.nodes();
  const bm = baseline.metrics.nodes();
  const out: Record<string, NodeScore> = {};
  for (const n of edited.net.nodes.values()) {
    const bn = baseline.net.nodes.get(n.id);
    const e = em[n.id];
    const b = bm[n.id];
    if (!bn || !e || !b || (n.control === 'none' && bn.control === 'none')) continue;
    const side = (m: typeof e, control: string): NodeRunSummary =>
      ({ avgControlDelaySec: m.avgControlDelaySec, carsServed: m.carsServed, los: levelOfService(m.avgControlDelaySec, control) });
    out[n.id] = {
      score: compare(e.avgControlDelaySec, b.avgControlDelaySec, NODE_DELAY_FLOOR_SEC, true),
      edited: side(e, n.control),
      baseline: side(b, bn.control),
      ready: e.carsServed >= BUSY_NODE_SERVED && b.carsServed >= BUSY_NODE_SERVED,
    };
  }
  return out;
}
