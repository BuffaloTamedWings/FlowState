/**
 * S10 tuning tool: sweep demand scale and signal coordination across seeds.
 *
 *   npx tsx engine/test/tune.ts --preset morning --scales 0.5,0.6,0.7 --seeds 1,2,3
 *   npx tsx engine/test/tune.ts --preset night --offsets none,progression
 *   npx tsx engine/test/tune.ts --network data/compiled/downtown-dallas.compiled.json --preset morning
 *
 * `--scales` multiplies the preset's whole spawn curve. For each combination it
 * runs the full preset (default 30 min) on every seed and reports the seed
 * average of what S10 is judged on:
 *  - busiest 3 nodes (by vehicles served): average control delay and LOS
 *    (target for morning: C–D);
 *  - vehicles still waiting to enter at the end (should be small);
 *  - travel time index, trips finished, parking failures, gridlock removals;
 *  - garage occupancy at 10 / 20 / 30 min (morning should fill, night empty).
 */
import { readFileSync } from 'node:fs';
import type { Preset } from '@shared/preset.js';
import type { SignalOffsets } from '../src/control.js';
import { levelOfService } from '../src/metrics.js';
import { loadNetwork } from '../src/network.js';
import { Sim } from '../src/sim.js';

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] ?? fallback : fallback;
}

const networkFile = arg('network', 'data/compiled/test-grid.compiled.json');
const presetArg = arg('preset', 'morning');
const presetFile = presetArg.endsWith('.json') ? presetArg : `data/presets/${presetArg}.json`;
const scales = arg('scales', '1').split(',').map(Number);
const seeds = arg('seeds', '1,2,3').split(',').map(Number);
const offsetModes = arg('offsets', 'none').split(',') as SignalOffsets[];
const minutes = Number(arg('minutes', '30'));

const raw = JSON.parse(readFileSync(networkFile, 'utf8'));
const base = JSON.parse(readFileSync(presetFile, 'utf8')) as Preset;

export interface RunSummary {
  busiest: { id: string; delay: number; los: string }[];
  waiting: number;
  tti: number;
  finished: number;
  parkingFailed: number;
  gridlock: number;
  garages: number[]; // % occupied at 10, 20, 30 min
}

export function scaled(p: Preset, k: number): Preset {
  return { ...p, spawnRate: { ...p.spawnRate, curve: p.spawnRate.curve.map(([t, r]) => [t, r * k] as [number, number]) } };
}

export function summarize(sim: Sim, trips: { tripTimeSec: number; freeFlowTimeSec: number }[], garages: number[]): RunSummary {
  const nodes = sim.metrics.nodes();
  const busiest = [...sim.net.nodes.values()]
    .map((n) => ({ id: n.id, control: n.control, ...nodes[n.id]! }))
    .filter((n) => n.control !== 'none')
    .sort((a, b) => b.carsServed - a.carsServed)
    .slice(0, 3)
    .map((n) => ({ id: n.id, delay: n.avgControlDelaySec, los: levelOfService(n.avgControlDelaySec, n.control) }));
  const c = sim.counts();
  return {
    busiest,
    waiting: c.carsWaitingToEnter,
    tti: trips.length ? trips.reduce((a, t) => a + t.tripTimeSec / t.freeFlowTimeSec, 0) / trips.length : 0,
    finished: c.finished,
    parkingFailed: c.parkingFailed,
    gridlock: c.gridlockRemovals,
    garages,
  };
}

function runOnce(preset: Preset, seed: number, offsets: SignalOffsets): RunSummary {
  const sim = new Sim(loadNetwork(raw), preset, seed, { signalOffsets: offsets });
  const trips: { tripTimeSec: number; freeFlowTimeSec: number }[] = [];
  const garages: number[] = [];
  const cap = [...sim.parking.values()].reduce((a, g) => a + g.capacity, 0) || 1;
  for (let m = 1; m <= minutes; m++) {
    sim.run(60);
    trips.push(...sim.takeCompleted());
    if (m % 10 === 0) garages.push((100 * [...sim.parking.values()].reduce((a, g) => a + g.parked, 0)) / cap);
  }
  return summarize(sim, trips, garages);
}

const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

console.log(`${base.label} on ${raw.scenario}, seeds ${seeds.join(',')}, ${minutes} min`);
console.log('scale offsets      busiest nodes (avg delay, LOS)                      waiting  TTI    finished parkFail gridlock  garages % @10/20/30');
for (const offsets of offsetModes) {
  for (const k of scales) {
    const runs = seeds.map((s) => runOnce(scaled(base, k), s, offsets));
    // Average the busiest-node delays by node ID, using the first seed's ranking.
    const ids = runs[0]!.busiest.map((b) => b.id);
    const control = (id: string) => [...loadNetwork(raw).nodes.values()].find((n) => n.id === id)!.control;
    const busiest = ids.map((id) => {
      const d = avg(runs.map((r) => r.busiest.find((b) => b.id === id)?.delay ?? NaN).filter((x) => !Number.isNaN(x)));
      return `${id} ${d.toFixed(0)}s ${levelOfService(d, control(id))}`;
    }).join(', ');
    const g = [0, 1, 2].map((i) => avg(runs.map((r) => r.garages[i] ?? 0)).toFixed(0)).join('/');
    console.log(
      `${String(k).padEnd(5)} ${String(offsets).padEnd(12)} ${busiest.padEnd(52)} ${avg(runs.map((r) => r.waiting)).toFixed(0).padStart(7)} ` +
        `${avg(runs.map((r) => r.tti)).toFixed(2).padStart(5)} ${avg(runs.map((r) => r.finished)).toFixed(0).padStart(9)} ` +
        `${avg(runs.map((r) => r.parkingFailed)).toFixed(0).padStart(8)} ${avg(runs.map((r) => r.gridlock)).toFixed(1).padStart(8)}  ${g}`,
    );
  }
}
