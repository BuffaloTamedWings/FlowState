/**
 * Which nodes actually have a left-turn movement.
 *
 * `signalProtectedLeft` only differs from `signal` if there is a left turn to
 * protect: rule 8 (PRD §7.4) gives every left its own phase, and at a node
 * whose connectors are all `through`/`right` that produces phases identical to
 * plain `signal`. The compiled network still differs (the `control` string
 * changes), so the option looks live, but the simulation is bit-identical --
 * measured on `n00`, `n10` and `n20` of the test grid. Offering the button
 * there promises the player a change that cannot happen.
 *
 * Derived from a real `compileScenario` run rather than re-deriving turn
 * geometry here, so this can never disagree with the connectors the compile
 * actually builds. Roundabout nodes are forced to a non-roundabout option
 * first: a ring has no `left` connectors at all (every ring section is
 * `through`), which would otherwise hide the option on exactly the nodes most
 * likely to want it.
 */

import type { Scenario } from '@shared/scenario.js';
import type { ConnectorPath } from '@shared/network.js';

import { compileScenario } from '@web/compile/index.js';

export function nodesWithLeftTurns(scenario: Scenario): Set<string> {
  const probe: Scenario = {
    ...scenario,
    nodes: scenario.nodes.map((node) => {
      if (node.options.find((o) => o.id === node.selected)?.control !== 'roundabout') return node;
      const alt = node.options.find((o) => o.control !== 'roundabout');
      return alt ? { ...node, selected: alt.id } : node;
    }),
  };

  const withLeft = new Set<string>();
  for (const path of compileScenario(probe).paths) {
    if (path.kind !== 'connector') continue;
    const c = path as ConnectorPath;
    if (c.turn === 'left') withLeft.add(c.node);
  }
  return withLeft;
}
