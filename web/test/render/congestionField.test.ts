import { describe, expect, it } from 'vitest';

import type { Bounds } from '@shared/common.js';
import { STATS_STRIDE } from '@shared/messages.js';
import type { CompiledNetwork, LanePath } from '@shared/network.js';

import { congestionScore, createCongestionField, pointCongestion } from '@web/render/congestionField.js';
import { STATS_INTERVAL_SEC } from '@shared/messages.js';
import type { CompiledNode, ConnectorPath } from '@shared/network.js';

function makeLane(overrides: Partial<LanePath> & { index: number }): LanePath {
  return {
    id: `L/e${overrides.index}/f/0`,
    kind: 'lane',
    edge: `e${overrides.index}`,
    dir: 'f',
    laneIndex: 0,
    fromNode: 'a',
    toNode: 'b',
    length: 100,
    speedLimit: 15,
    turns: null,
    next: [],
    debugPolyline: [
      [0, 0],
      [100, 0],
    ],
    ...overrides,
  };
}

function makeNetwork(paths: Array<LanePath | ConnectorPath>, nodes: CompiledNode[] = []): CompiledNetwork {
  return {
    format: 'flowstate-network',
    version: 2,
    scenario: 'test',
    layout: { edges: {}, nodes: {} },
    units: { length: 'm', speed: 'm/s', time: 's' },
    paths,
    nodes,
    points: [],
  };
}

/** Writes a `stats` buffer with the same {speedRatio, occupancy, queueLengthM, flowPerMin} for every path. */
function makeStatsBuf(
  pathCount: number,
  valuesByIndex: Record<number, { speedRatio: number; occupancy: number; queueLengthM?: number; flowPerMin?: number }>,
): Float32Array {
  const buf = new Float32Array(pathCount * STATS_STRIDE);
  for (const [idxStr, v] of Object.entries(valuesByIndex)) {
    const idx = Number(idxStr);
    const o = idx * STATS_STRIDE;
    buf[o + 0] = v.speedRatio;
    buf[o + 1] = v.occupancy;
    buf[o + 2] = v.queueLengthM ?? 0;
    buf[o + 3] = v.flowPerMin ?? 0;
  }
  return buf;
}

function cellOf(field: ReturnType<typeof createCongestionField>, x: number, y: number) {
  const grid = field.build();
  const cx = Math.floor((x - grid.originX) / grid.cellSize);
  const cy = Math.floor((y - grid.originY) / grid.cellSize);
  const idx = cy * grid.cols + cx;
  return { grid, idx, heat: grid.heat[idx] ?? NaN, coverage: grid.coverage[idx] ?? NaN };
}

describe('congestionScore', () => {
  it('an empty path (occupancy 0, speedRatio 1) scores 0', () => {
    expect(congestionScore({ speedRatio: 1, occupancy: 0, queueLengthM: 0, flowPerMin: 0 }, 100)).toBe(0);
  });

  it('the occupancy gate wins even when queueLengthM is (spuriously) nonzero on an empty path', () => {
    // occupancy <= 1e-4 must zero the score outright, not just via the
    // product term -- otherwise a stale/bad queueLengthM reading on a
    // reported-empty path would read as congested.
    expect(congestionScore({ speedRatio: 1, occupancy: 0, queueLengthM: 80, flowPerMin: 0 }, 100)).toBe(0);
  });

  it('a jammed path (occupancy 0.9, speedRatio 0.05) scores near 0.9', () => {
    const score = congestionScore({ speedRatio: 0.05, occupancy: 0.9, queueLengthM: 0, flowPerMin: 0 }, 100);
    expect(score).toBeCloseTo(0.9 * 0.95, 5);
  });

  it('busy but flowing (occupancy 0.8, speedRatio 1) scores 0', () => {
    expect(congestionScore({ speedRatio: 1, occupancy: 0.8, queueLengthM: 0, flowPerMin: 0 }, 100)).toBe(0);
  });

  it('a long standing queue on a half-empty lane scores high via the queue term', () => {
    // occupancy*  (1-speedRatio) is small, but the queue covers most of the lane.
    const score = congestionScore({ speedRatio: 0.9, occupancy: 0.3, queueLengthM: 90, flowPerMin: 0 }, 100);
    expect(score).toBeCloseTo(0.9, 5);
  });

  it('zero or negative length never produces NaN', () => {
    expect(Number.isNaN(congestionScore({ speedRatio: 0.5, occupancy: 0.5, queueLengthM: 10, flowPerMin: 0 }, 0))).toBe(false);
    expect(Number.isNaN(congestionScore({ speedRatio: 0.5, occupancy: 0.5, queueLengthM: 10, flowPerMin: 0 }, -10))).toBe(false);
  });

  it('NaN inputs never produce NaN output', () => {
    const score = congestionScore({ speedRatio: NaN, occupancy: NaN, queueLengthM: NaN, flowPerMin: 0 }, 100);
    expect(Number.isNaN(score)).toBe(false);
  });

  it('clamps to [0, 1]', () => {
    const score = congestionScore({ speedRatio: -5, occupancy: 2, queueLengthM: 500, flowPerMin: 0 }, 100);
    expect(score).toBeGreaterThanOrEqual(0);
    expect(score).toBeLessThanOrEqual(1);
  });
});

describe('createCongestionField', () => {
  const laneHot = makeLane({
    index: 0,
    id: 'L/hot/f/0',
    edge: 'hot',
    length: 100,
    debugPolyline: [
      [0, 0],
      [100, 0],
    ],
  });
  const laneCold = makeLane({
    index: 1,
    id: 'L/cold/f/0',
    edge: 'cold',
    length: 100,
    debugPolyline: [
      [0, 60],
      [100, 60],
    ],
  });
  const bounds: Bounds = { minX: 0, maxX: 100, minY: 0, maxY: 60 };

  function hotColdNetwork(): CompiledNetwork {
    return makeNetwork([laneHot, laneCold]);
  }

  it('deposits congestion near the hot lane, leaving cells near the cold lane cooler', () => {
    const network = hotColdNetwork();
    const field = createCongestionField(network, bounds);
    const buf = makeStatsBuf(2, {
      0: { speedRatio: 0.05, occupancy: 0.9 }, // hot
      1: { speedRatio: 1, occupancy: 0 }, // cold / empty
    });
    field.accumulate(buf);

    const hotCell = cellOf(field, 50, 0);
    const coldCell = cellOf(field, 50, 60);
    expect(hotCell.heat).toBeGreaterThan(coldCell.heat);
    // The blur bleeds some heat across (that's the point -- it's a smooth
    // field, not hard-edged lanes), but the cold lane should read much
    // cooler than the hot one, not comparable to it.
    expect(coldCell.heat).toBeLessThan(hotCell.heat * 0.5);
  });

  it('road density alone does not create heat: a longer lane with twice the deposit points reads the same as a shorter one given identical per-path stats', () => {
    const shortLane = makeLane({
      index: 0,
      id: 'L/short/f/0',
      edge: 'short',
      length: 48,
      debugPolyline: [
        [0, 0],
        [48, 0],
      ],
    });
    const longLane = makeLane({
      index: 1,
      id: 'L/long/f/0',
      edge: 'long',
      length: 96,
      debugPolyline: [
        [0, 60],
        [96, 60],
      ],
    });
    const network = makeNetwork([shortLane, longLane]);
    const b: Bounds = { minX: 0, maxX: 96, minY: 0, maxY: 60 };
    const field = createCongestionField(network, b);
    const buf = makeStatsBuf(2, {
      0: { speedRatio: 0.2, occupancy: 0.8 },
      1: { speedRatio: 0.2, occupancy: 0.8 },
    });
    field.accumulate(buf);

    const shortCell = cellOf(field, 24, 0);
    const longCell = cellOf(field, 48, 60);
    expect(shortCell.heat).toBeCloseTo(longCell.heat, 2);
  });

  it('is smooth: at least one intermediate cell strictly between the hot and cold values sits between the lanes', () => {
    const network = hotColdNetwork();
    const field = createCongestionField(network, bounds);
    const buf = makeStatsBuf(2, {
      0: { speedRatio: 0.05, occupancy: 0.9 },
      1: { speedRatio: 1, occupancy: 0 },
    });
    field.accumulate(buf);
    const grid = field.build();

    const hot = cellOf(field, 50, 0).heat;
    const cold = cellOf(field, 50, 60).heat;
    expect(hot).toBeGreaterThan(cold);

    // Scan the column of cells between y=0 and y=60 at x=50 for a value
    // strictly between cold and hot.
    let foundIntermediate = false;
    const cx = Math.floor((50 - grid.originX) / grid.cellSize);
    for (let cy = 0; cy < grid.rows; cy++) {
      const v = grid.heat[cy * grid.cols + cx] ?? NaN;
      if (v > cold + 1e-4 && v < hot - 1e-4) {
        foundIntermediate = true;
        break;
      }
    }
    expect(foundIntermediate).toBe(true);
  });

  it('coverage is near zero far from any road and near one on a typical road cell', () => {
    const network = hotColdNetwork();
    const field = createCongestionField(network, bounds);
    field.accumulate(makeStatsBuf(2, { 0: { speedRatio: 0.5, occupancy: 0.5 }, 1: { speedRatio: 0.5, occupancy: 0.5 } }));
    const grid = field.build();

    const onRoad = cellOf(field, 50, 0).coverage;
    expect(onRoad).toBeGreaterThan(0.5);

    // Far outside the padded grid entirely -> clamp to an edge cell; instead
    // pick a point far from the road but still inside the padded bounds.
    const farIdx = 0; // corner cell, far from both lanes given the padding
    const farCoverage = grid.coverage[farIdx] ?? NaN;
    expect(farCoverage).toBeLessThan(onRoad);
  });

  it('sampleCount() === 0 => build() returns all-zero heat and coverage with no NaN', () => {
    const network = hotColdNetwork();
    const field = createCongestionField(network, bounds);
    expect(field.sampleCount()).toBe(0);
    const grid = field.build();
    for (let i = 0; i < grid.heat.length; i++) {
      expect(grid.heat[i]).toBe(0);
      expect(Number.isNaN(grid.heat[i])).toBe(false);
    }
    for (let i = 0; i < grid.coverage.length; i++) {
      expect(grid.coverage[i]).toBe(0);
      expect(Number.isNaN(grid.coverage[i])).toBe(false);
    }
  });

  it('reset() zeroes accumulated state', () => {
    const network = hotColdNetwork();
    const field = createCongestionField(network, bounds);
    field.accumulate(makeStatsBuf(2, { 0: { speedRatio: 0.05, occupancy: 0.9 }, 1: { speedRatio: 1, occupancy: 0 } }));
    expect(field.sampleCount()).toBe(1);
    field.reset();
    expect(field.sampleCount()).toBe(0);
    const grid = field.build();
    expect(Array.from(grid.heat).every((v) => v === 0)).toBe(true);
  });

  it('heat is a mean over samples, not a sum: accumulating the same reading 3x reads the same as accumulating it once', () => {
    const network = hotColdNetwork();
    // Deliberately unsaturated (score well below hotAt) so a sum-vs-mean bug
    // shows up as a numeric difference rather than both clamping to 1.
    const buf = makeStatsBuf(2, { 0: { speedRatio: 0.9, occupancy: 0.3 }, 1: { speedRatio: 1, occupancy: 0 } });

    const fieldOnce = createCongestionField(network, bounds);
    fieldOnce.accumulate(buf);
    const onceHeat = cellOf(fieldOnce, 50, 0).heat;

    const fieldThrice = createCongestionField(network, bounds);
    fieldThrice.accumulate(buf);
    fieldThrice.accumulate(buf);
    fieldThrice.accumulate(buf);
    const thriceHeat = cellOf(fieldThrice, 50, 0).heat;

    expect(thriceHeat).toBeCloseTo(onceHeat, 5);
  });

  it('is deterministic: building twice from the same accumulated input gives identical arrays', () => {
    const network = hotColdNetwork();
    const field = createCongestionField(network, bounds);
    field.accumulate(makeStatsBuf(2, { 0: { speedRatio: 0.3, occupancy: 0.7 }, 1: { speedRatio: 0.9, occupancy: 0.2 } }));
    field.accumulate(makeStatsBuf(2, { 0: { speedRatio: 0.3, occupancy: 0.7 }, 1: { speedRatio: 0.9, occupancy: 0.2 } }));
    const a = field.build();
    const b = field.build();
    expect(Array.from(a.heat)).toEqual(Array.from(b.heat));
    expect(Array.from(a.coverage)).toEqual(Array.from(b.coverage));
  });

  it('never produces NaN in heat or coverage across all of the above scenarios', () => {
    const network = hotColdNetwork();
    const field = createCongestionField(network, bounds);
    field.accumulate(makeStatsBuf(2, { 0: { speedRatio: 0.05, occupancy: 0.9, queueLengthM: 200 }, 1: { speedRatio: 1, occupancy: 0 } }));
    const grid = field.build();
    for (const v of grid.heat) expect(Number.isNaN(v)).toBe(false);
    for (const v of grid.coverage) expect(Number.isNaN(v)).toBe(false);
  });
});

describe('pointCongestion', () => {
  it('a point inside a long standing queue scores ~1 even on an otherwise free-flowing path', () => {
    // 60m+ of queue is "fully backed up" (the `queueFullM` default), so an
    // in-queue point pins at 1 even though speedRatio reads 1 for the path
    // as a whole.
    const score = pointCongestion({ speedRatio: 1, occupancy: 0.9, queueLengthM: 75, flowPerMin: 0 }, 100, 10);
    expect(score).toBeCloseTo(1, 5);
  });

  it('scales an in-queue point by how long the queue is, so a couple of cars at a red is not a jam', () => {
    // This is the fix for the night preset covering nearly as much hot area
    // as morning rush (20% vs 21% on the test grid): a flat 1.0 for any
    // in-queue point called every red light a jam. A short queue must score
    // proportionally. Same point, same path, only the queue length differs.
    const short = pointCongestion({ speedRatio: 1, occupancy: 0.02, queueLengthM: 6, flowPerMin: 0 }, 100, 3);
    const half = pointCongestion({ speedRatio: 1, occupancy: 0.02, queueLengthM: 30, flowPerMin: 0 }, 100, 3);
    const full = pointCongestion({ speedRatio: 1, occupancy: 0.02, queueLengthM: 120, flowPerMin: 0 }, 100, 3);

    expect(short).toBeCloseTo(6 / 60, 5);
    expect(half).toBeCloseTo(0.5, 5);
    expect(full).toBeCloseTo(1, 5); // capped, not 2.0
    expect(short).toBeLessThan(half);
    expect(half).toBeLessThan(full);
  });

  it('honours a custom queueFullM', () => {
    const score = pointCongestion({ speedRatio: 1, occupancy: 0.02, queueLengthM: 10, flowPerMin: 0 }, 100, 3, 20);
    expect(score).toBeCloseTo(0.5, 5);
  });

  it('falls back to the default queueFullM rather than dividing by zero', () => {
    const score = pointCongestion({ speedRatio: 1, occupancy: 0.02, queueLengthM: 30, flowPerMin: 0 }, 100, 3, 0);
    expect(Number.isFinite(score)).toBe(true);
    expect(score).toBeCloseTo(0.5, 5);
  });

  it('a point beyond the queue on the same path scores the whole-path product term', () => {
    const stats = { speedRatio: 0.2, occupancy: 0.8, queueLengthM: 30, flowPerMin: 0 };
    const beyondQueue = pointCongestion(stats, 100, 50); // 50m from the end, queue only covers the last 30m
    expect(beyondQueue).toBeCloseTo(0.8 * 0.8, 5);
  });

  it('an empty path (occupancy 0) scores 0 at every point regardless of queueLengthM', () => {
    expect(pointCongestion({ speedRatio: 1, occupancy: 0, queueLengthM: 90, flowPerMin: 0 }, 100, 5)).toBe(0);
  });

  it('distFromEndM far beyond the path length does not produce NaN, and is simply not in queue', () => {
    const score = pointCongestion({ speedRatio: 0.3, occupancy: 0.5, queueLengthM: 10, flowPerMin: 0 }, 100, 10000);
    expect(Number.isNaN(score)).toBe(false);
    expect(score).toBeCloseTo(0.5 * 0.7, 5);
  });

  it('zero-length path does not produce NaN', () => {
    const score = pointCongestion({ speedRatio: 0.5, occupancy: 0.5, queueLengthM: 10, flowPerMin: 0 }, 0, 0);
    expect(Number.isNaN(score)).toBe(false);
  });

  it('NaN distFromEndM does not produce NaN, and is treated as not in queue', () => {
    const score = pointCongestion({ speedRatio: 0.2, occupancy: 0.6, queueLengthM: 50, flowPerMin: 0 }, 100, NaN);
    expect(Number.isNaN(score)).toBe(false);
    expect(score).toBeCloseTo(0.6 * 0.8, 5);
  });

  it('NaN stats fields do not produce NaN', () => {
    const score = pointCongestion({ speedRatio: NaN, occupancy: NaN, queueLengthM: NaN, flowPerMin: 0 }, 100, 5);
    expect(Number.isNaN(score)).toBe(false);
  });
});

describe('createCongestionField: live EWMA (Change 1)', () => {
  const laneHot = makeLane({
    index: 0,
    id: 'L/hot/f/0',
    edge: 'hot',
    length: 100,
    debugPolyline: [
      [0, 0],
      [100, 0],
    ],
  });
  const laneCold = makeLane({
    index: 1,
    id: 'L/cold/f/0',
    edge: 'cold',
    length: 100,
    debugPolyline: [
      [0, 60],
      [100, 60],
    ],
  });
  const bounds: Bounds = { minX: 0, maxX: 100, minY: 0, maxY: 60 };

  function hotColdNetwork(): CompiledNetwork {
    return makeNetwork([laneHot, laneCold]);
  }

  const jammedBuf = makeStatsBuf(2, {
    0: { speedRatio: 0.05, occupancy: 0.9 },
    1: { speedRatio: 1, occupancy: 0 },
  });
  const clearBuf = makeStatsBuf(2, {
    0: { speedRatio: 1, occupancy: 0 },
    1: { speedRatio: 1, occupancy: 0 },
  });

  it('a single accumulate() of a jammed reading already produces hot cells (the seeding trap)', () => {
    const field = createCongestionField(hotColdNetwork(), bounds);
    field.accumulate(jammedBuf);
    expect(field.sampleCount()).toBe(1);
    const hot = cellOf(field, 50, 0).heat;
    // Not diluted toward zero by a zero-initialized EWMA: a single tick's
    // jammed deposit should already read solidly hot, not faint.
    expect(hot).toBeGreaterThan(0.5);
  });

  it('a sustained jam converges toward the jammed value over several ticks', () => {
    const field = createCongestionField(hotColdNetwork(), bounds);
    const readings: number[] = [];
    for (let i = 0; i < 40; i++) {
      field.accumulate(jammedBuf);
      readings.push(cellOf(field, 50, 0).heat);
    }
    // Monotonic-ish convergence: later readings are at least as hot as the
    // first (EWMA approaching a steady jammed input from a seeded start
    // already near it), and it ends up clamped hot.
    expect(readings[readings.length - 1]!).toBeGreaterThanOrEqual(readings[0]! - 1e-6);
    expect(readings[readings.length - 1]!).toBeGreaterThan(0.9);
  });

  // A milder jam than `jammedBuf` -- product term 0.315, comfortably under
  // the default `hotAt` (0.65) -- so the resulting heat sits below the 0..1
  // clamp and decay is actually visible instead of being hidden behind a
  // plateau at 1.0 for many ticks. `jammedBuf`'s 0.855 normalizes to 1.32 and
  // so clamps to 1, staying there through most of a half-life: that plateau
  // is exactly how over-saturation hides decay, which is what made the
  // original `hotAt` of 0.35 unreadable on a real run.
  const moderateJamBuf = makeStatsBuf(2, {
    0: { speedRatio: 0.3, occupancy: 0.45 },
    1: { speedRatio: 1, occupancy: 0 },
  });

  it('heat decays over subsequent ticks once a jam clears, rather than staying pinned at the jammed value', () => {
    const field = createCongestionField(hotColdNetwork(), bounds);
    for (let i = 0; i < 30; i++) field.accumulate(moderateJamBuf);
    const atJam = cellOf(field, 50, 0).heat;

    const after1 = (() => {
      field.accumulate(clearBuf);
      return cellOf(field, 50, 0).heat;
    })();
    const after10 = (() => {
      for (let i = 0; i < 9; i++) field.accumulate(clearBuf);
      return cellOf(field, 50, 0).heat;
    })();

    // Direction: strictly decaying.
    expect(after1).toBeLessThan(atJam);
    expect(after10).toBeLessThan(after1);

    // Rough half-life: the default half-life is 25s with STATS_INTERVAL_SEC
    // of 1s/tick, so after ~25 ticks of clear readings the EWMA should have
    // dropped to roughly half its jammed value (loosely bounded, not an
    // exact float pin).
    const halfLifeTicks = 25 / STATS_INTERVAL_SEC;
    for (let i = 0; i < halfLifeTicks - 10; i++) field.accumulate(clearBuf);
    const afterHalfLife = cellOf(field, 50, 0).heat;
    expect(afterHalfLife).toBeLessThan(atJam * 0.75);
  });

  it('is deterministic: the same tick sequence folded in twice produces identical grids', () => {
    const sequence = [jammedBuf, jammedBuf, clearBuf, jammedBuf, clearBuf, clearBuf];

    const fieldA = createCongestionField(hotColdNetwork(), bounds);
    for (const buf of sequence) fieldA.accumulate(buf);
    const gridA = fieldA.build();

    const fieldB = createCongestionField(hotColdNetwork(), bounds);
    for (const buf of sequence) fieldB.accumulate(buf);
    const gridB = fieldB.build();

    expect(Array.from(gridA.heat)).toEqual(Array.from(gridB.heat));
    expect(Array.from(gridA.coverage)).toEqual(Array.from(gridB.coverage));
  });

  it('respects a custom halfLifeSec option: a much shorter half-life decays faster than the default', () => {
    const slow = createCongestionField(hotColdNetwork(), bounds, { halfLifeSec: 25 });
    const fast = createCongestionField(hotColdNetwork(), bounds, { halfLifeSec: 2 });
    for (let i = 0; i < 20; i++) {
      slow.accumulate(moderateJamBuf);
      fast.accumulate(moderateJamBuf);
    }
    slow.accumulate(clearBuf);
    fast.accumulate(clearBuf);
    const slowHeat = cellOf(slow, 50, 0).heat;
    const fastHeat = cellOf(fast, 50, 0).heat;
    expect(fastHeat).toBeLessThan(slowHeat);
  });
});

describe('createCongestionField: node propagation (Change 3b -- Dev’s actual request)', () => {
  // A lane stopped at a red light has a long queueLengthM, but the
  // intersection it feeds is empty -- the cars are all behind the stop
  // line. Without propagating the approach's congestion onto the node's
  // own connectors, the junction would render green while its approach
  // renders red, which is the opposite of how the map should read.
  const approach: LanePath = {
    id: 'L/approach/f/0',
    kind: 'lane',
    edge: 'approach',
    dir: 'f',
    laneIndex: 0,
    fromNode: 'a',
    toNode: 'n1',
    length: 50,
    speedLimit: 15,
    turns: null,
    next: ['C/n1/approach/f/0>departure/f/0'],
    index: 0,
    debugPolyline: [
      [0, 0],
      [50, 0],
    ],
  };
  // Deliberately placed far away from the approach (a 50m gap) with a tight
  // blur radius below, so a mutation that removes node propagation can't
  // slip past by accident just because the Gaussian blur bleeds heat from
  // the approach onto the connector's cells anyway -- the test should only
  // pass because of the propagation logic itself.
  const connector: ConnectorPath = {
    id: 'C/n1/approach/f/0>departure/f/0',
    kind: 'connector',
    node: 'n1',
    from: 'approach/f/0',
    to: 'departure/f/0',
    turn: 'through',
    phase: null,
    stop: false,
    conflicts: [],
    yieldTo: [],
    length: 12,
    speedLimit: 15,
    next: [],
    index: 1,
    debugPolyline: [
      [100, 0],
      [112, 0],
    ],
  };
  const node: CompiledNode = {
    id: 'n1',
    control: 'none',
    phases: null,
    inPaths: [approach.id],
    connectors: [connector.id],
  };
  const network = makeNetwork([approach, connector], [node]);
  const bounds: Bounds = { minX: 0, maxX: 112, minY: -10, maxY: 10 };
  // A small blur/coverage radius: with the default 28m blur radius, the
  // connector's cells (around x=106) would be well within range of the
  // approach's deposits (around x=0-50) regardless of propagation, making
  // the test pass for the wrong reason. 4m keeps the blur from bridging the
  // 50m gap on its own.
  const fieldOptions = { blurRadiusM: 4, coverageRadiusM: 4 };

  it('cells far away, over the node’s own connector, do NOT read hot from blur bleed alone when the approach is clear (sanity check for the test below)', () => {
    const field = createCongestionField(network, bounds, fieldOptions);
    const buf = makeStatsBuf(2, {
      0: { speedRatio: 1, occupancy: 0 }, // approach: empty, nothing to propagate
      1: { speedRatio: 1, occupancy: 0 }, // connector: empty
    });
    field.accumulate(buf);
    const connectorCell = cellOf(field, 106, 0);
    // Nothing anywhere is congested -> the connector reads cool, confirming
    // the 50m gap + 4m blur radius don't bridge the two segments on their
    // own (so the test below can't be passing just from blur bleed).
    expect(connectorCell.heat).toBeLessThan(0.1);
  });

  it('the node’s own connector cells read hot when its approach is fully queued, even though the connector itself is empty', () => {
    const field = createCongestionField(network, bounds, fieldOptions);
    const buf = makeStatsBuf(2, {
      0: { speedRatio: 1, occupancy: 0.9, queueLengthM: 50 }, // approach: fully queued, product term ~0
      1: { speedRatio: 1, occupancy: 0 }, // connector: completely empty
    });
    field.accumulate(buf);

    const connectorCell = cellOf(field, 106, 0); // over the connector's own polyline
    expect(connectorCell.heat).toBeGreaterThan(0.5);
  });
});
