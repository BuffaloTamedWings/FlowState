/**
 * Demo dry run: walks `docs/demo-script.md` through the real engine, without a
 * browser.
 *
 *   npx tsx tools/demo-dryrun.ts                      (Main Street, morning)
 *   npx tsx tools/demo-dryrun.ts --street "Elm Street"
 *   npx tsx tools/demo-dryrun.ts --preset night --minutes 10
 *
 * Everything here is the code path the app actually takes on Run: the same
 * `LayoutState`, the same `compileScenario`, the same `EngineClient` talking to
 * a real `EngineHost` over `FakeHostTransport`. The only thing missing is the
 * DOM, which is the point — it answers "will the score block have anything to
 * show, and will it say what the script promises" without anyone clicking.
 *
 * Reports, per stage: how long the compile takes (twice now, since an edited
 * layout also compiles its baseline), how much sim time passes before
 * `scores.ready` turns true, and the scores themselves.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import type { Metrics } from '@shared/messages.js';
import type { CompiledNetwork } from '@shared/network.js';
import type { Preset } from '@shared/preset.js';
import type { Scenario } from '@shared/scenario.js';
import { compileScenario } from '@web/compile/index.js';
import { EngineClient, warmupTargetSec } from '@web/sim/engineClient.js';
import { LayoutState } from '@web/ui/layoutState.js';

import { FakeHostTransport } from '../web/test/support/fakeHostTransport.js';

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] ?? fallback) : fallback;
}

const ROOT = resolve(import.meta.dirname, '..');
const street = arg('street', 'Main Street');
const presetId = arg('preset', 'morning');
const minutes = Number(arg('minutes', '10'));
/** Which control the "fix" stage applies. Roundabouts beat stop signs once the
 *  map is carrying ~1000 vehicles: stop signs cost capacity the network no
 *  longer has to spare. See docs/demo-script.md. */
const fixControl = arg('fix', 'roundabout');

const scenario = JSON.parse(
  readFileSync(resolve(ROOT, 'data/scenarios/downtown-dallas.scenario.json'), 'utf8'),
) as Scenario;
const preset = JSON.parse(readFileSync(resolve(ROOT, `data/presets/${presetId}.json`), 'utf8')) as Preset;

/** Junctions on `street` that offer `control`, in west-to-east order — the order the script walks them. */
function junctionsOffering(s: Scenario, control: string): Array<{ id: string; optionId: string; name: string }> {
  return s.nodes
    .filter((n) => n.name.includes(street) && !n.locked)
    .sort((a, b) => a.x - b.x)
    .flatMap((n) => {
      const o = n.options.find((x) => x.control === control && x.id !== n.selected);
      return o ? [{ id: n.id, optionId: o.id, name: n.name }] : [];
    });
}

interface Stage {
  label: string;
  edits: number;
  compileMs: number;
  readyAtSimSec: number | null;
  final: NonNullable<Metrics['scores']> | null;
}

/** One Run of the app: edit, compile (plus baseline if edited), load, run, watch the metrics. */
async function stage(label: string, control: string | null): Promise<Stage> {
  const layout = new LayoutState(scenario);
  let edits = 0;
  if (control) {
    for (const j of junctionsOffering(layout.scenario, control)) {
      layout.selectNodeOption(j.id, j.optionId);
      edits++;
    }
  }

  const t0 = performance.now();
  const network = compileScenario(layout.scenario);
  const baseline: CompiledNetwork | undefined = layout.isEdited()
    ? compileScenario(layout.baselineScenario())
    : undefined;
  const compileMs = performance.now() - t0;

  const transport = new FakeHostTransport();
  let readyAtSimSec: number | null = null;
  let final: NonNullable<Metrics['scores']> | null = null;
  const client = new EngineClient({
    transport,
    onMetrics: (simTime, m) => {
      if (!m.scores) return;
      final = m.scores;
      if (m.scores.ready && readyAtSimSec === null) readyAtSimSec = simTime;
    },
    onError: (msg) => {
      throw new Error(`engine error: ${msg}`);
    },
  });

  await client.load(network, preset, preset.seed, baseline);
  client.run();
  // The host paces the sim off wall-clock time, so advancing the fake clock by
  // N real seconds at 1x gives N sim seconds.
  transport.advance(minutes * 60 * 1000);
  client.dispose();
  return { label, edits, compileMs, readyAtSimSec, final };
}

const pct = (x: number) => x.toFixed(1).padStart(5);

console.log(`demo dry run — ${street}, ${presetId}, ${minutes} min after warm-up`);
console.log(`warm-up target: t=${warmupTargetSec(preset)} s (the sim skips here before the run starts)\n`);

const stages: Stage[] = [];
stages.push(await stage('1. unedited (sets the scene)', null));
stages.push(await stage('2. the trap  — protected-left signals', 'signalProtectedLeft'));
stages.push(await stage(`3. the fix   — ${fixControl}`, fixControl));

for (const s of stages) {
  console.log(`${s.label}`);
  console.log(`   edits ${s.edits}   compile ${s.compileMs.toFixed(0)} ms${s.edits ? ' (two networks)' : ' (one network)'}`);
  if (!s.final) {
    console.log('   NO SCORES REPORTED\n');
    continue;
  }
  const f = s.final;
  console.log(
    `   scores ready at sim t=${s.readyAtSimSec ?? 'NEVER'}${s.readyAtSimSec !== null ? ' s' : ''}` +
      `   baseline ${f.baseline ? 'present' : 'none'}`,
  );
  console.log(`   overall ${pct(f.overall)}   efficiency ${pct(f.efficiency)}   happiness ${pct(f.happiness)}`);
  console.log(
    `   parts: delay ${pct(f.parts.delay)} throughput ${pct(f.parts.throughput)} los ${pct(f.parts.los)}` +
      ` | travel ${pct(f.parts.travelTime)} stopped ${pct(f.parts.stopped)} penalties ${pct(f.parts.penalties)}`,
  );
  console.log(
    `   edited run: ${f.edited.tripsFinished} trips, ${f.edited.gridlockRemovals} gridlock removals` +
      (f.baseline ? `   baseline run: ${f.baseline.tripsFinished} trips, ${f.baseline.gridlockRemovals} removals` : ''),
  );
  console.log('');
}

const trap = stages[1];
const fix = stages[2];
if (trap?.final && fix?.final) {
  console.log(`swing the room sees: ${trap.final.overall.toFixed(1)} -> ${fix.final.overall.toFixed(1)}`);
}
