/**
 * Phase D finding: `signalProtectedLeft` was offered at three test-grid nodes
 * (`n00`, `n10`, `n20`) that have no left-turn movement, where it compiles to
 * phases identical to plain `signal` and the simulation comes out
 * bit-identical. These tests pin both halves: that `nodesWithLeftTurns`
 * identifies those nodes, and that the panel then greys the option out.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

import type { Scenario } from '@shared/scenario.js';
import { compileScenario } from '@web/compile/index.js';
import { nodesWithLeftTurns } from '@web/ui/leftTurns.js';
import { nodeOptionsFor } from '@web/ui/options.js';

const scenario = JSON.parse(
  readFileSync('data/scenarios/test-grid.scenario.json', 'utf8'),
) as Scenario;

/** Nodes measured to have no left turn, so a protected left cannot change anything. */
const NO_LEFT_NODES = ['n00', 'n10', 'n20'];

describe('nodesWithLeftTurns', () => {
  it('excludes exactly the nodes whose connectors are all through/right', () => {
    const withLeft = nodesWithLeftTurns(scenario);
    const compiled = compileScenario(scenario);

    for (const node of compiled.nodes) {
      const turns = compiled.paths.filter(
        (p) => p.kind === 'connector' && (p as { node: string }).node === node.id,
      ) as Array<{ turn: string }>;
      // A roundabout's ring sections are all `through`, so the compile of the
      // scenario as-selected says nothing about its lefts; `nodesWithLeftTurns`
      // probes a non-roundabout option instead and is allowed to disagree here.
      if (node.control === 'roundabout') continue;
      expect(withLeft.has(node.id), `${node.id} (turns: ${turns.map((t) => t.turn).join(',')})`).toBe(
        turns.some((t) => t.turn === 'left'),
      );
    }
  });

  it('finds no left turn at the three measured nodes, and lefts elsewhere', () => {
    const withLeft = nodesWithLeftTurns(scenario);
    for (const id of NO_LEFT_NODES) expect(withLeft.has(id), id).toBe(false);
    for (const id of ['n02', 'n11', 'n12', 'n21']) expect(withLeft.has(id), id).toBe(true);
  });

  it('still reports lefts at a node currently set to roundabout', () => {
    // Guards the roundabout swap-out: without it, selecting a roundabout would
    // hide protected-left on that node for the rest of the session.
    const rb = scenario.nodes.find((n) => n.options.some((o) => o.control === 'roundabout'));
    expect(rb).toBeDefined();
    const flipped: Scenario = {
      ...scenario,
      nodes: scenario.nodes.map((n) =>
        n.id === rb!.id ? { ...n, selected: n.options.find((o) => o.control === 'roundabout')!.id } : n,
      ),
    };
    expect(nodesWithLeftTurns(flipped).has(rb!.id)).toBe(true);
  });
});

describe('nodeOptionsFor with leftTurnNodeIds', () => {
  it('greys out protected left where there is no left to protect', () => {
    const withLeft = nodesWithLeftTurns(scenario);
    for (const id of NO_LEFT_NODES) {
      const node = scenario.nodes.find((n) => n.id === id)!;
      const offered = nodeOptionsFor(node, withLeft).filter(
        (o) => node.options.find((x) => x.id === o.id)!.control === 'signalProtectedLeft',
      );
      expect(offered.length, `${id} should offer the option at all`).toBeGreaterThan(0);
      for (const o of offered) {
        expect(o.available, `${id}/${o.id}`).toBe(false);
        expect(o.reason).toBe('No left turns here');
      }
    }
  });

  it('leaves protected left selectable where lefts exist', () => {
    const withLeft = nodesWithLeftTurns(scenario);
    for (const id of ['n02', 'n12', 'n21']) {
      const node = scenario.nodes.find((n) => n.id === id)!;
      for (const o of nodeOptionsFor(node, withLeft)) {
        if (node.options.find((x) => x.id === o.id)!.control !== 'signalProtectedLeft') continue;
        expect(o.available, `${id}/${o.id}`).toBe(node.locked === false);
      }
    }
  });

  it('omitting the set changes nothing (back-compatible call)', () => {
    for (const node of scenario.nodes) {
      const before = nodeOptionsFor(node);
      expect(before.every((o) => o.available === !node.locked)).toBe(true);
    }
  });
});
