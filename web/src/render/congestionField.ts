/**
 * Live congestion field (plan step 10, P2 rewrite, then "make it live").
 *
 * The lane-tint heatmap (`heatmap.ts`/`heatmapView.ts`) colours instantaneous
 * `speedRatio` on a 3.5 m ribbon — near-1 most of the time, flickers every
 * second, and is invisible under cars from altitude (`docs/frontend-plan.md`
 * P2). This file replaces that approach: instead of tinting lanes, it
 * deposits a per-point congestion score onto a 2D grid every sim second,
 * folds it into a per-cell exponential moving average, and on demand blurs +
 * normalizes that average into a smooth scalar field a renderer can draw as
 * one weather-map blob.
 *
 * Originally this was a whole-run cumulative mean, read once when the player
 * paused and opened the heatmap. Dev asked for it live instead: the map
 * should visibly shift colour as jams form and clear while the sim runs. A
 * whole-run mean can't do that — after twenty minutes, one more second of
 * data barely moves it — so `build()` now reads a per-cell EWMA instead
 * (see `accumulate()`/`CongestionFieldOptions.halfLifeSec`).
 *
 * No Three.js, no DOM — this runs in Node (tests, and in principle a CLI)
 * exactly like `web/src/geometry/`. The renderer that turns `FieldGrid` into
 * pixels lives elsewhere.
 */

import type { Bounds, Polyline } from '@shared/common.js';
import { readPathStats, STATS_INTERVAL_SEC, type PathStats } from '@shared/messages.js';
import { pathsById, type CompiledNetwork } from '@shared/network.js';

export interface FieldGrid {
  cols: number;
  rows: number;
  /** Cell size in meters (square). */
  cellSize: number;
  /** World x/y of the low corner of cell [0,0]. */
  originX: number;
  originY: number;
  /** cols*rows, row-major, row 0 = lowest y. Normalized congestion, 0..1. */
  heat: Float32Array;
  /** cols*rows, row-major. 0..1 "how much road is near this cell" — the overlay's alpha. */
  coverage: Float32Array;
}

export interface CongestionFieldOptions {
  cellSize?: number;
  sampleSpacing?: number;
  blurRadiusM?: number;
  coverageRadiusM?: number;
  /**
   * Local mean congestion score that maps to full red. Default 0.65.
   *
   * Absolute on purpose (never normalized to the field's own peak), so two
   * runs are comparable -- that A/B comparison is the point of the app.
   *
   * The number is measured, not chosen by taste. Driving the real engine
   * over the test grid for 300 sim seconds and bucketing the covered cells
   * gives, per preset:
   *
   *   morning    80% green (<0.3)  12% mid  8% hot (>=0.6)  p50 0.10  max 0.94
   *   afternoon 100% green           0% mid  0% hot          p50 0.03  max 0.18
   *   night      84% green          14% mid  2% hot          p50 0.06  max 0.68
   *
   * So morning rush reads as a mostly-quiet network with a handful of real
   * hot spots and its worst spot just reaching full red; afternoon, which the
   * engine's own tuning tests describe as light with no backlog, reads
   * honestly all-green; night sits between. That spread is the whole point --
   * the map has to distinguish a quiet night from rush hour.
   *
   * Two earlier calibrations failed in ways only a real run exposed, both
   * worth not repeating:
   *   - `hotAt` of 0.35 clamped morning's *median* cell to full red (64% of
   *     the covered map above 0.5). Everywhere was red, so nowhere stood out.
   *   - Scoring any in-queue point a flat 1.0 made night cover 20% hot area
   *     against morning's 21% -- the map could not tell them apart. See
   *     `pointCongestion`'s `queueFullM`.
   * Unit tests caught neither; both need the engine. Re-measure here if the
   * presets are retuned.
   */
  hotAt?: number;
  /**
   * Queue length, in meters, that counts as a fully backed-up stretch of
   * road (~10 cars). Shorter queues score proportionally, so a couple of
   * cars at a red light is not a jam. Default 60.
   */
  queueFullM?: number;
  /**
   * Half-life, in sim seconds, of the per-cell exponential moving average
   * `accumulate()` folds into. Default 25 -- short enough that a jam a
   * player is watching form actually shows up, long enough that one noisy
   * second doesn't flicker the map.
   */
  halfLifeSec?: number;
}

export interface CongestionField {
  /** Folds one `stats` buffer into the running EWMA. Must be cheap — called every sim second. No blurring here. */
  accumulate(buf: Float32Array): void;
  /** Number of `accumulate` calls folded in so far. */
  sampleCount(): number;
  /** Blurs + normalizes the EWMA into a renderable grid. Cheap enough to call every refresh, not just once. */
  build(): FieldGrid;
  /** Back to zero samples (new run, or Reset). */
  reset(): void;
}

const DEFAULT_CELL_SIZE = 8;
const DEFAULT_SAMPLE_SPACING = 6;
const DEFAULT_BLUR_RADIUS_M = 28;
const DEFAULT_COVERAGE_RADIUS_M = 20;
const DEFAULT_HOT_AT = 0.65;
/**
 * Queue length, in meters, that counts as a fully backed-up stretch of road
 * (~10 cars). Shorter queues score proportionally -- see `pointCongestion`.
 */
const DEFAULT_QUEUE_FULL_M = 60;
const DEFAULT_HALF_LIFE_SEC = 25;
const EPS = 1e-6;

/**
 * 0..1 "how congested is this path right now", averaged over the whole path.
 *
 * An empty path (occupancy ~0) is never congested, and the engine reports
 * `speedRatio = 1` for an empty path — so speed must never be trusted without
 * this gate, or an empty lane would silently read as "fully free" congestion
 * (fine) but a near-empty lane with one slow car would read as congested
 * (wrong). Otherwise the score is the larger of two signals:
 *   - `occupancy * (1 - speedRatio)`: full of cars AND moving slowly. A busy
 *     but free-flowing lane (high occupancy, speedRatio ~1) scores low, and a
 *     single car stopped at a red on an otherwise empty lane (low occupancy)
 *     also scores low — neither is congestion.
 *   - `queueLengthM / pathLengthM`: a standing queue at an approach is
 *     congestion even when the rest of the lane reads clear, which the product
 *     above would understate.
 *
 * This is still the right "one number for this path" summary (used by the
 * stats HUD), but `createCongestionField` deposits per-*point* values instead
 * -- see `pointCongestion` -- because a queue sits at the end of a lane, not
 * spread evenly along it.
 */
export function congestionScore(stats: PathStats, pathLengthM: number): number {
  const occupancy = Number.isFinite(stats.occupancy) ? stats.occupancy : 0;
  const speedRatio = Number.isFinite(stats.speedRatio) ? stats.speedRatio : 1;
  const queueLengthM = Number.isFinite(stats.queueLengthM) ? stats.queueLengthM : 0;

  if (occupancy <= 1e-4) return 0;

  const product = occupancy * (1 - speedRatio);
  const queueTerm = pathLengthM > 0 ? queueLengthM / pathLengthM : 0;

  const score = Math.max(product, queueTerm);
  if (!Number.isFinite(score)) return 0;
  return Math.min(1, Math.max(0, score));
}

/**
 * 0..1 congestion at one *point* on a path, `distFromEndM` meters back from
 * where the path ends.
 *
 * `queueLengthM` is the standing queue at the *end* of the path (PRD/
 * `shared/messages.ts`): it occupies the last `queueLengthM` meters, not the
 * whole lane. A point inside that stretch reads as stopped traffic, scaled by
 * how *long* the queue is (`queueLengthM / queueFullM`, capped at 1) rather
 * than a flat 1.0 -- two cars waiting at a red light is a signal working
 * normally, not a jam, and scoring that as full congestion made the night
 * preset cover almost as much hot area as morning rush (20% vs 21% on the
 * test grid), which would have made the map useless for its actual job.
 * `queueFullM` defaults to 60 m, roughly ten queued cars. A point ahead
 * of the queue is scored by the whole-path product term, same as
 * `congestionScore`. This is what lets the map paint the backed-up *end* of
 * a lane red -- the end touching the intersection it feeds -- instead of
 * smearing a mild average over the whole approach.
 */
export function pointCongestion(
  stats: PathStats,
  pathLengthM: number,
  distFromEndM: number,
  queueFullM = DEFAULT_QUEUE_FULL_M,
): number {
  const occupancy = Number.isFinite(stats.occupancy) ? stats.occupancy : 0;
  const speedRatio = Number.isFinite(stats.speedRatio) ? stats.speedRatio : 1;
  const queueLengthM = Number.isFinite(stats.queueLengthM) ? stats.queueLengthM : 0;

  if (occupancy <= 1e-4) return 0;

  const product = occupancy * (1 - speedRatio);
  const dist = Number.isFinite(distFromEndM) ? distFromEndM : Infinity;
  const inQueue = pathLengthM > 0 && dist <= queueLengthM;
  const full = Number.isFinite(queueFullM) && queueFullM > 0 ? queueFullM : DEFAULT_QUEUE_FULL_M;
  const queueIntensity = inQueue ? Math.min(1, queueLengthM / full) : 0;

  const score = Math.max(product, queueIntensity);
  if (!Number.isFinite(score)) return 0;
  return Math.min(1, Math.max(0, score));
}

interface DepositPoint {
  pathIndex: number;
  cell: number;
  /** Meters from this point back to the end of its path. */
  distFromEndM: number;
}

interface WalkedPoint {
  x: number;
  y: number;
  /** Arc-length distance from the start of the polyline. */
  dist: number;
}

/** Per-path deposit points plus scratch buffers reused every `accumulate()` call. */
interface PathEntry {
  pathIndex: number;
  length: number;
  cells: Int32Array;
  distFromEnd: Float32Array;
  /** Scratch: this path's per-point congestion this tick. Reused, not reallocated. */
  pointValues: Float32Array;
  /** Index into `cells`/`distFromEnd`/`pointValues` of the point closest to the path's end. */
  endPointIdx: number;
  /** Index into `nodeEntries`, or -1 if this path is not a connector feeding a node. */
  nodeIndex: number;
}

/** Precomputed node -> (its connector entries, its approach lanes' entries) mapping. */
interface NodeEntry {
  connectorEntryIndices: number[];
  inPathEntryIndices: number[];
}

function walkPolyline(poly: Polyline, spacing: number): { points: WalkedPoint[]; total: number } {
  const out: WalkedPoint[] = [];
  if (poly.length === 0) return { points: out, total: 0 };
  if (poly.length === 1) {
    const only = poly[0]!;
    out.push({ x: only[0], y: only[1], dist: 0 });
    return { points: out, total: 0 };
  }

  // Total length and per-segment lengths.
  let total = 0;
  const segLens: number[] = [];
  for (let i = 0; i < poly.length - 1; i++) {
    const a = poly[i]!;
    const b = poly[i + 1]!;
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const segLen = Math.sqrt(dx * dx + dy * dy);
    segLens.push(segLen);
    total += segLen;
  }

  if (total <= 0) {
    const only = poly[0]!;
    out.push({ x: only[0], y: only[1], dist: 0 });
    return { points: out, total: 0 };
  }

  const step = spacing > 0 ? spacing : total;
  let dist = 0;
  // Walk including the endpoint.
  while (dist <= total + EPS) {
    // Find the point at arc length `dist`.
    let acc = 0;
    let placed = false;
    for (let i = 0; i < segLens.length; i++) {
      const segLen = segLens[i]!;
      if (acc + segLen >= dist - EPS || i === segLens.length - 1) {
        const a = poly[i]!;
        const b = poly[i + 1]!;
        const t = segLen > 0 ? Math.min(1, Math.max(0, (dist - acc) / segLen)) : 0;
        out.push({ x: a[0] + (b[0] - a[0]) * t, y: a[1] + (b[1] - a[1]) * t, dist });
        placed = true;
        break;
      }
      acc += segLen;
    }
    if (!placed) {
      const last = poly[poly.length - 1]!;
      out.push({ x: last[0], y: last[1], dist: total });
    }
    if (dist >= total) break;
    dist += step;
  }
  return { points: out, total };
}

/** Separable Gaussian blur over a row-major `cols x rows` grid. Normalized, truncated at 3 sigma. */
function gaussianBlur(src: Float32Array, cols: number, rows: number, sigma: number): Float32Array {
  if (sigma <= 0 || cols <= 0 || rows <= 0) return src.slice();

  const radius = Math.max(1, Math.ceil(3 * sigma));
  const kernel: number[] = [];
  let sum = 0;
  for (let i = -radius; i <= radius; i++) {
    const v = Math.exp(-(i * i) / (2 * sigma * sigma));
    kernel.push(v);
    sum += v;
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] = kernel[i]! / sum;

  // Horizontal pass.
  const horiz = new Float32Array(cols * rows);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      let acc = 0;
      for (let k = -radius; k <= radius; k++) {
        const sx = x + k;
        if (sx < 0 || sx >= cols) continue;
        const w = kernel[k + radius]!;
        acc += (src[y * cols + sx] ?? 0) * w;
      }
      horiz[y * cols + x] = acc;
    }
  }

  // Vertical pass.
  const out = new Float32Array(cols * rows);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      let acc = 0;
      for (let k = -radius; k <= radius; k++) {
        const sy = y + k;
        if (sy < 0 || sy >= rows) continue;
        const w = kernel[k + radius]!;
        acc += (horiz[sy * cols + x] ?? 0) * w;
      }
      out[y * cols + x] = acc;
    }
  }

  return out;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) {
    return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
  }
  return sorted[mid] ?? 0;
}

export function createCongestionField(
  network: CompiledNetwork,
  bounds: Bounds,
  options?: CongestionFieldOptions,
): CongestionField {
  const cellSize = options?.cellSize ?? DEFAULT_CELL_SIZE;
  const sampleSpacing = options?.sampleSpacing ?? DEFAULT_SAMPLE_SPACING;
  const blurRadiusM = options?.blurRadiusM ?? DEFAULT_BLUR_RADIUS_M;
  const coverageRadiusM = options?.coverageRadiusM ?? DEFAULT_COVERAGE_RADIUS_M;
  const hotAt = options?.hotAt ?? DEFAULT_HOT_AT;
  const queueFullM = options?.queueFullM ?? DEFAULT_QUEUE_FULL_M;
  const halfLifeSec = options?.halfLifeSec ?? DEFAULT_HALF_LIFE_SEC;

  // Per-call EWMA blend factor, derived from the stats cadence so changing
  // `STATS_INTERVAL_SEC` doesn't silently change the effective half-life.
  const ewmaAlpha = 1 - Math.pow(0.5, STATS_INTERVAL_SEC / halfLifeSec);

  const pad = blurRadiusM;
  const originX = bounds.minX - pad;
  const originY = bounds.minY - pad;
  const spanX = bounds.maxX - bounds.minX + 2 * pad;
  const spanY = bounds.maxY - bounds.minY + 2 * pad;
  const cols = Math.max(1, Math.ceil(spanX / cellSize));
  const rows = Math.max(1, Math.ceil(spanY / cellSize));
  const cellCount = cols * rows;

  function cellIndexFor(x: number, y: number): number | null {
    const cx = Math.floor((x - originX) / cellSize);
    const cy = Math.floor((y - originY) / cellSize);
    if (cx < 0 || cx >= cols || cy < 0 || cy >= rows) return null;
    return cy * cols + cx;
  }

  const deposits: DepositPoint[] = [];
  for (const path of network.paths) {
    const poly = path.debugPolyline;
    if (!poly || poly.length === 0) continue;
    const { points, total } = walkPolyline(poly, sampleSpacing);
    for (const p of points) {
      const cell = cellIndexFor(p.x, p.y);
      if (cell === null) continue;
      deposits.push({ pathIndex: path.index, cell, distFromEndM: total - p.dist });
    }
  }

  const weightGrid = new Float32Array(cellCount);
  for (const d of deposits) {
    weightGrid[d.cell] = (weightGrid[d.cell] ?? 0) + 1;
  }

  // Group deposits by path once, so `accumulate` walks each path's points
  // exactly once per tick without allocating per call.
  const cellsByPath = new Map<number, DepositPoint[]>();
  for (const d of deposits) {
    let pts = cellsByPath.get(d.pathIndex);
    if (!pts) {
      pts = [];
      cellsByPath.set(d.pathIndex, pts);
    }
    pts.push(d);
  }

  const pathEntries: PathEntry[] = [];
  const entryIndexByPathIndex = new Map<number, number>();
  for (const [pathIndex, pts] of cellsByPath) {
    const cells = new Int32Array(pts.length);
    const distFromEnd = new Float32Array(pts.length);
    let endPointIdx = 0;
    let minDist = Infinity;
    for (let i = 0; i < pts.length; i++) {
      cells[i] = pts[i]!.cell;
      distFromEnd[i] = pts[i]!.distFromEndM;
      if (pts[i]!.distFromEndM < minDist) {
        minDist = pts[i]!.distFromEndM;
        endPointIdx = i;
      }
    }
    const entryIndex = pathEntries.length;
    pathEntries.push({
      pathIndex,
      length: network.paths[pathIndex]?.length ?? 0,
      cells,
      distFromEnd,
      pointValues: new Float32Array(pts.length),
      endPointIdx,
      nodeIndex: -1,
    });
    entryIndexByPathIndex.set(pathIndex, entryIndex);
  }

  // Node propagation setup (Change 3b): a node has no position of its own,
  // so its connectors' deposit points stand in for "the node's cells". An
  // intersection whose approaches are jammed behind the stop line is
  // congested even though nothing is moving inside it -- the cars are all
  // on the lane, not yet on a connector -- so without this, a backed-up
  // approach renders red right up to a green junction. Precomputed once
  // here; `accumulate()` only does the cheap per-tick max.
  const byId = pathsById(network);
  const nodeEntries: NodeEntry[] = [];
  for (const node of network.nodes) {
    const connectorEntryIndices: number[] = [];
    for (const connectorId of node.connectors) {
      const path = byId.get(connectorId);
      if (!path) continue;
      const entryIdx = entryIndexByPathIndex.get(path.index);
      if (entryIdx === undefined) continue;
      connectorEntryIndices.push(entryIdx);
    }
    const inPathEntryIndices: number[] = [];
    for (const inPathId of node.inPaths) {
      const path = byId.get(inPathId);
      if (!path) continue;
      const entryIdx = entryIndexByPathIndex.get(path.index);
      if (entryIdx === undefined) continue;
      inPathEntryIndices.push(entryIdx);
    }
    if (connectorEntryIndices.length === 0 && inPathEntryIndices.length === 0) continue;

    const nodeIdx = nodeEntries.length;
    nodeEntries.push({ connectorEntryIndices, inPathEntryIndices });
    for (const entryIdx of connectorEntryIndices) {
      pathEntries[entryIdx]!.nodeIndex = nodeIdx;
    }
  }

  // Static: `weightGrid` never changes after construction, so both blurs of
  // it (and the coverage grid they feed, which also only depends on
  // `weightGrid`) are hoisted out of `build()` and computed once here. This
  // is ~2/3 of `build()`'s old per-call cost -- see
  // `docs/frontend-plan.md` P2 / the benchmark in the PR for before/after.
  const sigmaHeat = blurRadiusM / cellSize;
  const sigmaCoverage = coverageRadiusM / cellSize;
  const blurredWeightForHeat = gaussianBlur(weightGrid, cols, rows, sigmaHeat);
  const cachedCoverage = new Float32Array(cellCount);
  {
    const blurredWeightForCoverage = gaussianBlur(weightGrid, cols, rows, sigmaCoverage);
    const nonZero: number[] = [];
    for (let i = 0; i < blurredWeightForCoverage.length; i++) {
      const v = blurredWeightForCoverage[i] ?? 0;
      if (v > EPS) nonZero.push(v);
    }
    const med = median(nonZero);
    if (med > EPS) {
      for (let i = 0; i < cachedCoverage.length; i++) {
        const v = (blurredWeightForCoverage[i] ?? 0) / med;
        cachedCoverage[i] = Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
      }
    }
  }

  // Scratch buffers reused across every `accumulate()` call -- this runs
  // every sim second, so it must not allocate.
  const depositScratch = new Float32Array(cellCount);
  const nodeScoreScratch = new Float32Array(nodeEntries.length);

  let heatEwma = new Float32Array(cellCount);
  let samples = 0;

  function accumulate(buf: Float32Array): void {
    // Pass 1: this tick's per-point congestion for every path that has
    // deposit points. Delegates to `pointCongestion` (rather than
    // reimplementing its logic here) so there is exactly one place that
    // decides what "in the queue" means -- that function is also what the
    // unit tests exercise directly.
    for (const entry of pathEntries) {
      const stats = readPathStats(buf, entry.pathIndex);
      // Cheap short-circuit for the common empty-path case; pointCongestion
      // would compute the same zero per point, just less directly.
      if (Number.isFinite(stats.occupancy) && stats.occupancy <= 1e-4) {
        entry.pointValues.fill(0);
        continue;
      }
      for (let i = 0; i < entry.cells.length; i++) {
        entry.pointValues[i] = pointCongestion(stats, entry.length, entry.distFromEnd[i] ?? Infinity, queueFullM);
      }
    }

    // Pass 2: propagate each node's worst approach onto its connectors.
    for (let n = 0; n < nodeEntries.length; n++) {
      const node = nodeEntries[n]!;
      let worst = 0;
      for (const idx of node.connectorEntryIndices) {
        const entry = pathEntries[idx]!;
        for (const v of entry.pointValues) if (v > worst) worst = v;
      }
      for (const idx of node.inPathEntryIndices) {
        const entry = pathEntries[idx]!;
        const v = entry.pointValues[entry.endPointIdx] ?? 0;
        if (v > worst) worst = v;
      }
      nodeScoreScratch[n] = worst;
    }

    // Pass 3: deposit, overriding a connector's own points with its node's
    // score so the junction reads as hot as its worst approach.
    depositScratch.fill(0);
    for (const entry of pathEntries) {
      const override = entry.nodeIndex >= 0 ? nodeScoreScratch[entry.nodeIndex] : undefined;
      for (let i = 0; i < entry.cells.length; i++) {
        const v = override ?? entry.pointValues[i] ?? 0;
        const cell = entry.cells[i]!;
        depositScratch[cell] = (depositScratch[cell] ?? 0) + v;
      }
    }

    // EWMA blend. Seed directly on the first tick -- an EWMA that starts at
    // 0 would dilute the very first jammed reading toward zero and leave the
    // map dark for the first half-minute of every run.
    if (samples === 0) {
      heatEwma.set(depositScratch);
    } else {
      for (let i = 0; i < heatEwma.length; i++) {
        heatEwma[i] = (heatEwma[i] ?? 0) * (1 - ewmaAlpha) + (depositScratch[i] ?? 0) * ewmaAlpha;
      }
    }
    samples += 1;
  }

  function sampleCount(): number {
    return samples;
  }

  function reset(): void {
    heatEwma = new Float32Array(cellCount);
    samples = 0;
  }

  function build(): FieldGrid {
    const heat = new Float32Array(cellCount);
    const coverage = new Float32Array(cellCount);

    if (samples === 0) {
      return { cols, rows, cellSize, originX, originY, heat, coverage };
    }

    // `heatEwma` is already a per-cell time average (that's what the EWMA
    // is), so -- unlike the old whole-run-sum version -- there is no
    // `/ samples` here: dividing an already-averaged value by the sample
    // count would just shrink it toward zero the longer the run goes, which
    // is exactly the staleness this rewrite was meant to fix. The remaining
    // normalization is purely spatial: dividing by the (cached, static)
    // blurred road density cancels out "this cell has more road near it"
    // so a four-lane road and a one-lane road at the same per-lane
    // congestion read the same heat.
    const blurredHeat = gaussianBlur(heatEwma, cols, rows, sigmaHeat);
    for (let i = 0; i < heat.length; i++) {
      const denom = Math.max(blurredWeightForHeat[i] ?? 0, EPS);
      const localMean = (blurredHeat[i] ?? 0) / denom;
      const v = localMean / hotAt;
      heat[i] = Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
    }

    // Coverage depends only on `weightGrid`, which never changes -- reuse
    // the value computed once at construction instead of reblurring.
    coverage.set(cachedCoverage);

    return { cols, rows, cellSize, originX, originY, heat, coverage };
  }

  return { accumulate, sampleCount, build, reset };
}
