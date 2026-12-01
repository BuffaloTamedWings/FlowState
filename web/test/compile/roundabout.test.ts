/**
 * Rule 10 (PRD §7.4): the roundabout ring, built by `web/src/compile/roundabout.ts`.
 * On the test grid, every one of `n01`, `n02`, `n11`, `n22` is a 4-arm
 * intersection with `radius: 16` and one approach + one departure lane per
 * arm, so selecting the roundabout there must yield exactly 8 stations, 8
 * ring sections, 4 entries and 4 exits (see the sanity check in the rule 10
 * task notes). Covers shape, ring closure, `next` wiring, per-field values,
 * geometry, engine agreement (`loadNetwork`/`validateNetwork`), an actual
 * run through `EngineClient` that proves traffic circulates, and determinism.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

// These run the real sim in a worker/engine; under the parallel full suite 5 s is too tight.
vi.setConfig({ testTimeout: 30_000 });

import { loadNetwork } from '@engine/network.js';
import type { CompiledNetwork, ConnectorPath } from '@shared/network.js';
import { isConnectorPath, isLanePath } from '@shared/network.js';
import type { Preset } from '@shared/preset.js';
import type { Scenario } from '@shared/scenario.js';

import { compileScenario } from '@web/compile/index.js';
import { validateNetwork } from '@web/compile/validate.js';
import { EngineClient, type TickFrame } from '@web/sim/engineClient.js';
import { LayoutState } from '@web/ui/layoutState.js';

import { FakeHostTransport } from '../support/fakeHostTransport.js';

const dataDir = resolve(import.meta.dirname, '../../../data');

function readJson<T>(relPath: string): T {
  return JSON.parse(readFileSync(resolve(dataDir, relPath), 'utf8')) as T;
}

function loadScenario(): Scenario {
  return readJson<Scenario>('scenarios/test-grid.scenario.json');
}

const morning = (): Preset => readJson<Preset>('presets/morning.json');
const SEED = 20261201;

const ROUNDABOUT_NODE_IDS = ['n01', 'n02', 'n11', 'n22'];

/** Compiles the test grid with `nodeId`'s roundabout option selected. */
function compileWithRoundabout(nodeId: string): CompiledNetwork {
  const state = new LayoutState(loadScenario());
  const node = state.scenario.nodes.find((n) => n.id === nodeId);
  if (!node) throw new Error(`no node ${nodeId}`);
  const roundabout = node.options.find((o) => o.control === 'roundabout');
  if (!roundabout) throw new Error(`node ${nodeId} has no roundabout option`);
  state.selectNodeOption(nodeId, roundabout.id);
  return compileScenario(state.scenario);
}

function connectorsAt(network: CompiledNetwork, nodeId: string): ConnectorPath[] {
  return network.paths.filter(isConnectorPath).filter((c) => c.node === nodeId);
}

function isRingSection(c: ConnectorPath): boolean {
  return c.from.startsWith('C/') && c.to.startsWith('C/');
}
function isEntry(c: ConnectorPath): boolean {
  return c.from.startsWith('L/') && c.to.startsWith('C/');
}
function isExit(c: ConnectorPath): boolean {
  return c.from.startsWith('C/') && c.to.startsWith('L/');
}

describe('roundabout (rule 10) on n01', () => {
  const network = compileWithRoundabout('n01');
  const cs = connectorsAt(network, 'n01');
  const sections = cs.filter(isRingSection);
  const entries = cs.filter(isEntry);
  const exits = cs.filter(isExit);

  it('yields 8 ring sections, 4 entries and 4 exits (4-arm, 1 lane per arm, sanity check)', () => {
    expect(sections).toHaveLength(8);
    expect(entries).toHaveLength(4);
    expect(exits).toHaveLength(4);
    expect(cs).toHaveLength(16);
  });

  it('ids match the PRD spelling exactly', () => {
    const nodePrefix = 'C/n01/';
    for (const s of sections) {
      expect(s.id).toMatch(/^C\/n01\/ring\/\d+$/);
    }
    for (const e of entries) {
      expect(e.id).toMatch(/^C\/n01\/.+>ring\/\d+$/);
      // lane drops its L/ prefix; the ring section drops its C/n01/ prefix.
      expect(e.id).toBe(`${nodePrefix}${e.from.slice(2)}>${e.to.slice(nodePrefix.length)}`);
    }
    for (const e of exits) {
      expect(e.id).toMatch(/^C\/n01\/ring\/\d+>.+$/);
      expect(e.id).toBe(`${nodePrefix}${e.from.slice(nodePrefix.length)}>${e.to.slice(2)}`);
    }
  });

  it('ring closure: arc lengths sum to 2*pi*16 within 0.1 m, and to-links visit all 8 sections cyclically', () => {
    const totalLength = sections.reduce((sum, s) => sum + s.length, 0);
    expect(Math.abs(totalLength - 2 * Math.PI * 16)).toBeLessThan(0.1);

    const byId = new Map(sections.map((s) => [s.id, s]));
    const start = sections[0];
    if (!start) throw new Error('no sections');
    const visited = new Set<string>();
    let cur: ConnectorPath = start;
    for (let i = 0; i < 8; i++) {
      expect(visited.has(cur.id)).toBe(false);
      visited.add(cur.id);
      const next = byId.get(cur.to);
      if (!next) throw new Error(`section ${cur.id} -> ${cur.to} not a ring section`);
      cur = next;
    }
    expect(cur.id).toBe(start.id);
    expect(visited.size).toBe(8);
  });

  it("next wiring: every section's next[0] is the next section, remaining entries are exactly its exits", () => {
    const byId = new Map(cs.map((c) => [c.id, c]));
    for (const s of sections) {
      expect(s.next.length).toBeGreaterThanOrEqual(1);
      expect(s.next[0]).toBe(s.to);
      const rest = s.next.slice(1);
      const expectedExits = exits.filter((e) => e.from === s.id).map((e) => e.id);
      expect([...rest].sort()).toEqual([...expectedExits].sort());
    }
    for (const e of entries) expect(e.next).toEqual([e.to]);
    for (const e of exits) expect(e.next).toEqual([e.to]);
    void byId;
  });

  it('fields: ring sections are through/null-phase/no-stop/no-yield/no-conflict', () => {
    for (const s of sections) {
      expect(s.turn).toBe('through');
      expect(s.phase).toBeNull();
      expect(s.stop).toBe(false);
      expect(s.yieldTo).toEqual([]);
      expect(s.conflicts).toEqual([]);
    }
  });

  it("fields: each entry yields to exactly its one upstream section, and carries a merge conflict with it", () => {
    const byId = new Map(cs.map((c) => [c.id, c]));
    for (const e of entries) {
      expect(e.turn).toBe('right');
      expect(e.phase).toBeNull();
      expect(e.stop).toBe(false);
      expect(e.yieldTo).toHaveLength(1);
      const upstreamId = e.yieldTo[0];
      expect(upstreamId).toBeDefined();
      if (!upstreamId) continue;
      const upstream = byId.get(upstreamId);
      expect(upstream && isRingSection(upstream)).toBe(true);
      expect(e.conflicts).toEqual([{ path: upstreamId, type: 'merge' }]);
    }
  });

  it('fields: each exit is unconditional (no stop, no yield, no conflict)', () => {
    for (const e of exits) {
      expect(e.turn).toBe('right');
      expect(e.phase).toBeNull();
      expect(e.stop).toBe(false);
      expect(e.yieldTo).toEqual([]);
      expect(e.conflicts).toEqual([]);
    }
  });

  it('geometry is on the arc: every point of every ring section debugPolyline is 16 m from the node center', () => {
    const node = loadScenario().nodes.find((n) => n.id === 'n01');
    if (!node) throw new Error('no n01');
    for (const s of sections) {
      expect(s.debugPolyline, s.id).toBeDefined();
      for (const [x, y] of s.debugPolyline ?? []) {
        const d = Math.hypot(x - node.x, y - node.y);
        expect(Math.abs(d - 16)).toBeLessThan(0.05);
      }
    }
  });

  it('the node: control roundabout, phases null, connectors list every section/entry/exit, inPaths only approach lanes', () => {
    const node = network.nodes.find((n) => n.id === 'n01');
    expect(node).toBeDefined();
    if (!node) return;
    expect(node.control).toBe('roundabout');
    expect(node.phases).toBeNull();
    expect([...node.connectors].sort()).toEqual([...cs.map((c) => c.id)].sort());
    const lanesById = new Map(network.paths.filter(isLanePath).map((l) => [l.id, l]));
    for (const id of node.inPaths) expect(lanesById.has(id)).toBe(true);
    expect([...node.inPaths].sort()).toEqual([...entries.map((e) => e.from)].sort());
  });

  it('engine agreement: loadNetwork accepts it clean, and validateNetwork reports zero errors', () => {
    expect(() => loadNetwork(network)).not.toThrow();
    const problems = validateNetwork(network).filter((p) => p.severity === 'error');
    expect(problems).toEqual([]);
  });

  it('it actually runs: traffic circulates on the ring over 60 sim seconds (morning preset, seed 20261201)', async () => {
    const transport = new FakeHostTransport();
    const errors: string[] = [];
    const ticks: TickFrame[] = [];
    const client = new EngineClient({
      transport,
      onError: (m) => errors.push(m),
      onTick: (f) => ticks.push(f),
    });

    await client.load(network, morning(), SEED);
    client.run();
    transport.advance(60_000);

    expect(errors, `engine errors: ${errors.join('; ')}`).toEqual([]);
    expect(ticks.length).toBeGreaterThan(0);
    const latest = client.latestTick();
    expect(latest).not.toBeNull();
    expect(latest!.cars.size).toBeGreaterThan(0);

    const ringIndices = new Set(sections.map((s) => s.index));
    let sawRingTraffic = false;
    for (const frame of ticks) {
      for (const [, car] of frame.cars) {
        if (ringIndices.has(car.pathIndex)) {
          sawRingTraffic = true;
          break;
        }
      }
      if (sawRingTraffic) break;
    }
    expect(sawRingTraffic, 'expected at least one car observed on a ring-section path index').toBe(true);
  });
});

describe('roundabout (rule 10): all four roundabout-capable nodes', () => {
  for (const nodeId of ROUNDABOUT_NODE_IDS) {
    it(`${nodeId}: compiles, validates clean, and loads into the engine`, () => {
      const network = compileWithRoundabout(nodeId);
      const problems = validateNetwork(network).filter((p) => p.severity === 'error');
      expect(problems).toEqual([]);
      expect(() => loadNetwork(network)).not.toThrow();
      const node = network.nodes.find((n) => n.id === nodeId);
      expect(node?.control).toBe('roundabout');
    });
  }
});

describe('roundabout (rule 10): determinism', () => {
  it('compiling the same roundabout layout twice gives byte-identical JSON', () => {
    const a = compileWithRoundabout('n01');
    const b = compileWithRoundabout('n01');
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});
