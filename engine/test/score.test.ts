/**
 * Scoring (PRD §9.2): the math, and that scores react to real edits on the test
 * grid the way total delay does (the added-lane trap scores below 50, good
 * edits above).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

// Full multi-minute simulations: allow more than Vitest's 5 s default when the whole suite runs in parallel.
vi.setConfig({ testTimeout: 120_000 });
import type { EngineToUI, MetricsMessage, RunSummary } from '@shared/messages.js';
import type { Scenario } from '@shared/scenario.js';
import { compileScenario } from '@web/compile/index.js';
import { drainIO } from './drainIO.js';
import { EngineHost } from '../src/host.js';
import { levelOfService } from '../src/metrics.js';
import { loadNetwork, type Network } from '../src/network.js';
import { compare, NODE_DELAY_FLOOR_SEC, scoreNodes, scoreRuns, summarize } from '../src/score.js';
import { Sim } from '../src/sim.js';
import { readGridRaw, readPreset } from './fixtures.js';

const summary = (over: Partial<RunSummary> = {}): RunSummary => ({
  totalDelayVehHours: 10, tripsFinished: 400, meanTti: 1.5, meanStoppedSecPerTrip: 30, losShareDOrBetter: 0.8,
  worstLos: 'E', gridlockRemovals: 0, parkingFailed: 0, carsWaitingToEnter: 0, ...over,
});

describe('the scoring math', () => {
  it('scores 50 everywhere when the layout performs the same as the baseline', () => {
    const s = scoreRuns(summary(), summary());
    expect(Object.values(s.parts)).toEqual([50, 50, 50, 50, 50, 50]);
    expect([s.efficiency, s.happiness, s.overall]).toEqual([50, 50, 50]);
  });

  it('half as bad scores 100, twice as bad scores 0, and it clamps beyond that', () => {
    expect(compare(5, 10, 0, true)).toBeCloseTo(100, 9);
    expect(compare(20, 10, 0, true)).toBeCloseTo(0, 9);
    expect(compare(1, 10, 0, true)).toBe(100);
    expect(compare(100, 10, 0, true)).toBe(0);
    expect(compare(800, 400, 0, false)).toBeCloseTo(100, 9); // higher is better
  });

  it('near-zero measures barely move the score (no gridlock vs one removal is not "infinitely worse")', () => {
    const s = scoreRuns(summary({ gridlockRemovals: 1 }), summary());
    expect(s.parts.penalties).toBeGreaterThan(20);
    expect(s.parts.penalties).toBeLessThan(50);
    expect(scoreRuns(summary({ gridlockRemovals: 0 }), summary({ gridlockRemovals: 0 })).parts.penalties).toBe(50);
  });

  it('per junction: half the delay scores 100, double scores 0 (after the floor)', () => {
    const f = NODE_DELAY_FLOOR_SEC;
    expect(compare(10 - f / 2, 20, f, true)).toBeCloseTo(100, 9); // (10-1+2) vs (20+2) = 11 vs 22
    expect(compare(42, 20, f, true)).toBeCloseTo(0, 9); // 44 vs 22
  });

  it('without a baseline every part is 50 and there is nothing to compare', () => {
    const s = scoreRuns(summary({ totalDelayVehHours: 99 }), null);
    expect(s.overall).toBe(50);
    expect(s.baseline).toBeNull();
  });

  it('is only ready once both runs have finished enough trips', () => {
    expect(scoreRuns(summary({ tripsFinished: 5 }), summary()).ready).toBe(false);
    expect(scoreRuns(summary(), summary({ tripsFinished: 5 })).ready).toBe(false);
    expect(scoreRuns(summary(), summary()).ready).toBe(true);
  });
});

describe('scores react to edits on the test grid (tuned morning, 30 min, seeds 1-3)', () => {
  const scenario = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../data/scenarios/test-grid.scenario.json'), 'utf8')) as Scenario;
  const baseNet = loadNetwork(compileScenario(scenario));
  const morning = readPreset('morning');
  const withNode = (node: string, control: string) => {
    const s = structuredClone(scenario);
    const n = s.nodes.find((x) => x.id === node)!;
    n.selected = n.options.find((o) => o.control === control)!.id;
    return loadNetwork(compileScenario(s));
  };
  const withEdge = (edge: string, kind: string) => {
    const s = structuredClone(scenario);
    const e = s.edges.find((x) => x.id === edge)!;
    e.selected = e.options.find((o) => o.kind === kind)!.id;
    return loadNetwork(compileScenario(s));
  };
  // One (edited, baseline) pair per (layout, seed), stepped in lockstep once and shared by the
  // overall-score tests and the per-junction tests (runs are deterministic, so sharing is exact).
  const pairCache = new Map<string, { overall: ReturnType<typeof scoreRuns>; nodes: ReturnType<typeof scoreNodes> }>();
  const pair = (key: string, net: Network, seed: number) => {
    const k = `${key}/${seed}`;
    let r = pairCache.get(k);
    if (!r) {
      const a = new Sim(net, morning, seed);
      const b = new Sim(baseNet, morning, seed);
      for (let i = 0; i < 18000; i++) { a.step(); b.step(); }
      r = { overall: scoreRuns(summarize(a), summarize(b)), nodes: scoreNodes(a, b) };
      pairCache.set(k, r);
    }
    return r;
  };
  const scores = (key: string, net: Network, seed: number) => pair(key, net, seed).overall;
  const nodeScores = (key: string, net: Network, seed: number) => pair(key, net, seed).nodes;

  it('the unedited layout scores exactly 50', () => {
    const s = scores('same', loadNetwork(compileScenario(scenario)), 1);
    expect([s.efficiency, s.happiness, s.overall]).toEqual([50, 50, 50]);
  });

  it('the added-lane trap (protected left at n02) scores below 45 in every seed', () => {
    const net = withNode('n02', 'signalProtectedLeft');
    for (const seed of [1, 2, 3]) expect(scores('n02-protectedLeft', net, seed).overall, `seed ${seed}`).toBeLessThan(45);
  });

  it('a left-turn lane on 1st Ave (e1b) scores above 55 in every seed', () => {
    const net = withEdge('e1b', 'leftTurnLane');
    for (const seed of [1, 2, 3]) expect(scores('e1b-leftTurnLane', net, seed).efficiency, `seed ${seed}`).toBeGreaterThan(55);
  });

  it('a roundabout at n01 scores above 60 in every seed', () => {
    const net = withNode('n01', 'roundabout');
    for (const seed of [1, 2, 3]) expect(scores('n01-roundabout', net, seed).efficiency, `seed ${seed}`).toBeGreaterThan(60);
  });

  it('per junction: the same layout scores 50 at every node, and uncontrolled nodes are left out', () => {
    const ns = nodeScores('same', loadNetwork(compileScenario(scenario)), 1);
    expect(Object.keys(ns).length).toBeGreaterThan(0);
    for (const n of Object.values(ns)) expect(n.score).toBe(50);
    for (const [id] of Object.entries(ns)) expect(baseNet.nodes.get(id)!.control).not.toBe('none');
    expect(ns['n11']!.ready).toBe(true);
  });

  it('per junction: the roundabout at n01 scores well above 50 at n01, graded on the stop-sign table', () => {
    for (const seed of [1, 2, 3]) {
      const n = nodeScores('n01-roundabout', withNode('n01', 'roundabout'), seed)['n01']!;
      expect(n.ready, `seed ${seed}`).toBe(true);
      expect(n.score, `seed ${seed}`).toBeGreaterThan(55);
      expect(n.edited.los).toBe(levelOfService(n.edited.avgControlDelaySec, 'roundabout'));
      expect(n.baseline.los).toBe(levelOfService(n.baseline.avgControlDelaySec, baseNet.nodes.get('n01')!.control));
    }
  });

  it('per junction: the protected-left trap scores below 50 at n02', () => {
    for (const seed of [1, 2, 3]) expect(nodeScores('n02-protectedLeft', withNode('n02', 'signalProtectedLeft'), seed)['n02']!.score, `seed ${seed}`).toBeLessThan(50);
  });
});

describe('the host runs the baseline and sends scores', () => {
  const posts: EngineToUI[] = [];
  const { io, drain } = drainIO((m) => { posts.push(m); });
  const metricsOf = () => posts.filter((m): m is MetricsMessage => m.type === 'metrics');

  it('with a baseline: steps both runs together and scores against it', () => {
    posts.length = 0;
    const host = new EngineHost(io);
    host.handle({ type: 'load', network: readGridRaw(), preset: readPreset('morning'), seed: 1, baseline: readGridRaw() });
    host.handle({ type: 'skip', simSeconds: 600 });
    drain();
    expect(host.baselineSim!.steps).toBe(host.current!.steps);
    const s = metricsOf().at(-1)!.metrics.scores!;
    expect(s.baseline).not.toBeNull();
    expect(s.ready).toBe(true);
    expect(s.overall).toBe(50); // same layout both sides
    expect(s.nodes).toBeDefined();
    expect(Object.keys(s.nodes!)).toContain('n11');
    expect(s.nodes!['n11']!.score).toBe(50);
  });

  it('without one: scores are present, 50, with no baseline', () => {
    posts.length = 0;
    const host = new EngineHost(io);
    host.handle({ type: 'load', network: readGridRaw(), preset: readPreset('morning'), seed: 1 });
    host.handle({ type: 'skip', simSeconds: 60 });
    drain();
    expect(host.baselineSim).toBeNull();
    const s = metricsOf().at(-1)!.metrics.scores!;
    expect(s.baseline).toBeNull();
    expect(s.overall).toBe(50);
    expect(s.ready).toBe(false); // nothing much has finished after a minute
    expect(s.nodes).toBeUndefined();
  });

  it('a broken baseline is reported as an error, not a crash', () => {
    posts.length = 0;
    const host = new EngineHost(io);
    host.handle({ type: 'load', network: readGridRaw(), preset: readPreset('morning'), seed: 1, baseline: { ...readGridRaw(), version: 1 as never } });
    const err = posts.find((m) => m.type === 'error');
    expect(err && err.type === 'error' && err.message).toMatch(/^baseline:/);
  });

  it('is deterministic: the same load gives the same scores', () => {
    const run = () => {
      posts.length = 0;
      const host = new EngineHost(io);
      host.handle({ type: 'load', network: readGridRaw(), preset: readPreset('morning'), seed: 3, baseline: readGridRaw() });
      host.handle({ type: 'skip', simSeconds: 300 });
    drain();
      return JSON.stringify(metricsOf().at(-1)!.metrics.scores);
    };
    expect(run()).toBe(run());
  });
});
