/**
 * S10 added-lane trap finder (A/B harness).
 *
 *   npx tsx engine/test/trap.ts                                  (test grid, morning, seeds 1-3)
 *   npx tsx engine/test/trap.ts --scenario data/scenarios/downtown-dallas.scenario.json --preset morning --seeds 1,2,3,4,5
 *   npx tsx engine/test/trap.ts --kinds widen,leftTurnLane       (only some edit types)
 *
 * Builds every single-edit layout the scenario offers (one element switched from
 * "Current layout" to one alternative), compiles each with the front end's own
 * compile step (`@web/compile`, the same code the browser runs on Run), and runs
 * it against the unedited layout with the *same seeds*: the fair before/after
 * comparison the app is built around.
 *
 * Each row also shows the seed-averaged scores (`engine/src/score.ts`, 50 = no
 * change): E efficiency, H happiness, O overall.
 *
 * Ranked by change in total vehicle delay (`Sim.totalDelaySec`, which counts
 * vehicles still on the map or waiting to enter, so an edit can't look good by
 * leaving traffic stuck). An **added-lane trap** is a capacity-adding edit
 * (widen, left-turn lane, ...) that makes total delay worse in *every* seed. For
 * those, the node whose delay grew most shows where the queue moved to.
 *
 * Roundabout options are included (S6). Until compile rule 10 lands on the front
 * end, compiling one throws and the edit is listed as skipped.
 */
import { readFileSync } from 'node:fs';
import type { Preset } from '@shared/preset.js';
import type { Scenario } from '@shared/scenario.js';
import { compileScenario } from '@web/compile/index.js';
import { levelOfService } from '../src/metrics.js';
import { loadNetwork, type Network } from '../src/network.js';
import { scoreRuns, summarize } from '../src/score.js';
import { Sim } from '../src/sim.js';
import type { RunSummary } from '@shared/messages.js';

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] ?? fallback : fallback;
}

const scenarioFile = arg('scenario', 'data/scenarios/test-grid.scenario.json');
const presetArg = arg('preset', 'morning');
const preset = JSON.parse(readFileSync(presetArg.endsWith('.json') ? presetArg : `data/presets/${presetArg}.json`, 'utf8')) as Preset;
const seeds = arg('seeds', '1,2,3').split(',').map(Number);
const minutes = Number(arg('minutes', '30'));
const kinds = arg('kinds', '').split(',').filter(Boolean);
const top = Number(arg('top', '12'));

/** A seed only counts as "worse" (or "better") if delay moved by more than this (%), not by noise. */
const MIN_SEED_GAIN_PCT = 1;

/** Edits that add road capacity: the ones that can spring the trap. */
export const CAPACITY_ADDING = new Set(['widen', 'leftTurnLane', 'twoWay', 'signalProtectedLeft']);

const base = JSON.parse(readFileSync(scenarioFile, 'utf8')) as Scenario;

interface Outcome {
  delay: number;
  finished: number;
  nodes: Record<string, { delay: number; served: number; control: string }>;
  summary: RunSummary;
}

function run(net: Network, seed: number): Outcome {
  const sim = new Sim(net, preset, seed);
  sim.run(minutes * 60);
  const m = sim.metrics.nodes();
  const nodes: Outcome['nodes'] = {};
  for (const n of net.nodes.values()) nodes[n.id] = { delay: m[n.id]!.avgControlDelaySec, served: m[n.id]!.carsServed, control: n.control };
  return { delay: sim.totalDelaySec(), finished: sim.counts().finished, nodes, summary: summarize(sim) };
}

export interface Edit {
  element: string;
  name: string;
  kind: string;
  option: string;
  apply: (s: Scenario) => void;
}

/** Every single-element alternative the scenario offers. */
export function edits(s: Scenario): Edit[] {
  const out: Edit[] = [];
  for (const e of s.edges) {
    if (e.locked) continue;
    for (const o of e.options) {
      if (o.id === e.selected) continue;
      out.push({ element: e.id, name: e.name, kind: o.kind, option: o.id, apply: (x) => { x.edges.find((y) => y.id === e.id)!.selected = o.id; } });
    }
  }
  for (const n of s.nodes) {
    if (n.locked) continue;
    for (const o of n.options) {
      if (o.id === n.selected) continue;
      out.push({ element: n.id, name: n.name, kind: o.control, option: o.id, apply: (x) => { x.nodes.find((y) => y.id === n.id)!.selected = o.id; } });
    }
  }
  return out;
}

const baseNet = loadNetwork(compileScenario(base));
const baseline = seeds.map((seed) => run(baseNet, seed));
const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const baseDelay = avg(baseline.map((b) => b.delay));
console.log(`${preset.label} on ${base.meta.id}, seeds ${seeds.join(',')}, ${minutes} min`);
console.log(`Baseline: total delay ${(baseDelay / 3600).toFixed(1)} vehicle-hours, ${avg(baseline.map((b) => b.finished)).toFixed(0)} trips finished\n`);

interface Row { edit: Edit; deltaPct: number[]; finishedDelta: number; worstNode: string; score: string }
const rows: Row[] = [];
for (const edit of edits(base).filter((e) => kinds.length === 0 || kinds.includes(e.kind))) {
  const variant = structuredClone(base);
  edit.apply(variant);
  let results: Outcome[];
  try {
    const net = loadNetwork(compileScenario(variant)); // compile once, run every seed on it
    results = seeds.map((seed) => run(net, seed));
  } catch (err) {
    console.log(`  skip ${edit.element} ${edit.kind}: ${(err as Error).message.slice(0, 80)}`);
    continue;
  }
  const deltaPct = results.map((r, i) => (100 * (r.delay - baseline[i]!.delay)) / baseline[i]!.delay);
  // Where did delay grow most (seed-averaged, weighted by vehicles served)?
  let worstNode = '';
  let worstGain = -Infinity;
  for (const id of Object.keys(results[0]!.nodes)) {
    const gain = avg(results.map((r, i) => r.nodes[id]!.delay * r.nodes[id]!.served - baseline[i]!.nodes[id]!.delay * baseline[i]!.nodes[id]!.served));
    if (gain > worstGain) { worstGain = gain; worstNode = id; }
  }
  const bNode = baseline[0]!.nodes[worstNode]!;
  const vNode = results[0]!.nodes[worstNode]!;
  const losShift = `${worstNode} ${levelOfService(avg(baseline.map((b) => b.nodes[worstNode]!.delay)), bNode.control)}→${levelOfService(avg(results.map((r) => r.nodes[worstNode]!.delay)), vNode.control)}`;
  const sc = results.map((r, i) => scoreRuns(r.summary, baseline[i]!.summary));
  const score = `E${avg(sc.map((x) => x.efficiency)).toFixed(0)} H${avg(sc.map((x) => x.happiness)).toFixed(0)} O${avg(sc.map((x) => x.overall)).toFixed(0)}`;
  rows.push({ edit, score, deltaPct, finishedDelta: avg(results.map((r) => r.finished)) - avg(baseline.map((b) => b.finished)), worstNode: losShift });
}

const fmt = (r: Row) => {
  const always = r.deltaPct.every((d) => d > MIN_SEED_GAIN_PCT) ? 'worse every seed' : r.deltaPct.every((d) => d < -MIN_SEED_GAIN_PCT) ? 'better every seed' : 'mixed';
  return `  ${(r.edit.element + ' ' + r.edit.name).padEnd(28)} ${r.edit.kind.padEnd(20)} ${(avg(r.deltaPct) >= 0 ? '+' : '') + avg(r.deltaPct).toFixed(1)}% delay ` +
    `(${r.deltaPct.map((d) => d.toFixed(0)).join('/')})  score ${r.score.padEnd(12)} ${(r.finishedDelta >= 0 ? '+' : '') + r.finishedDelta.toFixed(0)} trips  ${always.padEnd(17)} biggest increase: ${r.worstNode}`;
};

rows.sort((a, b) => avg(b.deltaPct) - avg(a.deltaPct));
const traps = rows.filter((r) => CAPACITY_ADDING.has(r.edit.kind) && r.deltaPct.every((d) => d > MIN_SEED_GAIN_PCT));
console.log(`Added-lane trap candidates (capacity-adding edits worse by > ${MIN_SEED_GAIN_PCT}% in every seed): ${traps.length}`);
for (const r of traps) console.log(fmt(r));
console.log(`\nAll edits, worst first (top ${top}):`);
for (const r of rows.slice(0, top)) console.log(fmt(r));
console.log(`\nBest edits:`);
for (const r of rows.slice(-5).reverse()) console.log(fmt(r));
