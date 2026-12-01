/**
 * Option sweep: does every option in the catalog still compile to a valid
 * network when the player picks it? Run with
 *
 *   npx tsx tools/option-sweep.ts [scenario.json]
 *
 * This is the cheap static companion to `option-audit.ts`, which runs the
 * sim to ask whether an option *does* anything. Here the question is only
 * whether it leaves a drivable network, which matters because the generated
 * catalog (PRD §7.3) is now 1500 options over downtown Dallas and some of
 * them are realistic for the street but wrong for the junction -- a
 * left-turn pin where no left turn exists, a car-free block that was the
 * only way out of somewhere.
 *
 * Two passes, because compiling every option one at a time would be ~1500
 * compiles:
 *   1. **batch** -- every element that offers kind K picks it, one compile
 *      per kind. Fast, and catches anything local.
 *   2. **isolate** -- each element the batch implicated is re-tried on its
 *      own, so an interaction between two neighbouring edits is not
 *      reported as a broken option.
 */
import { readFileSync, writeFileSync } from 'node:fs';

import type { Scenario } from '@shared/scenario.js';
import { compileScenario } from '@web/compile/index.js';
import { validateNetwork } from '@web/compile/validate.js';

const args = process.argv.slice(2);
const writeIdx = args.indexOf('--write');
const writeTo = writeIdx >= 0 ? (args[writeIdx + 1] ?? 'tools/import/option-blocklist.json') : undefined;
const path = args.find((a) => a.endsWith('.json') && a !== writeTo) ?? 'data/scenarios/downtown-dallas.scenario.json';
const base = JSON.parse(readFileSync(path, 'utf8')) as Scenario;

/** The element an error points at: a path id carries its edge, a node id its node. */
function blame(problem: { path?: string; node?: string }): string | undefined {
  const p = problem.path;
  if (p) {
    const parts = p.split('/');
    // L/<edge>/<dir>/<lane> and C/<node>/<from>>...
    if (parts[0] === 'L') return parts[1];
    if (parts[0] === 'C') return parts[1];
  }
  return problem.node;
}

function errorsFor(scenario: Scenario): Array<{ code: string; where: string; message: string }> {
  // A throw is the worst outcome of all -- in the browser it is a crash on a
  // selection the player was offered -- so it is reported, not propagated.
  let net;
  try {
    net = compileScenario(scenario);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const node = /\b(n[0-9a-zA-Z_]+)\b/.exec(message)?.[1];
    return [{ code: 'compile-threw', where: node ?? '?', message }];
  }
  const problems = validateNetwork(net);
  return problems
    .filter((p) => p.severity === 'error')
    .map((p) => ({ code: p.code, where: blame(p) ?? '?', message: p.message }));
}

function withSelection(sel: Map<string, string>): Scenario {
  return {
    ...base,
    edges: base.edges.map((e) => (sel.has(e.id) ? { ...e, selected: sel.get(e.id) as string } : e)),
    nodes: base.nodes.map((n) => (sel.has(n.id) ? { ...n, selected: sel.get(n.id) as string } : n)),
  };
}

const baseline = errorsFor(base);
console.log(`${path}\nbaseline: ${baseline.length} error(s)\n`);
for (const e of baseline.slice(0, 10)) console.log(`  ${e.code} ${e.where}: ${e.message}`);

/** kind/control -> [elementId, optionId] for every element that offers it. */
const byKind = new Map<string, Array<[string, string]>>();
for (const e of base.edges) {
  for (const o of e.options) {
    if (o.kind === 'current') continue;
    const arr = byKind.get(o.kind) ?? [];
    arr.push([e.id, o.id]);
    byKind.set(o.kind, arr);
  }
}
for (const n of base.nodes) {
  for (const o of n.options.slice(1)) {
    const key = `node:${o.control}`;
    const arr = byKind.get(key) ?? [];
    arr.push([n.id, o.id]);
    byKind.set(key, arr);
  }
}

const broken: Array<{ element: string; option: string; errors: number; code: string }> = [];
let totalBroken = 0;
for (const [kind, items] of [...byKind].sort()) {
  const sel = new Map(items);
  const errs = errorsFor(withSelection(sel));
  const fresh = errs.filter((e) => !baseline.some((b) => b.code === e.code && b.message === e.message));
  if (fresh.length === 0) {
    console.log(`${kind.padEnd(26)} ${String(items.length).padStart(4)} options  clean`);
    continue;
  }

  // Which of our own edits are implicated? An error can also land on a
  // neighbour of the element that was changed, so suspects are every changed
  // element that the blamed ids touch.
  const blamed = new Set(fresh.map((e) => e.where));
  const suspects = items
    .filter(
      ([id]) =>
        blamed.has(id) ||
        base.edges.some((e) => e.id === id && (blamed.has(e.from) || blamed.has(e.to))) ||
        base.edges.some((e) => blamed.has(e.id) && (e.from === id || e.to === id)),
    )
    .map(([id, opt]) => [id, opt] as [string, string]);

  const confirmed: string[] = [];
  const kindOf = kind.startsWith('node:') ? kind.slice(5) : kind;
  for (const [id, opt] of suspects.slice(0, 60)) {
    const one = errorsFor(withSelection(new Map([[id, opt]])));
    const alone = one.filter((e) => !baseline.some((b) => b.code === e.code && b.message === e.message));
    if (alone.length > 0) {
      confirmed.push(`${id} (${alone.length}: ${alone[0]?.code})`);
      broken.push({ element: id, option: kindOf, errors: alone.length, code: alone[0]?.code ?? '?' });
    }
  }
  totalBroken += confirmed.length;
  console.log(
    `${kind.padEnd(26)} ${String(items.length).padStart(4)} options  ` +
      `${fresh.length} error(s) in batch, ${confirmed.length} confirmed on their own` +
      (suspects.length > 60 ? ` (of ${suspects.length} suspects, first 60 tried)` : ''),
  );
  for (const c of confirmed.slice(0, 12)) console.log(`    ${c}`);
  if (confirmed.length > 12) console.log(`    ... and ${confirmed.length - 12} more`);
}

console.log(`\n${totalBroken} option(s) break validation on their own`);

if (writeTo) {
  // A *generated* file, not a hand fix: the only way to know that an option
  // strands a lane is to compile it, which the importer (Python, no
  // geometry) cannot do. So the pipeline is import -> sweep -> import, and
  // this is what the second import reads. Entries carry the element's OSM
  // ids so a re-pull that shifts the positional scenario ids makes them
  // stale rather than wrong.
  // Merge, never overwrite: dropping one option lets the rotation pull in
  // another, which may itself be broken, so the pipeline converges by running
  // import -> sweep -> import again until the sweep is clean. Overwriting
  // would make it oscillate instead.
  let existing: Array<{ element: string; drop: string; why: string; osmIds: string[] }> = [];
  try {
    existing = (JSON.parse(readFileSync(writeTo, 'utf8')) as { entries?: typeof existing }).entries ?? [];
  } catch {
    existing = [];
  }
  const edgeById = new Map(base.edges.map((e) => [e.id, e]));
  const nodeById = new Map(base.nodes.map((n) => [n.id, n]));
  const out = {
    note: [
      'GENERATED by tools/option-sweep.ts --write. Do not hand-edit; re-run the sweep.',
      'Each entry is an option the catalog offered that leaves a lane with no',
      'connector when it is selected on its own. The importer drops them and',
      'picks a different alternative instead.',
    ],
    scenario: path,
    generated: new Date().toISOString().slice(0, 10),
    entries: [
      ...existing,
      ...broken.map((b) => ({
        element: b.element,
        drop: b.option,
        why: `${b.errors} ${b.code} error(s) when selected on its own`,
        osmIds: edgeById.get(b.element)?.osmWayIds ?? nodeById.get(b.element)?.osmIds ?? [],
      })),
    ]
      .filter((e, i, all) => all.findIndex((o) => o.element === e.element && o.drop === e.drop) === i)
      .sort((a, b) => a.element.localeCompare(b.element) || a.drop.localeCompare(b.drop)),
  };
  writeFileSync(writeTo, `${JSON.stringify(out, null, 1)}\n`);
  console.log(`wrote ${writeTo} (${out.entries.length} entries)`);
}

process.exit(0);
