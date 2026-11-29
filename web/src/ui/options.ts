/**
 * Turns an `Edge`/`Node`'s option catalog into what the panel can offer the
 * player: every option, plus whether it is actually safe to select right
 * now. Pure — no DOM. `compileScenario` is the real safety net (see
 * `web/test/ui/editCompile.test.ts`); this module exists so the UI never
 * shows a button that would blow up Run.
 */

import type { Edge, Node } from '@shared/scenario.js';

export interface OfferedOption {
  id: string;
  label: string;
  available: boolean;
  reason?: string;
}

const LOCKED_REASON = 'Locked';
/** Shown when `signalProtectedLeft` is offered at a node with no left turn to protect (see `leftTurns.ts`). */
const NO_LEFTS_REASON = 'No left turns here';
/** Kinds the compile step cannot be trusted with yet. Not present in the test grid, but offered-and-disabled rather than silently dropped if a future scenario includes one. */
const UNSUPPORTED_EDGE_KINDS = new Set(['carFree']);

export function edgeOptionsFor(edge: Edge): OfferedOption[] {
  return edge.options.map((option) => {
    const base = { id: option.id, label: option.label };
    if (edge.locked) {
      return { ...base, available: false, reason: LOCKED_REASON };
    }
    if (UNSUPPORTED_EDGE_KINDS.has(option.kind)) {
      return { ...base, available: false, reason: 'Not implemented yet' };
    }
    return { ...base, available: true };
  });
}

/**
 * `leftTurnNodeIds` comes from `nodesWithLeftTurns` (`web/src/ui/leftTurns.ts`).
 * Omit it to skip the protected-left check -- callers that have no compiled
 * network yet still get the locked/available answer.
 */
export function nodeOptionsFor(node: Node, leftTurnNodeIds?: ReadonlySet<string>): OfferedOption[] {
  return node.options.map((option) => {
    const base = { id: option.id, label: option.label };
    if (node.locked) {
      return { ...base, available: false, reason: LOCKED_REASON };
    }
    // A protected left with no left to protect compiles to the same phases as
    // a plain signal, so selecting it could not change the run.
    if (option.control === 'signalProtectedLeft' && leftTurnNodeIds && !leftTurnNodeIds.has(node.id)) {
      return { ...base, available: false, reason: NO_LEFTS_REASON };
    }
    return { ...base, available: true };
  });
}
