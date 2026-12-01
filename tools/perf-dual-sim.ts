/**
 * Measures what the lockstep baseline sim (PRD §9.2) actually costs, so the
 * "editing makes it laggy" question is answered with numbers rather than
 * guesses. See `docs/perf-dual-sim.md` for the findings.
 *
 *   npx tsx tools/perf-dual-sim.ts
 *   npx tsx tools/perf-dual-sim.ts --preset night
 *
 * Three stages, each driving the real `EngineHost` the way the app does:
 * unedited (no baseline), edited with the baseline, and edited without it --
 * the last being what the app would do if the baseline were precomputed. Then
 * it checks the two properties that make precomputing viable: that the baseline
 * network does not depend on what was edited, and that two independent baseline
 * runs are bit-identical.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import type { Preset } from '@shared/preset.js';
import type { Scenario } from '@shared/scenario.js';
import { loadNetwork } from '@engine/network.js';
import { summarize } from '@engine/score.js';
import { Sim } from '@engine/sim.js';
import { EngineHost } from '@engine/host.js';
import { compileScenario } from '@web/compile/index.js';
import { warmupTargetSec } from '@web/sim/engineClient.js';
import { LayoutState } from '@web/ui/layoutState.js';

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] ?? fallback) : fallback;
}

const ROOT = resolve(import.meta.dirname, '..');
const presetId = arg('preset', 'morning');
const street = arg('street', 'Main Street');
const scenario = JSON.parse(
  readFileSync(resolve(ROOT, 'data/scenarios/downtown-dallas.scenario.json'), 'utf8'),
) as Scenario;
const preset = JSON.parse(readFileSync(resolve(ROOT, `data/presets/${presetId}.json`), 'utf8')) as Preset;
const warmSec = warmupTargetSec(preset);

/** The demo's edit: every junction on `street` that offers `control`. */
function editedLayout(control: string): { layout: LayoutState; edits: number } {
  const layout = new LayoutState(scenario);
  let edits = 0;
  for (const n of layout.scenario.nodes
    .filter((n) => n.name.includes(street) && !n.locked)
    .sort((a, b) => a.x - b.x)) {
    const o = n.options.find((x) => x.control === control && x.id !== n.selected);
    if (o) {
      layout.selectNodeOption(n.id, o.id);
      edits++;
    }
  }
  return { layout, edits };
}

function stage(label: string, control: string | null, withBaseline: boolean): void {
  const { layout, edits } = control ? editedLayout(control) : { layout: new LayoutState(scenario), edits: 0 };

  let t = performance.now();
  const network = compileScenario(layout.scenario);
  const baseline = withBaseline && layout.isEdited() ? compileScenario(layout.baselineScenario()) : undefined;
  const compileMs = performance.now() - t;

  // A tiny event loop: `skip` runs in slices on `schedule`d callbacks, so pump them
  // here and time each one -- the longest is how long the worker is ever unresponsive.
  let queue: { fn: () => void; id: number }[] = [];
  let nextId = 1;
  const pump = (): { totalMs: number; longestMs: number; callbacks: number } => {
    let longest = 0;
    let callbacks = 0;
    const start = performance.now();
    while (queue.length > 0) {
      const job = queue.shift()!;
      const t0 = performance.now();
      job.fn();
      longest = Math.max(longest, performance.now() - t0);
      callbacks++;
    }
    return { totalMs: performance.now() - start, longestMs: longest, callbacks };
  };
  const host = new EngineHost({
    post: () => {},
    now: () => performance.now(),
    schedule: (fn) => { const id = nextId++; queue.push({ fn, id }); return id; },
    cancel: (h) => { queue = queue.filter((j) => j.id !== h); },
  });
  host.handle(
    baseline
      ? { type: 'load', network, preset, seed: preset.seed, baseline }
      : { type: 'load', network, preset, seed: preset.seed },
  );

  // The `handle` call itself counts as a block too (an old, synchronous skip does all its work there).
  const timedSkip = (sec: number) => {
    const t0 = performance.now();
    host.handle({ type: 'skip', simSeconds: sec });
    const inHandle = performance.now() - t0;
    const p = pump();
    return { totalMs: inHandle + p.totalMs, longestMs: Math.max(inHandle, p.longestMs), callbacks: p.callbacks };
  };
  const warm = timedSkip(warmSec);
  const freezeMs = warm.longestMs;
  const run60Ms = timedSkip(60).totalMs;

  const cars = host.current?.cars.length ?? 0;
  const baseCars = host.baselineSim?.cars.length ?? 0;
  console.log(`${label}`);
  console.log(`   edits ${edits}   cars ${cars}${baseCars ? ` (+${baseCars} in the baseline run)` : ''}`);
  console.log(`   compile on Run     ${compileMs.toFixed(0)} ms (main thread, ${baseline ? 'two networks' : 'one network'})`);
  console.log(
    `   warm-up skip       ${(warm.totalMs / 1000).toFixed(1)} s wall total in ${warm.callbacks} callback(s);` +
      ` longest uninterrupted block ${freezeMs < 1000 ? `${freezeMs.toFixed(0)} ms` : `${(freezeMs / 1000).toFixed(1)} s`}`,
  );
  console.log(
    `   60 s of sim        ${(run60Ms / 1000).toFixed(2)} s` +
      `  =>  ${((run60Ms / 60 / 1000) * 100).toFixed(1)}% of one core at 1x,` +
      ` ${((run60Ms / 60 / 1000) * 400).toFixed(0)}% at 4x`,
  );
  console.log('');
}

console.log(`dual-sim cost — downtown Dallas, ${presetId}, warm-up target t=${warmSec} s\n`);
stage('1. unedited              (one sim, no baseline)', null, false);
stage('2. edited, baseline ON   (what the app does today)', 'signalProtectedLeft', true);
stage('3. edited, baseline OFF  (what a precomputed baseline would cost)', 'signalProtectedLeft', false);

// --- Is a precomputed baseline exact, or only an estimate?
const withEdit = editedLayout('signalProtectedLeft').layout;
const netEdited = JSON.stringify(compileScenario(withEdit.baselineScenario()));
const netClean = JSON.stringify(compileScenario(new LayoutState(scenario).baselineScenario()));
console.log('can the baseline be precomputed?');
console.log(`   baseline network is the same whatever was edited: ${netEdited === netClean}`);

function sampleBaseline(): string[] {
  const sim = new Sim(loadNetwork(JSON.parse(netClean)), preset, preset.seed);
  const out: string[] = [];
  const steps = Math.round((warmSec + 600) / 0.1);
  for (let i = 0; i < steps; i++) {
    sim.step();
    if (sim.steps % 50 === 0) out.push(JSON.stringify(summarize(sim)));
  }
  return out;
}
const first = sampleBaseline();
const second = sampleBaseline();
const differsAt = first.findIndex((s, i) => s !== second[i]);
console.log(
  `   two independent baseline runs are identical:      ${differsAt === -1}` +
    (differsAt >= 0 ? ` (first difference at sample ${differsAt})` : ''),
);
const bytes = Buffer.byteLength(JSON.stringify(first.map((s) => JSON.parse(s) as unknown)));
console.log(`   ${first.length} samples (every 5 s), ${(bytes / 1024).toFixed(0)} KB per preset, ${((bytes * 3) / 1024).toFixed(0)} KB for all three`);
