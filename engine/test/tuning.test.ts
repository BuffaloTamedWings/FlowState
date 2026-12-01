/**
 * S10 guards: the tuned presets stay in range, parking reserves on entry, and
 * signal offsets behave. If an engine change breaks one of these, re-run
 * `npx tsx engine/test/tune.ts` and re-tune rather than loosening the numbers.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

// Full multi-minute simulations: allow more than Vitest's 5 s default when the whole suite runs in parallel.
vi.setConfig({ testTimeout: 60_000 });
import type { Preset } from '@shared/preset.js';
import type { Scenario } from '@shared/scenario.js';
import { compileScenario } from '@web/compile/index.js';
import { loadNetwork } from '../src/network.js';
import { Intersections, signalOffsets, signalPlan } from '../src/control.js';
import { levelOfService } from '../src/metrics.js';
import { Sim } from '../src/sim.js';
import { Occupancy } from '../src/traffic.js';
import { grid, readPreset } from './fixtures.js';

const SEEDS = [1, 2, 3];

/** Seed-averaged results of a full 30-min run. */
function measure(p: Preset) {
  const runs = SEEDS.map((seed) => {
    const sim = new Sim(grid(), p, seed);
    const parked: number[] = [];
    for (let m = 1; m <= 30; m++) {
      sim.run(60);
      if (m % 10 === 0) parked.push([...sim.parking.values()].reduce((a, g) => a + g.parked, 0));
    }
    return { sim, parked };
  });
  const nodes = runs.map((r) => r.sim.metrics.nodes());
  const net = runs[0]!.sim.net;
  // Busiest signalized/stop nodes by vehicles served (first seed's ranking), seed-averaged delay.
  const busiest = [...net.nodes.values()]
    .filter((n) => n.control !== 'none' && n.control !== 'merge')
    .sort((a, b) => nodes[0]![b.id]!.carsServed - nodes[0]![a.id]!.carsServed)
    .slice(0, 2)
    .map((n) => {
      const delay = nodes.reduce((a, m) => a + m[n.id]!.avgControlDelaySec, 0) / nodes.length;
      return { id: n.id, delay, los: levelOfService(delay, n.control) };
    });
  const waiting = runs.reduce((a, r) => a + r.sim.counts().carsWaitingToEnter, 0) / runs.length;
  const parked = [0, 1, 2].map((i) => runs.reduce((a, r) => a + r.parked[i]!, 0) / runs.length);
  return { busiest, waiting, parked };
}

describe('tuned presets (S10, test grid)', () => {
  it('morning: the busiest intersections land around LOS C–D, garages fill, little backlog', () => {
    const m = measure(readPreset('morning'));
    for (const b of m.busiest) expect(['C', 'D'], `${b.id} ${b.delay.toFixed(1)} s`).toContain(b.los);
    expect(m.parked[2]!).toBeGreaterThan(m.parked[0]!);
    expect(m.waiting).toBeLessThan(10);
  });

  it('afternoon: light, no backlog, nothing worse than LOS C at the busiest intersections', () => {
    const m = measure(readPreset('afternoon'));
    for (const b of m.busiest) expect(['A', 'B', 'C'], `${b.id} ${b.delay.toFixed(1)} s`).toContain(b.los);
    expect(m.waiting).toBeLessThan(5);
  });

  it('night: garages empty gradually across the whole run, not in the first 20 minutes', () => {
    const m = measure(readPreset('night'));
    expect(m.parked[0]!).toBeGreaterThan(m.parked[1]!);
    expect(m.parked[1]!).toBeGreaterThan(m.parked[2]!);
    const cap = [...new Sim(grid(), readPreset('night'), 1).parking.values()].reduce((a, g) => a + g.capacity, 0);
    expect(m.parked[1]! / cap).toBeGreaterThan(0.25); // still well stocked at minute 20
  });
});

describe('parking reserves on entry', () => {
  it('only counts a parking failure when every garage is actually full', () => {
    // Nearly full garages, so failures do happen.
    const p = { ...readPreset('morning'), parking: { initialOccupancy: 0.95 } };
    const sim = new Sim(grid(), p, 4);
    let failures = 0;
    let falseFailures = 0;
    let last = 0;
    for (let i = 0; i < 18000; i++) {
      sim.step();
      const now = sim.counts().parkingFailed;
      if (now > last) {
        failures += now - last;
        const free = Object.values(sim.parkingSnapshot()).reduce((a, g) => a + g.free, 0);
        if (free > 0) falseFailures++;
      }
      last = now;
    }
    expect(failures).toBeGreaterThan(0);
    expect(falseFailures).toBe(0);
    for (const g of Object.values(sim.parkingSnapshot())) expect(g.parked + g.reserved).toBeLessThanOrEqual(g.capacity);
  });

  it('vehicles waiting to enter do not hold garage spaces', () => {
    const sim = new Sim(grid(), readPreset('morning'), 2);
    for (let i = 0; i < 9000; i++) {
      sim.step();
      const reserved = [...sim.parking.values()].reduce((a, g) => a + g.reserved, 0);
      const headingToGarageOnMap = sim.cars.filter((c) => {
        const last = sim.net.paths[c.route[c.route.length - 1]!]!;
        return [...sim.net.points.values()].some((pt) => pt.type === 'parking' && pt.access.some((a) => a.path === last.id && a.s === c.endS));
      }).length;
      expect(reserved).toBeLessThanOrEqual(headingToGarageOnMap);
    }
  });
});

describe('signal offsets', () => {
  const net = grid();

  it('a fixed offset shifts a node\'s whole timing plan by that many seconds', () => {
    const plain = new Intersections(net, 'none');
    const shifted = new Intersections(net, { n21: 10 });
    const conn = net.paths.find((p) => p.kind === 'connector' && p.node === 'n21')!.index;
    const occ = new Occupancy(net.count);
    for (let t = 0; t < 120; t += 0.5) {
      plain.update([], occ, t);
      const before = plain.signalStateOf(conn);
      shifted.update([], occ, t + 10);
      expect(shifted.signalStateOf(conn), `t=${t}`).toBe(before);
    }
  });

  it('progression offsets are deterministic, within one cycle, and only on multi-phase signals', () => {
    const conns = new Map(net.paths.filter((p) => p.kind === 'connector').map((p) => [p.id, p as never]));
    const plans = new Map([...net.nodes.values()].filter((n) => n.phases).map((n) => [n.id, signalPlan(n, conns)]));
    const a = signalOffsets(net, plans, 'progression');
    const b = signalOffsets(net, plans, 'progression');
    expect([...a]).toEqual([...b]);
    expect(a.has('n10')).toBe(false); // single-phase: always green, nothing to coordinate
    for (const t of a.values()) { expect(t).toBeGreaterThanOrEqual(0); expect(t).toBeLessThan(60); }
    expect(a.size).toBeGreaterThan(3);
  });
});

describe('A/B edits on the test grid (demo, tuned morning)', () => {
  // Found with `npx tsx engine/test/trap.ts --seeds 1,2,3,4,5,6`. Uses the front end's own compile step.
  const scenario = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../data/scenarios/test-grid.scenario.json'), 'utf8')) as Scenario;
  const morning = readPreset('morning');
  const delay = (s: Scenario, seed: number) => {
    const sim = new Sim(loadNetwork(compileScenario(s)), morning, seed);
    sim.run(1800);
    return sim.totalDelaySec();
  };
  const withEdge = (edge: string, option: string) => {
    const s = structuredClone(scenario);
    s.edges.find((e) => e.id === edge)!.selected = option;
    return s;
  };
  const withNode = (node: string, control: string) => {
    const s = structuredClone(scenario);
    const n = s.nodes.find((x) => x.id === node)!;
    n.selected = n.options.find((o) => o.control === control)!.id;
    return s;
  };

  it('the added-lane trap: a protected-left signal at 1st Ave & A St (n02) makes total delay worse in every seed', () => {
    for (const seed of [1, 2, 3]) expect(delay(withNode('n02', 'signalProtectedLeft'), seed), `seed ${seed}`).toBeGreaterThan(delay(scenario, seed) * 1.05);
  });

  it('a left-turn lane on 1st Ave (e1b) makes it better in every seed', () => {
    for (const seed of [1, 2, 3]) expect(delay(withEdge('e1b', 'leftTurnLane'), seed), `seed ${seed}`).toBeLessThan(delay(scenario, seed) * 0.95);
  });

  it('a roundabout at 1st Ave & B St (n01) is the biggest single improvement, in every seed', () => {
    for (const seed of [1, 2, 3]) expect(delay(withNode('n01', 'roundabout'), seed), `seed ${seed}`).toBeLessThan(delay(scenario, seed) * 0.8);
  });
});
