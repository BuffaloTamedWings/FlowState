/**
 * S6: roundabouts in the PRD §7.4 rule 10 format (ring sections are connectors
 * that lead into connectors; entries yield to the ring, ring traffic never
 * stops for control). Uses the hand-built 4-way fixture until compile rule 10
 * lands on the front end.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

// Full multi-minute simulations: allow more than Vitest's 5 s default when the whole suite runs in parallel.
vi.setConfig({ testTimeout: 60_000 });
import type { CompiledNetwork, ConnectorPath } from '@shared/network.js';
import type { Preset } from '@shared/preset.js';
import type { Scenario } from '@shared/scenario.js';
import { compileScenario } from '@web/compile/index.js';
import { CRITICAL_GAP_SEC } from '../src/control.js';
import { levelOfService } from '../src/metrics.js';
import { loadNetwork, NetworkError } from '../src/network.js';
import { Router, TravelTimes } from '../src/routing.js';
import { Sim } from '../src/sim.js';
import { currentPath, lengthOf } from '../src/traffic.js';
import { allStopCross, preset, readPreset, roundabout } from './fixtures.js';

const MIX = [{ type: 'car' as const, share: 0.9 }, { type: 'truck' as const, share: 0.08 }, { type: 'semi' as const, share: 0.02 }];
const demand = (perMin: number, mix = true): Preset =>
  preset({ durationSec: 1800, spawnRate: { unit: 'vehiclesPerMinute', curve: [[0, perMin]] }, ...(mix ? { vehicleMix: MIX } : {}) });
const isRing = (id: string) => /^R\d$/.test(id);

/** The fixture as raw JSON, to break on purpose. */
function rawRoundabout(): CompiledNetwork {
  const net = roundabout();
  return {
    format: 'flowstate-network', version: 2, scenario: 'fixture',
    layout: { edges: {}, nodes: {} }, units: { length: 'm', speed: 'm/s', time: 's' },
    paths: structuredClone(net.paths as CompiledNetwork['paths']),
    nodes: [...net.nodes.values()], points: [...net.points.values()],
  };
}

describe('loading the ring format', () => {
  it('accepts ring sections whose next lists the next section plus an exit', () => {
    const net = roundabout();
    const r1 = net.byId.get('R1')!;
    expect([...net.next[r1]!].map((i) => net.paths[i]!.id)).toEqual(['R2', 'XE']);
    expect([...net.prev[r1]!].map((i) => net.paths[i]!.id).sort()).toEqual(['ES', 'R0']);
  });

  it('still rejects extra next entries on an ordinary connector', () => {
    const raw = rawRoundabout();
    const entry = raw.paths.find((p) => p.id === 'ES') as ConnectorPath;
    entry.next = [entry.to, 'XE'];
    expect(() => loadNetwork(raw)).toThrow(NetworkError);
    expect(() => loadNetwork(raw)).toThrow(/ES\.next must be exactly \[R1\]/);
  });

  it('rejects a ring section whose next leaves out its own to, or lists a lane', () => {
    const a = rawRoundabout();
    (a.paths.find((p) => p.id === 'R1') as ConnectorPath).next = ['XE'];
    expect(() => loadNetwork(a)).toThrow(/R1\.next must include its to/);
    const b = rawRoundabout();
    (b.paths.find((p) => p.id === 'R1') as ConnectorPath).next = ['R2', 'outE'];
    expect(() => loadNetwork(b)).toThrow(/isn't a connector of node rb/);
  });
});

describe('routing around the ring', () => {
  const net = roundabout();
  const router = new Router(net, new TravelTimes(net));
  const via = (dest: string) => router.route(dest, net.byId.get('inS')!, 0)!.route;
  const ids = (r: Int32Array) => [...r].map((i) => net.paths[i]!.id);

  it('takes the right exit: first for a right turn, third for a left, the whole way round for a U-turn', () => {
    expect(ids(via('toE'))).toEqual(['inS', 'ES', 'R1', 'XE', 'outE']);
    expect(ids(via('toN'))).toEqual(['inS', 'ES', 'R1', 'R2', 'R3', 'XN', 'outN']);
    expect(ids(via('toW'))).toEqual(['inS', 'ES', 'R1', 'R2', 'R3', 'R4', 'R5', 'XW', 'outW']);
    expect(ids(via('toS'))).toEqual(['inS', 'ES', 'R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'XS', 'outS']);
  });
});

describe('safety on the roundabout (30 min, with trucks and semis)', () => {
  for (const perMin of [6, 15, 25]) {
    it(`${perMin} veh/min: no overlaps, ring traffic never held, entries only take a ${CRITICAL_GAP_SEC} s gap`, () => {
      const sim = new Sim(roundabout(), demand(perMin), 7);
      const net = sim.net;
      let overlaps = 0;
      let ringHeld = 0;
      let unsafeEntries = 0;
      let entries = 0;
      let before = new Map<number, number>();
      for (let i = 0; i < 18000; i++) {
        // For each entry: is ring traffic on, or within the gap of, the section it yields to?
        const busy = new Set<number>();
        for (const p of net.paths) {
          if (p.kind !== 'connector' || p.yieldTo.length === 0) continue;
          const up = net.byId.get(p.yieldTo[0]!)!;
          const near = sim.cars.some((c) => {
            if (currentPath(c) === up) return true;
            if (c.route[c.leg + 1] !== up || c.v < 0.5) return false;
            return (net.length[currentPath(c)]! - c.s) / c.v < CRITICAL_GAP_SEC - 0.2;
          });
          if (near) busy.add(p.index);
        }
        sim.step();
        const now = new Map<number, number>();
        const bodies = new Map<number, { lo: number; hi: number }[]>();
        for (const c of sim.cars) {
          const p = currentPath(c);
          now.set(c.id, p);
          if (before.get(c.id) !== p && net.paths[p]!.id.startsWith('E') && net.isLane[before.get(c.id) ?? p] === 1) {
            entries++;
            if (busy.has(p)) unsafeEntries++;
          }
          if (sim.held.has(c.id) && isRing(net.paths[p]!.id)) ringHeld++;
          let hi = c.s;
          let rem = lengthOf(c);
          for (let leg = c.leg; leg >= 0 && rem > 1e-6; leg--) {
            const path = c.route[leg]!;
            if (leg < c.leg) hi = net.length[path]!;
            const lo = Math.max(0, hi - rem);
            rem -= hi - lo;
            const list = bodies.get(path) ?? [];
            list.push({ lo, hi });
            bodies.set(path, list);
          }
        }
        for (const l of bodies.values()) {
          l.sort((a, b) => a.lo - b.lo);
          for (let k = 1; k < l.length; k++) if (l[k]!.lo < l[k - 1]!.hi - 1e-6) overlaps++;
        }
        before = now;
      }
      expect(entries).toBeGreaterThan(Math.min(perMin, 18) * 25); // capacity is about 21 veh/min
      expect({ overlaps, ringHeld, unsafeEntries }).toEqual({ overlaps: 0, ringHeld: 0, unsafeEntries: 0 });
      expect(sim.counts().gridlockRemovals).toBe(0);
    });
  }

  it('drains completely once arrivals stop, even past capacity, with gridlock removal off', () => {
    const p = demand(35);
    const curve = [[0, 35], [1801, 0], [1e9, 0]] as [number, number][];
    const sim = new Sim(roundabout(), { ...p, spawnRate: { ...p.spawnRate, curve } }, 7, { gridlockSec: Infinity });
    sim.run(1800);
    for (let m = 0; m < 90 && (sim.cars.length > 0 || sim.waitingCount > 0); m++) sim.run(60);
    expect(sim.cars.length + sim.waitingCount).toBe(0);
  });

  it('a semi fits into the ring even though a ring section is shorter than it', () => {
    const sim = new Sim(roundabout(), preset({ durationSec: 600, spawnRate: { unit: 'vehiclesPerMinute', curve: [[0, 3]] }, vehicleMix: [{ type: 'semi', share: 1 }] }), 1);
    sim.run(600);
    expect(sim.counts().finished).toBeGreaterThan(15);
    expect(sim.waitingCount).toBe(0);
  });
});

describe('roundabout metrics', () => {
  // Only the slow-down to ring speed counts (geometric delay, ~4 s). Before free
  // flow counted the whole ring, a lone car showed another 5–8 s of "delay".
  it('a lone car has little control delay: free flow counts the whole ring, not just the entry', () => {
    const sim = new Sim(roundabout(), preset({ durationSec: 600, spawnRate: { unit: 'vehiclesPerMinute', curve: [[0, 0.5]] } }), 3);
    sim.run(600);
    const n = sim.metrics.nodes()['rb']!;
    expect(n.carsServed).toBeGreaterThan(2);
    expect(n.avgControlDelaySec).toBeLessThan(5);
  });

  it('beats the same junction as an all-way stop at light demand, graded on the stop-sign table', () => {
    const run = (net: ReturnType<typeof roundabout>, node: string) => {
      const sim = new Sim(net, demand(6, false), 5);
      sim.run(1800);
      return sim.metrics.nodes()[node]!.avgControlDelaySec;
    };
    const rb = run(roundabout(), 'rb');
    const as = run(allStopCross(), 'as');
    expect(rb).toBeLessThan(as / 2);
    expect(['A', 'B']).toContain(levelOfService(rb, 'roundabout'));
  });
});

describe('compiled roundabouts on the test grid (front end compile rule 10)', () => {
  const scenario = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../data/scenarios/test-grid.scenario.json'), 'utf8')) as Scenario;
  const withRoundabout = (node: string) => {
    const s = structuredClone(scenario);
    const n = s.nodes.find((x) => x.id === node)!;
    n.selected = n.options.find((o) => o.control === 'roundabout')!.id;
    return loadNetwork(compileScenario(s));
  };
  const ringOf = (net: ReturnType<typeof roundabout>, node: string) =>
    new Set(net.paths.filter((p) => p.kind === 'connector' && p.node === node &&
      net.isLane[net.byId.get(p.from)!] === 0 && net.isLane[net.byId.get(p.to)!] === 0).map((p) => p.index));

  it('every roundabout option compiles and loads', () => {
    for (const node of ['n01', 'n02', 'n11', 'n22']) {
      const net = withRoundabout(node);
      expect(net.nodes.get(node)!.control).toBe('roundabout');
      expect(ringOf(net, node).size).toBeGreaterThanOrEqual(8);
    }
  });

  it('n02 in the morning: an exit into the n01 queue holds entries, not the ring', () => {
    // 1st Ave toward n01 backs up. Before the exit-room rule, cars waiting for that
    // exit sat on the ring and blocked everyone behind them (~40 min of ring stops).
    const net = withRoundabout('n02');
    const ring = ringOf(net, 'n02');
    const sim = new Sim(net, { ...readPreset('morning'), vehicleMix: MIX }, 20261201);
    let ringStopped = 0;
    for (let i = 0; i < 18000; i++) {
      sim.step();
      for (const c of sim.cars) if (ring.has(currentPath(c)) && c.v < 0.1) ringStopped += 0.1;
    }
    expect(ringStopped).toBeLessThan(30);
    expect(sim.counts().gridlockRemovals).toBe(0);
  });

  it('n22 in the morning drains with gridlock removal off (semis can spawn just before a slow entry)', () => {
    const p = { ...readPreset('morning'), vehicleMix: MIX };
    const curve = [...p.spawnRate.curve, [p.durationSec + 1, 0], [1e9, 0]] as [number, number][];
    const sim = new Sim(withRoundabout('n22'), { ...p, spawnRate: { ...p.spawnRate, curve } }, 20261201, { gridlockSec: Infinity });
    sim.run(p.durationSec);
    for (let m = 0; m < 30 && (sim.cars.length > 0 || sim.waitingCount > 0); m++) sim.run(60);
    expect(sim.cars.length + sim.waitingCount).toBe(0);
  });
});
