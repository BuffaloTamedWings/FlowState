/**
 * Two legs of a junction that meet at a fraction of a degree still have to
 * produce a roundabout, because the player is offered one.
 *
 * `buildRoundabout` groups approach and departure lanes into ring stations by
 * bearing, and that grouping used to need the bearings to be *exactly* equal
 * -- true on the test grid, where legs are 90 degrees apart. Downtown Dallas
 * has junctions whose legs differ by a couple of tenths of a degree, which at
 * a 16 m radius is an 8 cm ring section: the degeneracy guard refused it and
 * threw. A throw from `compileScenario` is worse than a bad option, because
 * the browser compiles on Run with whatever the player picked, so the Run
 * button simply died on those nodes.
 *
 * The fixture is the smallest thing that reproduces it: a two-way street
 * crossed by two side streets that leave at 90 and 90.2 degrees.
 */
import { describe, expect, it } from 'vitest';

import { isConnectorPath } from '@shared/network.js';
import type { Edge, Node, NodeControl, Scenario } from '@shared/scenario.js';

import { compileScenario } from '@web/compile/index.js';
import { validateNetwork } from '@web/compile/validate.js';

function node(id: string, x: number, y: number, control: NodeControl, radius?: number): Node {
  return {
    id,
    name: id,
    x,
    y,
    z: 0,
    kind: 'intersection',
    branch: null,
    restrictions: [],
    options: [
      {
        id: `${id}/c`,
        label: control,
        control,
        params: radius === undefined ? {} : { radius },
      },
    ],
    selected: `${id}/c`,
    locked: false,
    osmIds: [],
    tags: {},
  };
}

function edge(id: string, from: string, to: string, a: [number, number], b: [number, number]): Edge {
  return {
    id,
    name: id,
    from,
    to,
    roadClass: 'secondary',
    centerline: [a, b],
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

/** `splayDeg` apart: the two side streets leave n0 at 90 and 90 + splayDeg. */
function junction(splayDeg: number, radius = 16): Scenario {
  const r = 160;
  const rad = ((90 + splayDeg) * Math.PI) / 180;
  const far: [number, number] = [r * Math.cos(rad), r * Math.sin(rad)];
  return {
    format: 'flowstate-scenario',
    version: 1,
    meta: {
      id: 'near-bearings',
      name: 'near bearings',
      source: 'hand',
      units: { length: 'm', speed: 'm/s', time: 's' },
      origin: { lat: 0, lon: 0 },
      bounds: { minX: -200, minY: -200, maxX: 200, maxY: 200 },
      attribution: 'test',
    },
    nodes: [
      node('n0', 0, 0, 'roundabout', radius),
      node('nW', -r, 0, 'signal'),
      node('nE', r, 0, 'signal'),
      node('nN', 0, r, 'signal'),
      node('nS', far[0], far[1], 'signal'),
    ],
    edges: [
      edge('eW', 'nW', 'n0', [-r, 0], [0, 0]),
      edge('eE', 'n0', 'nE', [0, 0], [r, 0]),
      edge('eN', 'n0', 'nN', [0, 0], [0, r]),
      edge('eS', 'n0', 'nS', [0, 0], far),
    ],
    points: [],
    scenery: { buildings: [], parks: [], freeways: [] },
  };
}

/** A star of two-way legs at the given bearings, roundabout in the middle. */
function legs(bearingsDeg: number[], radius = 16): Scenario {
  const r = 160;
  const nodes: Node[] = [node('n0', 0, 0, 'roundabout', radius)];
  const edges: Edge[] = [];
  bearingsDeg.forEach((bd, i) => {
    const rad = (bd * Math.PI) / 180;
    const far: [number, number] = [r * Math.cos(rad), r * Math.sin(rad)];
    nodes.push(node(`n${i + 1}`, far[0], far[1], 'signal'));
    edges.push(edge(`e${i}`, 'n0', `n${i + 1}`, [0, 0], far));
  });
  return { ...junction(90), nodes, edges };
}

describe('roundabout with near-coincident approach bearings', () => {
  it('compiles instead of throwing when two legs are 0.2 degrees apart', () => {
    expect(() => compileScenario(junction(0.2))).not.toThrow();
  });

  it('merges the near-coincident legs into one ring station', () => {
    const splayed = compileScenario(junction(30));
    const together = compileScenario(junction(0.2));
    // A ring *section* runs connector-to-connector; an entry or exit has a
    // lane at one end (and an id that also mentions `ring`).
    const rings = (n: ReturnType<typeof compileScenario>): number =>
      n.paths
        .filter(isConnectorPath)
        .filter((c) => c.from.startsWith('C/') && c.to.startsWith('C/')).length;
    // Four two-way legs put eight lane ends on the ring, so eight stations
    // and eight sections when the legs are spread out. The two legs that
    // nearly coincide contribute two near-coincident *pairs* -- their entries
    // land together and so do their exits -- so two stations merge away.
    expect(rings(splayed)).toBe(8);
    expect(rings(together)).toBe(6);
  });

  it('still produces a valid network', () => {
    const problems = validateNetwork(compileScenario(junction(0.2)));
    expect(problems.filter((p) => p.severity === 'error')).toEqual([]);
  });

  it('handles the same closeness across the 0/360 wrap', () => {
    // The gap the sorted scan cannot see: between the *last* station and the
    // first. Two legs splayed 4 degrees either side of east put one lane end
    // just below 360 degrees and another just above 0, 0.4 degrees apart --
    // which is a 10 cm ring section, and threw until the wrap gap was folded
    // in too. (Found by sweeping the splay with that fold removed.)
    const net = compileScenario(legs([4, -4, 120]));
    expect(validateNetwork(net).filter((p) => p.severity === 'error')).toEqual([]);
  });
});
