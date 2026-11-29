/**
 * Option audit (plan phase D). Run with:
 *
 *   npx tsx tools/option-audit.ts [--preset morning] [--seconds 600]
 *
 * Paired design: for each option, run the SAME seeds with and without the
 * edit and look at the per-seed difference. A paired design cancels the
 * seed-to-seed noise that swamped the unpaired table, and the sign agreement
 * across seeds is exactly the "is the effect consistent?" question.
 *
 * Classification, in order:
 *   COMPILE-IDENTICAL  compiled network byte-identical -> ours (compile/data)
 *   INERT              network differs, but every seed's sim result is
 *                      bit-identical -> the engine ignores the change
 *   effect             otherwise; reported with sign agreement (k/n seeds)
 */
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { Preset } from '@shared/preset.js';
import type { Scenario } from '@shared/scenario.js';
import { compileScenario } from '@web/compile/compile.js';
import { loadNetwork } from '@engine/network.js';
import { Sim } from '@engine/sim.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** Fixed seed list: the comparison is only meaningful if every option sees the same eight runs. */
const SEEDS = [20261201, 7, 99, 4242, 31337, 11, 2024, 555];
const SECONDS = Number(arg('seconds') ?? 600);

const baseScenario = JSON.parse(readFileSync(arg('scenario') ?? 'data/scenarios/test-grid.scenario.json', 'utf8')) as Scenario;
const preset = JSON.parse(readFileSync(`data/presets/${arg('preset') ?? 'morning'}.json`, 'utf8')) as Preset;
console.log(`option audit: ${preset.label}, ${SEEDS.length} seeds x ${SECONDS}s per configuration\n`);

interface Run { finished: number; tripDelay: number; ctrlDelay: number; gridlock: number }

function runOne(compiled: unknown, seed: number): Run {
  const sim = new Sim(loadNetwork(JSON.parse(JSON.stringify(compiled))), preset, seed);
  sim.run(SECONDS);
  const trips = sim.takeCompleted();
  const c = sim.counts();
  const nodes = sim.metrics.nodes();
  const served = Object.values(nodes).reduce((a, n) => a + n.carsServed, 0);
  return {
    finished: c.finished,
    tripDelay: trips.length ? trips.reduce((a, t) => a + (t.tripTimeSec - t.freeFlowTimeSec), 0) / trips.length : 0,
    ctrlDelay: served > 0 ? Object.values(nodes).reduce((a, n) => a + n.avgControlDelaySec * n.carsServed, 0) / served : 0,
    gridlock: c.gridlockRemovals,
  };
}

function fingerprint(compiled: { paths: unknown; nodes: unknown }): string {
  return createHash('sha1').update(JSON.stringify({ paths: compiled.paths, nodes: compiled.nodes })).digest('hex').slice(0, 10);
}

const baseCompiled = compileScenario(baseScenario);
const baseFp = fingerprint(baseCompiled);
const baseRuns = SEEDS.map((s) => runOne(baseCompiled, s));
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
console.log(`BASELINE fp=${baseFp} lanes=${baseCompiled.paths.filter((p) => p.kind === 'lane').length} paths=${baseCompiled.paths.length}`);
console.log(`  over ${SEEDS.length} seeds x ${SECONDS}s: finished ${mean(baseRuns.map((r) => r.finished)).toFixed(1)} (min ${Math.min(...baseRuns.map((r) => r.finished))} max ${Math.max(...baseRuns.map((r) => r.finished))}), tripDelay ${mean(baseRuns.map((r) => r.tripDelay)).toFixed(1)}s, ctrlDelay ${mean(baseRuns.map((r) => r.ctrlDelay)).toFixed(1)}s, gridlock ${mean(baseRuns.map((r) => r.gridlock)).toFixed(1)}`);
console.log('');

function withSelection(kind: 'edge' | 'node', id: string, optionId: string): Scenario {
  const sc = JSON.parse(JSON.stringify(baseScenario)) as Scenario;
  const list = (kind === 'edge' ? sc.edges : sc.nodes) as Array<{ id: string; selected?: string }>;
  const t = list.find((x) => x.id === id);
  if (t) t.selected = optionId;
  return sc;
}

interface Row { kind: string; id: string; opt: string; optKind: string; laneD: number; dTrip: number; dCtrl: number; dFin: number; agree: number; cls: string; note: string }
const rows: Row[] = [];

console.log('kind target  option             laneD  dTripDelay  agree  dCtrlDelay  dFinished  class');
for (const [kind, items] of [['edge', baseScenario.edges], ['node', baseScenario.nodes]] as const) {
  for (const item of items as Array<{ id: string; selected?: string; locked?: boolean; options: Array<{ id: string; kind?: string; control?: string }> }>) {
    const current = item.selected ?? item.options[0]?.id;
    for (const opt of item.options) {
      if (opt.id === current) continue;
      const optKind = opt.kind ?? opt.control ?? '?';
      let cls = 'effect';
      let note = item.locked ? 'locked-in-UI' : '';
      let laneD = 0, dTrip = 0, dCtrl = 0, dFin = 0, agree = 0;
      try {
        const c = compileScenario(withSelection(kind, item.id, opt.id));
        laneD = c.paths.filter((p) => p.kind === 'lane').length - baseCompiled.paths.filter((p) => p.kind === 'lane').length;
        if (fingerprint(c) === baseFp) {
          cls = 'COMPILE-IDENTICAL';
        } else {
          const runs = SEEDS.map((s) => runOne(c, s));
          const dTrips = runs.map((r, i) => r.tripDelay - baseRuns[i]!.tripDelay);
          dTrip = mean(dTrips);
          dCtrl = mean(runs.map((r, i) => r.ctrlDelay - baseRuns[i]!.ctrlDelay));
          dFin = mean(runs.map((r, i) => r.finished - baseRuns[i]!.finished));
          const identical = runs.every((r, i) => r.finished === baseRuns[i]!.finished && r.tripDelay === baseRuns[i]!.tripDelay && r.ctrlDelay === baseRuns[i]!.ctrlDelay);
          if (identical) cls = 'INERT';
          const pos = dTrips.filter((d) => d > 0).length;
          agree = Math.max(pos, dTrips.filter((d) => d < 0).length);
          const gl = mean(runs.map((r) => r.gridlock));
          if (gl > mean(baseRuns.map((r) => r.gridlock)) + 0.5) note += ` gridlock=${gl.toFixed(1)}`;
        }
      } catch (e) { cls = 'COMPILE-FAIL'; note = (e as Error).message.slice(0, 60); }
      rows.push({ kind, id: item.id, opt: opt.id, optKind, laneD, dTrip, dCtrl, dFin, agree, cls, note });
      console.log(`${kind.padEnd(4)} ${item.id.padEnd(7)} ${opt.id.padEnd(18)} ${String(laneD).padStart(5)}  ${dTrip.toFixed(2).padStart(10)}  ${String(agree)}/${SEEDS.length}  ${dCtrl.toFixed(2).padStart(10)}  ${dFin.toFixed(2).padStart(9)}  ${cls}${note ? ' ' + note : ''}`);
    }
  }
}

// Rolled up per option KIND. Read the direction column with care: an option
// legitimately helps in one place and hurts in another (widening a road that
// is not the bottleneck just moves the queue), so a mixed direction across
// locations is the sandbox working, not a bug. The per-row `agree` column --
// sign agreement across the eight seeds at ONE location -- is the real
// consistency test.
console.log('\n==== per option kind: does it do something, and where does it point? ====');
console.log('kind                  n  compileIdentical inert  meanDtripDelay  sameDirAcrossPlaces  verdict');
const byKind = new Map<string, Row[]>();
for (const r of rows) { const a = byKind.get(r.optKind) ?? []; a.push(r); byKind.set(r.optKind, a); }
for (const [k, rs] of [...byKind].sort()) {
  const ci = rs.filter((r) => r.cls === 'COMPILE-IDENTICAL').length;
  const inert = rs.filter((r) => r.cls === 'INERT').length;
  const eff = rs.filter((r) => r.cls === 'effect');
  const m = eff.length ? mean(eff.map((r) => r.dTrip)) : 0;
  const sameDir = eff.filter((r) => Math.sign(r.dTrip) === Math.sign(m)).length;
  const strong = eff.filter((r) => r.agree >= SEEDS.length - 1).length;
  let verdict: string;
  if (ci === rs.length) verdict = 'DEAD: never changes the network (ours)';
  else if (inert + ci === rs.length) verdict = 'DEAD: engine ignores it';
  else if (eff.length && sameDir / eff.length >= 0.75) verdict = `mostly ${m > 0 ? 'worse' : 'better'}`;
  else verdict = 'location-dependent (expected)';
  console.log(`${k.padEnd(20)} ${String(rs.length).padStart(2)}  ${String(ci).padStart(16)} ${String(inert).padStart(5)}  ${m.toFixed(2).padStart(14)}  ${String(sameDir)}/${eff.length} same dir, ${strong} strong   ${verdict}`);
}
