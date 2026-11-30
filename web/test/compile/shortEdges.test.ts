/**
 * A block shorter than its two node setbacks still has to compile into real
 * lanes. Downtown Dallas has 81 such edges out of 562 (15-20 m between
 * junctions is ordinary there), and before `fitSetbacks` the fixed 12 m
 * intersection setback trimmed every one of them to nothing.
 *
 * This is the wiring test for that clamp. `fitSetbacks.test.ts` pins the
 * function's arithmetic; nothing there proves `buildLanePaths` actually calls
 * it, and the test grid cannot prove it either -- every edge on it is long
 * enough that the clamp never fires. So the scenario below is hand-built
 * around one deliberately short block.
 */
import { describe, expect, it } from 'vitest';

import { isConnectorPath, isLanePath } from '@shared/network.js';
import type { Node, Scenario, Edge, NodeKind } from '@shared/scenario.js';

import { compileScenario } from '@web/compile/index.js';

function node(id: string, x: number, kind: NodeKind): Node {
  return {
    id,
    name: id,
    x,
    y: 0,
    z: 0,
    kind,
    branch: null,
    restrictions: [],
    options: [{ id: `${id}/c`, label: 'Signal', control: 'signal', params: {} }],
    selected: `${id}/c`,
    locked: kind !== 'intersection',
    osmIds: [],
    tags: {},
  };
}

function edge(id: string, from: string, to: string, x0: number, x1: number): Edge {
  return {
    id,
    name: id,
    from,
    to,
    roadClass: 'secondary',
    centerline: [
      [x0, 0],
      [x1, 0],
    ],
    elevation: null,
    speedLimit: 13.4,
    estimated: {},
    options: [
      {
        id: `${id}/c`,
        label: 'As built',
        kind: 'current',
        forward: [{ type: 'car' }],
        backward: [{ type: 'car' }],
      },
    ],
    selected: `${id}/c`,
    locked: false,
    osmWayIds: [],
    tags: {},
  };
}

/**
 * A straight two-way street: boundary, intersection, intersection, boundary.
 * `middle` metres separate the two intersections; the outer blocks are long.
 */
function straightStreet(middle: number): Scenario {
  const xs = [0, 100, 100 + middle, 200 + middle];
  return {
    format: 'flowstate-scenario',
    version: 1,
    meta: {
      id: 'short-edge',
      name: 'short edge',
      source: 'hand',
      units: { length: 'm', speed: 'm/s', time: 's' },
      origin: { lat: 0, lon: 0 },
      bounds: { minX: -10, minY: -10, maxX: xs[3]! + 10, maxY: 10 },
      attribution: 'test',
    },
    nodes: [
      node('nA', xs[0]!, 'boundary'),
      node('nB', xs[1]!, 'intersection'),
      node('nC', xs[2]!, 'intersection'),
      node('nD', xs[3]!, 'boundary'),
    ],
    edges: [
      edge('eAB', 'nA', 'nB', xs[0]!, xs[1]!),
      edge('eBC', 'nB', 'nC', xs[1]!, xs[2]!),
      edge('eCD', 'nC', 'nD', xs[2]!, xs[3]!),
    ],
    points: [],
    scenery: { freeways: [], buildings: [], parks: [] },
  };
}

describe('an edge shorter than its two node setbacks', () => {
  it('compiles to lanes with real length and real headings', () => {
    // 18 m between two 12 m intersection setbacks: 6 m short of even
    // breaking even.
    const net = compileScenario(straightStreet(18));
    const middle = net.paths.filter((p) => isLanePath(p) && p.edge === 'eBC');

    expect(middle).toHaveLength(2); // one lane each way
    for (const lane of middle) {
      expect(lane.length).toBeGreaterThan(0);
      // Two distinct endpoints, so `turnOf` has a heading to read.
      const pl = lane.debugPolyline ?? [];
      expect(pl.length).toBeGreaterThanOrEqual(2);
      expect(pl[0]).not.toEqual(pl[pl.length - 1]);
    }
  });

  it('wires the short block into both intersections instead of dead-ending it', () => {
    const net = compileScenario(straightStreet(18));
    const connectors = net.paths.filter(isConnectorPath);

    // Traffic can get onto the short block and back off it, in both
    // directions. These four movements are precisely what a zero-length lane
    // loses: its headings collapse, `turnOf` calls every movement a `uturn`,
    // and `buildConnectors` drops them all.
    for (const [from, to, at] of [
      ['L/eAB/f/0', 'L/eBC/f/0', 'nB'],
      ['L/eBC/f/0', 'L/eCD/f/0', 'nC'],
      ['L/eCD/b/0', 'L/eBC/b/0', 'nC'],
      ['L/eBC/b/0', 'L/eAB/b/0', 'nB'],
    ] as const) {
      expect(
        connectors.some((c) => c.from === from && c.to === to && c.node === at),
        `${from} -> ${to} at ${at}`,
      ).toBe(true);
    }
    // ...and every one of them is a `through`, not a mis-classified u-turn.
    for (const c of connectors) expect(c.turn).toBe('through');
  });

  it('still uses the full setback when the block is long enough', () => {
    // 40 m pays for 12 + 12 with room to spare, so the lane is 40 - 24 = 16 m.
    const net = compileScenario(straightStreet(40));
    const lane = net.paths.find((p) => isLanePath(p) && p.edge === 'eBC' && p.dir === 'f');
    expect(lane?.length).toBeCloseTo(16, 1);
  });
});
