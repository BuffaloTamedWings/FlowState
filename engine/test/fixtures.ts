/** Small hand-built networks and presets for engine tests. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { CompiledNetwork, CompiledNode, CompiledPath, CompiledPoint, ConnectorPath } from '@shared/network.js';
import type { Preset } from '@shared/preset.js';
import { loadNetwork, type Network } from '../src/network.js';

const DATA = resolve(import.meta.dirname, '../../data');

export const readGridRaw = (): CompiledNetwork =>
  JSON.parse(readFileSync(resolve(DATA, 'compiled/test-grid.compiled.json'), 'utf8')) as CompiledNetwork;
export const grid = (): Network => loadNetwork(readGridRaw());
/**
 * The **test-grid** presets, from `engine/test/presets/`, not the shipped ones.
 * `data/presets/` now targets downtown Dallas and carries ~500 vehicles at
 * once; those curves on the grid's 12 junctions would gridlock it instantly
 * and take every tuning assertion with them. See that directory's README.
 */
export const readPreset = (id: 'morning' | 'afternoon' | 'night'): Preset =>
  JSON.parse(readFileSync(resolve(import.meta.dirname, `presets/${id}.json`), 'utf8')) as Preset;

export function lane(id: string, length: number, speedLimit: number, next: string[]): CompiledPath {
  return { id, kind: 'lane', index: 0, edge: id, dir: 'f', laneIndex: 0, fromNode: 'x', toNode: 'y', length, speedLimit, turns: null, next };
}

export function conn(id: string, from: string, to: string, length: number, speedLimit: number): ConnectorPath {
  return { id, kind: 'connector', index: 0, node: 'n', from, to, turn: 'through', length, speedLimit, phase: null, stop: false, conflicts: [], yieldTo: [], next: [to] };
}

export function network(paths: CompiledPath[], points: CompiledPoint[] = [], nodes: CompiledNode[] = []): Network {
  return loadNetwork({
    format: 'flowstate-network',
    version: 2,
    scenario: 'fixture',
    layout: { edges: {}, nodes: {} },
    units: { length: 'm', speed: 'm/s', time: 's' },
    paths: paths.map((p, index) => ({ ...p, index })),
    nodes,
    points,
  });
}

/** A → C1 → B1 → C3 → D and A → C2 → B2 → C4 → D: two equal routes from A to D. */
export function diamond(points: CompiledPoint[] = []): Network {
  return network([
    lane('A', 100, 15, ['C1', 'C2']),
    conn('C1', 'A', 'B1', 10, 15),
    conn('C2', 'A', 'B2', 10, 15),
    lane('B1', 100, 15, ['C3']),
    lane('B2', 100, 15, ['C4']),
    conn('C3', 'B1', 'D', 10, 15),
    conn('C4', 'B2', 'D', 10, 15),
    lane('D', 100, 15, []),
  ], points);
}

export function preset(overrides: Partial<Preset>): Preset {
  return {
    format: 'flowstate-preset',
    version: 1,
    id: 'test',
    label: 'Test',
    durationSec: 600,
    seed: 1,
    lighting: 'morning',
    warmup: { realSeconds: 0, playbackSpeed: 1 },
    spawnRate: { unit: 'vehiclesPerMinute', curve: [[0, 20]] },
    trips: [{ share: 1, from: ['edgeSpawn'], to: ['edgeSink'] }],
    parking: { initialOccupancy: 0 },
    ...overrides,
  };
}

/**
 * A T-junction with a stop sign on the side street (a `yield` node):
 * major M1 → Cmaj → M2 (no stop), minor m1 → Cmin → M2 (stop, then yield to Cmaj).
 */
export function yieldJunction(): Network {
  const cmaj = { ...conn('Cmaj', 'M1', 'M2', 20, 15), conflicts: [{ path: 'Cmin', type: 'merge' as const }] };
  const cmin = { ...conn('Cmin', 'm1', 'M2', 20, 6.7), turn: 'right' as const, stop: true, yieldTo: ['Cmaj'], conflicts: [{ path: 'Cmaj', type: 'merge' as const }] };
  return network(
    [lane('M1', 150, 15, ['Cmaj']), lane('m1', 100, 10, ['Cmin']), cmaj, cmin, lane('M2', 150, 15, [])],
    [
      { id: 'major', type: 'edgeSpawn', weight: 1, access: [{ path: 'M1', s: 0 }] },
      { id: 'minor', type: 'edgeSpawn', weight: 1, access: [{ path: 'm1', s: 0 }] },
      { id: 'out', type: 'edgeSink', weight: 1, access: [{ path: 'M2', s: 150 }] },
    ],
    [{ id: 'n', control: 'yield', phases: null, inPaths: ['M1', 'm1'], connectors: ['Cmaj', 'Cmin'] }],
  );
}

const ARMS = ['S', 'E', 'N', 'W'] as const;

/** Spawn on every approach lane, sink at the end of every departure lane. */
function armPoints(): CompiledPoint[] {
  return ARMS.flatMap((a) => [
    { id: `from${a}`, type: 'edgeSpawn' as const, weight: 1, access: [{ path: `in${a}`, s: 0 }] },
    { id: `to${a}`, type: 'edgeSink' as const, weight: 1, access: [{ path: `out${a}`, s: 150 }] },
  ]);
}

/**
 * A one-lane 4-way roundabout in the PRD §7.4 rule 10 format (radius 15 m).
 * Going counterclockwise, each arm has an exit point then an entry point, so the
 * ring has 8 sections: R{2k} (arm k's exit → its entry, 6 m) and R{2k+1} (arm
 * k's entry → the next arm's exit, about 17.6 m). Arms in ring order S, E, N, W.
 *  - Ring sections ending at an exit point list [next section, exit] in `next`.
 *  - Entry E{a}: in{a} → R{2k+1}, yields to (and merges with) R{2k}.
 *  - Exit X{a}: R{2k-1} → out{a}.
 */
export function roundabout(): Network {
  const ring = (i: number) => `R${(i + 8) % 8}`;
  const long = (2 * Math.PI * 15) / 4 - 6;
  const paths: CompiledPath[] = [];
  ARMS.forEach((a, k) => {
    paths.push(lane(`in${a}`, 150, 13.4, [`E${a}`]), lane(`out${a}`, 150, 13.4, []));
    // R2k: arm a's exit point → its entry point.
    paths.push({ ...conn(ring(2 * k), ring(2 * k - 1), ring(2 * k + 1), 6, 6.7), node: 'rb', conflicts: [{ path: `E${a}`, type: 'merge' }] });
    // R2k+1: entry point → the next arm's exit point, where the next arm's exit leaves.
    const nextArm = ARMS[(k + 1) % 4]!;
    paths.push({ ...conn(ring(2 * k + 1), ring(2 * k), ring(2 * k + 2), long, 6.7), node: 'rb', next: [ring(2 * k + 2), `X${nextArm}`] });
    paths.push({ ...conn(`E${a}`, `in${a}`, ring(2 * k + 1), 12, 6.7), node: 'rb', turn: 'right', yieldTo: [ring(2 * k)], conflicts: [{ path: ring(2 * k), type: 'merge' }] });
    paths.push({ ...conn(`X${a}`, ring(2 * k - 1), `out${a}`, 12, 6.7), node: 'rb', turn: 'right' });
  });
  return network(paths, armPoints(), [
    { id: 'rb', control: 'roundabout', phases: null, inPaths: ARMS.map((a) => `in${a}`), connectors: paths.filter((p) => p.kind === 'connector').map((p) => p.id) },
  ]);
}

/**
 * The same 4-way junction as an all-way stop: a connector from every approach to
 * every other arm, each conflicting with every connector from another approach.
 */
export function allStopCross(): Network {
  const paths: CompiledPath[] = [];
  const ids = (from: string) => ARMS.filter((b) => b !== from).map((b) => `C${from}${b}`);
  for (const a of ARMS) paths.push(lane(`in${a}`, 150, 13.4, ids(a)), lane(`out${a}`, 150, 13.4, []));
  for (const a of ARMS) {
    for (const b of ARMS) {
      if (a === b) continue;
      const conflicts = ARMS.filter((x) => x !== a).flatMap((x) => ids(x).map((id) => ({ path: id, type: (id.endsWith(b) ? 'merge' : 'cross') as 'merge' | 'cross' })));
      paths.push({ ...conn(`C${a}${b}`, `in${a}`, `out${b}`, 20, 6.7), node: 'as', stop: true, conflicts });
    }
  }
  return network(paths, armPoints(), [
    { id: 'as', control: 'allStop', phases: null, inPaths: ARMS.map((a) => `in${a}`), connectors: paths.filter((p) => p.kind === 'connector').map((p) => p.id) },
  ]);
}

/**
 * Two signal-free junctions separated by a `middle` lane of `middleLength`
 * metres: spawn → `in` → C1 → `middle` → C2 → `out` → sink.
 *
 * Downtown Dallas is full of blocks a few metres long, and a lane shorter
 * than one vehicle plus its minimum gap can never satisfy "don't block the
 * box" — which deadlocked the whole map until `hasRoom` learned to let one
 * vehicle overhang. `middleLength` is what that turns on.
 */
export function shortBlock(middleLength: number): Network {
  return network(
    [
      lane('in', 120, 12, ['C1']),
      conn('C1', 'in', 'middle', 8, 10),
      lane('middle', middleLength, 12, ['C2']),
      conn('C2', 'middle', 'out', 8, 10),
      lane('out', 120, 12, []),
    ],
    [
      { id: 'src', type: 'edgeSpawn', weight: 1, access: [{ path: 'in', s: 0 }] },
      { id: 'dst', type: 'edgeSink', weight: 1, access: [{ path: 'out', s: 120 }] },
    ],
    [
      { id: 'n1', control: 'none', phases: null, inPaths: ['in'], connectors: ['C1'] },
      { id: 'n2', control: 'none', phases: null, inPaths: ['middle'], connectors: ['C2'] },
    ],
  );
}
