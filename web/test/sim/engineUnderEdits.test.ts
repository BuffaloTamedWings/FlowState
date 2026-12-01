/**
 * `web/test/ui/editCompile.test.ts` already checks that every reachable edit
 * (every `available` option offered by `edgeOptionsFor` / `nodeOptionsFor` on
 * every unlocked element) produces a network the **front end's**
 * `validateNetwork` accepts. That proves the compile step is self-consistent,
 * but it never checks the other half of the seam: that the **engine's own**
 * loader (`loadNetwork` from `@engine/network.js`) accepts the exact same
 * networks, or that an edit -> Run -> edit -> Run cycle keeps path indices in
 * agreement between the two sides across a reload.
 *
 * That seam -- a `CompiledNetwork` handed from the front end's compile step to
 * the engine's loader, and the engine's reports of `(pathIndex, s, speed,
 * flags)` handed back -- is the *only* interface between the two halves of
 * the project (see CLAUDE.md "Architecture rules"). If the two sides ever
 * disagree about what a path index means after a re-compile, cars render on
 * the wrong road and nobody would know until the demo. This file is the
 * cross-side version of `editCompile.test.ts`, covering:
 *
 *   A. every reachable edit, loaded into the real engine, not just validated
 *      by the front end's own `validateNetwork`.
 *   B. multi-edit layouts (widen-everywhere, roadDiet-everywhere, a mix)
 *      surviving a real `EngineClient` + engine run, not just a `load`.
 *   C. the actual edit -> Run -> edit -> Run cycle: path indices from ticks
 *      and stats buffers staying inside the bounds of whichever network is
 *      currently loaded, before and after a layout change invalidates the
 *      old indices.
 *   D. determinism: revert-after-edit reproduces the original compile
 *      byte-for-byte, and two independent runs of the same network/preset/
 *      seed reproduce the same car states.
 *   E. skip/reset behaving sanely against a network produced by an edit.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

// These run the real sim in a worker/engine; under the parallel full suite 5 s is too tight.
vi.setConfig({ testTimeout: 30_000 });

import { loadNetwork } from '@engine/network.js';
import { STATS_STRIDE } from '@shared/messages.js';
import type { CompiledNetwork } from '@shared/network.js';
import type { Preset } from '@shared/preset.js';
import type { Scenario } from '@shared/scenario.js';

import { compileScenario } from '@web/compile/index.js';
import { EngineClient, type TickFrame } from '@web/sim/engineClient.js';
import { LayoutState } from '@web/ui/layoutState.js';
import { edgeOptionsFor, nodeOptionsFor } from '@web/ui/options.js';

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

// ---------------------------------------------------------------------------
// A. Every reachable edit loads into the real engine.
// ---------------------------------------------------------------------------

describe('every reachable edit loads into the real engine', () => {
  const base = loadScenario();
  const unlockedEdges = base.edges.filter((e) => !e.locked);
  const unlockedNodes = base.nodes.filter((n) => !n.locked);

  let edgeOptionsExercised = 0;
  let nodeOptionsExercised = 0;

  for (const edge of unlockedEdges) {
    const offered = edgeOptionsFor(edge).filter((o) => o.available);
    it(`edge ${edge.id}: every available option loads into the engine`, () => {
      expect(offered.length).toBeGreaterThan(0);
      for (const option of offered) {
        const state = new LayoutState(loadScenario());
        state.selectEdgeOption(edge.id, option.id);
        const network = compileScenario(state.scenario);
        expect(() => loadNetwork(network), `edge ${edge.id} option ${option.id} failed to load`).not.toThrow();
        edgeOptionsExercised++;
      }
    });
  }

  for (const node of unlockedNodes) {
    const offered = nodeOptionsFor(node).filter((o) => o.available);
    it(`node ${node.id}: every available option loads into the engine`, () => {
      expect(offered.length).toBeGreaterThan(0);
      for (const option of offered) {
        const state = new LayoutState(loadScenario());
        state.selectNodeOption(node.id, option.id);
        const network = compileScenario(state.scenario);
        expect(() => loadNetwork(network), `node ${node.id} option ${option.id} failed to load`).not.toThrow();
        nodeOptionsExercised++;
      }
    });
  }

  it('the sweep actually covered a non-trivial number of options, including at least one edge and one node option', () => {
    expect(edgeOptionsExercised + nodeOptionsExercised).toBeGreaterThan(10);
    expect(edgeOptionsExercised).toBeGreaterThan(0);
    expect(nodeOptionsExercised).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// B. Multi-edit combinations run without falling over.
// ---------------------------------------------------------------------------

function widenEverywhere(): Scenario {
  const state = new LayoutState(loadScenario());
  for (const edge of state.scenario.edges) {
    if (edge.locked) continue;
    const widen = edge.options.find((o) => o.kind === 'widen');
    if (widen) state.selectEdgeOption(edge.id, widen.id);
  }
  return state.scenario;
}

function roadDietEverywhere(): Scenario {
  const state = new LayoutState(loadScenario());
  for (const edge of state.scenario.edges) {
    if (edge.locked) continue;
    const diet = edge.options.find((o) => o.kind === 'roadDiet');
    if (diet) state.selectEdgeOption(edge.id, diet.id);
  }
  return state.scenario;
}

function alternatingMix(): Scenario {
  const state = new LayoutState(loadScenario());
  const unlocked = state.scenario.edges.filter((e) => !e.locked);
  unlocked.forEach((edge, i) => {
    const kind = i % 2 === 0 ? 'widen' : 'roadDiet';
    const option = edge.options.find((o) => o.kind === kind);
    if (option) state.selectEdgeOption(edge.id, option.id);
  });
  return state.scenario;
}

describe('multi-edit layouts run without falling over', () => {
  const layouts: Array<[string, () => Scenario]> = [
    ['widen everywhere', widenEverywhere],
    ['roadDiet everywhere', roadDietEverywhere],
    ['alternating widen/roadDiet', alternatingMix],
  ];

  for (const [name, build] of layouts) {
    it(`${name}: compiles, loads clean, and runs 60s with no engine errors and cars present`, async () => {
      const network = compileScenario(build());
      expect(() => loadNetwork(network)).not.toThrow();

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
    });
  }
});

// ---------------------------------------------------------------------------
// C. Edit -> Run -> edit -> Run keeps indices in agreement.
// ---------------------------------------------------------------------------

describe('edit -> Run -> edit -> Run keeps path indices in agreement', () => {
  function pickWidenEdge(base: Scenario) {
    const edge = base.edges.find((e) => !e.locked && e.options.some((o) => o.kind === 'widen'));
    if (!edge) throw new Error('no unlocked edge with a widen option in the test grid');
    return { edgeId: edge.id, optionId: edge.options.find((o) => o.kind === 'widen')!.id };
  }

  function assertFramesInBounds(frames: TickFrame[], network: CompiledNetwork, label: string) {
    for (const frame of frames) {
      for (const [vehicleId, car] of frame.cars) {
        expect(Number.isInteger(car.pathIndex), `${label}: vehicle ${vehicleId} pathIndex ${car.pathIndex} not an integer`).toBe(
          true,
        );
        expect(car.pathIndex, `${label}: vehicle ${vehicleId} pathIndex out of range`).toBeGreaterThanOrEqual(0);
        expect(car.pathIndex, `${label}: vehicle ${vehicleId} pathIndex out of range`).toBeLessThan(network.paths.length);
      }
    }
  }

  function assertStatsInBounds(stats: Array<{ simTime: number; buf: Float32Array }>, network: CompiledNetwork, label: string) {
    const expectedLength = network.paths.length * STATS_STRIDE;
    for (const s of stats) {
      expect(s.buf.length, `${label}: stats buffer length mismatch`).toBe(expectedLength);
    }
  }

  it('path indices and stats buffers agree with whichever network is currently loaded', async () => {
    const base = loadScenario();
    const networkA = compileScenario(base);

    const { edgeId, optionId } = pickWidenEdge(base);
    const stateB = new LayoutState(loadScenario());
    stateB.selectEdgeOption(edgeId, optionId);
    const networkB = compileScenario(stateB.scenario);

    expect(networkB.paths.length, 'widen edit must change the compiled path count, or this test proves nothing').not.toBe(
      networkA.paths.length,
    );

    expect(() => loadNetwork(networkA)).not.toThrow();
    expect(() => loadNetwork(networkB)).not.toThrow();

    const transport = new FakeHostTransport();
    const errors: string[] = [];
    const ticksA: TickFrame[] = [];
    const statsA: Array<{ simTime: number; buf: Float32Array }> = [];
    let phase: 'A' | 'B' = 'A';
    const ticksB: TickFrame[] = [];
    const statsB: Array<{ simTime: number; buf: Float32Array }> = [];

    const client = new EngineClient({
      transport,
      onError: (m) => errors.push(m),
      onTick: (f) => (phase === 'A' ? ticksA.push(f) : ticksB.push(f)),
      onStats: (simTime, buf) => (phase === 'A' ? statsA.push({ simTime, buf }) : statsB.push({ simTime, buf })),
    });

    await client.load(networkA, morning(), SEED);
    client.run();
    transport.advance(60_000);

    expect(ticksA.length).toBeGreaterThan(0);
    assertFramesInBounds(ticksA, networkA, 'run A');
    assertStatsInBounds(statsA, networkA, 'run A');

    client.pause();
    phase = 'B';

    await client.load(networkB, morning(), SEED);
    client.run();
    transport.advance(60_000);

    expect(errors, `engine errors: ${errors.join('; ')}`).toEqual([]);
    expect(ticksB.length).toBeGreaterThan(0);
    assertFramesInBounds(ticksB, networkB, 'run B');
    assertStatsInBounds(statsB, networkB, 'run B');
  });
});

// ---------------------------------------------------------------------------
// D. Determinism across an edit and back.
// ---------------------------------------------------------------------------

describe('determinism', () => {
  it('edit then revertAll compiles byte-identical to the original, untouched compile', () => {
    const base = loadScenario();
    const original = compileScenario(base);

    const state = new LayoutState(loadScenario());
    const widenEdge = state.scenario.edges.find((e) => !e.locked && e.options.some((o) => o.kind === 'widen'));
    if (widenEdge) state.selectEdgeOption(widenEdge.id, widenEdge.options.find((o) => o.kind === 'widen')!.id);
    const dietEdge = state.scenario.edges.find((e) => !e.locked && e.options.some((o) => o.kind === 'roadDiet'));
    if (dietEdge) state.selectEdgeOption(dietEdge.id, dietEdge.options.find((o) => o.kind === 'roadDiet')!.id);

    state.revertAll();
    const reverted = compileScenario(state.scenario);

    expect(JSON.stringify(reverted)).toBe(JSON.stringify(original));
  });

  it('two independent EngineClient runs of the same network/preset/seed produce identical final ticks', async () => {
    const network = compileScenario(loadScenario());

    async function runOnce(): Promise<TickFrame> {
      const transport = new FakeHostTransport();
      const client = new EngineClient({ transport });
      await client.load(network, morning(), SEED);
      client.run();
      transport.advance(30_000);
      const latest = client.latestTick();
      if (!latest) throw new Error('no tick arrived');
      return latest;
    }

    const first = await runOnce();
    const second = await runOnce();

    expect(first.simTime).toBe(second.simTime);
    expect(first.cars.size).toBe(second.cars.size);

    const sortedIds = [...first.cars.keys()].sort((a, b) => a - b);
    expect(sortedIds).toEqual([...second.cars.keys()].sort((a, b) => a - b));

    for (const id of sortedIds) {
      const a = first.cars.get(id)!;
      const b = second.cars.get(id)!;
      expect([a.pathIndex, a.s, a.speed, a.flags]).toEqual([b.pathIndex, b.s, b.speed, b.flags]);
    }
  });
});

// ---------------------------------------------------------------------------
// E. Skip and reset after an edit.
// ---------------------------------------------------------------------------

describe('skip and reset after an edit', () => {
  it('skip then reset against an edited network produces no errors and keeps indices in range', async () => {
    const base = loadScenario();
    const edge = base.edges.find((e) => !e.locked && e.options.some((o) => o.kind === 'widen'));
    if (!edge) throw new Error('no unlocked edge with a widen option in the test grid');
    const state = new LayoutState(loadScenario());
    state.selectEdgeOption(edge.id, edge.options.find((o) => o.kind === 'widen')!.id);
    const networkB = compileScenario(state.scenario);
    expect(() => loadNetwork(networkB)).not.toThrow();

    const transport = new FakeHostTransport();
    const errors: string[] = [];
    const ticks: TickFrame[] = [];
    const client = new EngineClient({
      transport,
      onError: (m) => errors.push(m),
      onTick: (f) => ticks.push(f),
    });

    await client.load(networkB, morning(), SEED);
    client.run(); // queued behind the warm-up skip
    transport.advance(10_000);

    // `skip` runs in slices on the host's timer and does not start the run
    // loop (see engine/src/host.ts EngineHost.skip); it posts tick/stats/metrics
    // when it finishes, so the fake clock has to advance a little.
    client.pause();
    ticks.length = 0;
    client.skip(120);
    transport.advance(200);
    expect(ticks.length).toBeGreaterThan(0);
    const afterSkip = client.latestTick();
    expect(afterSkip).not.toBeNull();
    for (const [, car] of afterSkip!.cars) {
      expect(car.pathIndex).toBeGreaterThanOrEqual(0);
      expect(car.pathIndex).toBeLessThan(networkB.paths.length);
    }

    client.reset();
    // reset re-`load`s synchronously (post -> EngineHost.handle -> load ->
    // 'ready' -> warm-up skip), which then finishes in slices.
    transport.advance(200);
    expect(errors, `engine errors: ${errors.join('; ')}`).toEqual([]);
    const afterReset = client.latestTick();
    expect(afterReset).not.toBeNull();
    for (const [, car] of afterReset!.cars) {
      expect(car.pathIndex).toBeGreaterThanOrEqual(0);
      expect(car.pathIndex).toBeLessThan(networkB.paths.length);
    }

    // Run again a little, just to be sure reset left the client in a usable state.
    client.run();
    transport.advance(5_000);
    expect(errors, `engine errors: ${errors.join('; ')}`).toEqual([]);
    const latest = client.latestTick();
    expect(latest).not.toBeNull();
    for (const [, car] of latest!.cars) {
      expect(car.pathIndex).toBeGreaterThanOrEqual(0);
      expect(car.pathIndex).toBeLessThan(networkB.paths.length);
    }
  });
});
