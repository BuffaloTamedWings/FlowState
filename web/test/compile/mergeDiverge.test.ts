/**
 * A merge or diverge node where one of the main approaches is a **two-way**
 * street.
 *
 * `buildIntersection` has always refused to wire an edge back into itself;
 * `buildMergeDiverge` did not, and nothing noticed because every main
 * approach at the test grid's merge and diverge nodes is one-way. Downtown
 * Dallas has them with two-way main streets (North Akard at Woodall
 * Rodgers), where the omission connected an edge's forward lanes to its own
 * backward lanes -- a U-turn. `connectorCurve` on two nearly antiparallel
 * lane ends 10 m apart does not fail; it returns a 6.6 km arc, which is a
 * car driving 6.6 km through a junction.
 */
import { describe, expect, it } from 'vitest';

import { isConnectorPath } from '@shared/network.js';
import type { Edge, Node, Scenario } from '@shared/scenario.js';

import { compileScenario } from '@web/compile/index.js';
import { validateNetwork } from '@web/compile/validate.js';

function node(id: string, x: number, y: number, kind: Node['kind'], branch: Node['branch'] = null): Node {
  return {
    id,
    name: id,
    x,
    y,
    z: 0,
    kind,
    branch,
    restrictions: [],
    options: [{ id: `${id}/c`, label: 'none', control: 'none', params: {} }],
    selected: `${id}/c`,
    locked: kind !== 'intersection',
    osmIds: [],
    tags: {},
  };
}

function edge(
  id: string,
  from: string,
  to: string,
  a: [number, number],
  b: [number, number],
  forward: number,
  backward: number,
  roadClass: Edge['roadClass'] = 'secondary',
): Edge {
  return {
    id,
    name: id,
    from,
    to,
    roadClass,
    centerline: [a, b],
    elevation: null,
    speedLimit: 13.4,
    estimated: {},
    options: [
      {
        id: `${id}/c`,
        label: 'As built',
        kind: 'current',
        forward: Array.from({ length: forward }, () => ({ type: 'car' as const })),
        backward: Array.from({ length: backward }, () => ({ type: 'car' as const })),
      },
    ],
    selected: `${id}/c`,
    locked: roadClass === 'ramp',
    osmWayIds: [],
    tags: {},
  };
}

/** A two-way street running north, with an off-ramp peeling left at `nJ`. */
function divergeWithTwoWayMain(): Scenario {
  return {
    format: 'flowstate-scenario',
    version: 1,
    meta: {
      id: 'diverge-two-way',
      name: 'diverge two way',
      source: 'hand',
      units: { length: 'm', speed: 'm/s', time: 's' },
      origin: { lat: 0, lon: 0 },
      bounds: { minX: -300, minY: -300, maxX: 300, maxY: 300 },
      attribution: 'test',
    },
    nodes: [
      node('nS', 0, -200, 'boundary'),
      node('nJ', 0, 0, 'diverge', { edge: 'eRamp', side: 'left' }),
      node('nN', 0, 200, 'boundary'),
      node('nR', -150, 150, 'rampEnd'),
    ],
    edges: [
      edge('eIn', 'nS', 'nJ', [0, -200], [0, 0], 2, 2),
      edge('eOut', 'nJ', 'nN', [0, 0], [0, 200], 2, 2),
      edge('eRamp', 'nJ', 'nR', [0, 0], [-150, 150], 1, 0, 'ramp'),
    ],
    points: [],
    scenery: { buildings: [], parks: [], freeways: [] },
  };
}

describe('merge/diverge with a two-way main approach', () => {
  const net = compileScenario(divergeWithTwoWayMain());
  const connectors = net.paths.filter(isConnectorPath);

  it('never connects an edge to itself', () => {
    const selfWired = connectors.filter((c) => {
      const from = c.from.split('/')[1];
      const to = c.to.split('/')[1];
      return from === to;
    });
    expect(selfWired.map((c) => c.id)).toEqual([]);
  });

  it('keeps every connector a plausible length for the gap it spans', () => {
    for (const c of connectors) {
      // 24 m of node is the widest this fixture gets; the 6.6 km arc the bug
      // produced is three orders of magnitude outside any honest turn.
      expect(c.length, c.id).toBeLessThan(80);
    }
  });

  it('still wires the main street through and the ramp off it', () => {
    const ids = connectors.map((c) => c.id);
    expect(ids.some((id) => id.includes('eIn/f') && id.includes('eOut/f'))).toBe(true);
    expect(ids.some((id) => id.includes('eOut/b') && id.includes('eIn/b'))).toBe(true);
    expect(ids.some((id) => id.includes('>eRamp/f'))).toBe(true);
    expect(validateNetwork(net).filter((p) => p.severity === 'error')).toEqual([]);
  });
});
