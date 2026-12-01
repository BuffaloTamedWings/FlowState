/**
 * Memoized `compileScenario` for the UI. A downtown compile is 40-60 ms on the
 * main thread, and the app used to pay it on every option click (for the
 * renderer's rebuild of the touched element) and again on Run for the very same
 * selections. A compile is a pure function of the selected options, which
 * `LayoutState.hash()` already summarizes, so key on that: the click compiles,
 * Run and revert/undo to a layout already seen reuse the result.
 *
 * Compiled networks are treated as immutable by every consumer (renderer, path
 * lookup, engine transport) -- do not mutate what comes back.
 */
import { compileScenario } from '@web/compile/index.js';
import type { CompiledNetwork } from '@shared/network.js';

import type { LayoutState } from './layoutState.js';

/** Layouts kept per `LayoutState`. A downtown network is a few MB; a handful covers click-through-and-back. */
const MAX_ENTRIES = 8;

interface Entry {
  networks: Map<string, CompiledNetwork>;
  baseline: CompiledNetwork | null;
}

const caches = new WeakMap<LayoutState, Entry>();
/** Test hook: how many real compiles the cache has run. */
export const compileStats = { compiles: 0 };

function entryFor(layout: LayoutState): Entry {
  let e = caches.get(layout);
  if (!e) {
    e = { networks: new Map(), baseline: null };
    caches.set(layout, e);
  }
  return e;
}

/** The compiled network for `layout`'s current selections (compiled at most once per distinct selection set). */
export function compiledNetwork(layout: LayoutState): CompiledNetwork {
  const e = entryFor(layout);
  const key = layout.hash();
  const hit = e.networks.get(key);
  if (hit) {
    e.networks.delete(key); // refresh recency
    e.networks.set(key, hit);
    return hit;
  }
  const network = compileScenario(layout.scenario);
  compileStats.compiles++;
  e.networks.set(key, network);
  if (e.networks.size > MAX_ENTRIES) e.networks.delete(e.networks.keys().next().value as string);
  return network;
}

/** The all-"Current" compile used as the scoring baseline. One fixed network per scenario, so cached for good. */
export function compiledBaseline(layout: LayoutState): CompiledNetwork {
  const e = entryFor(layout);
  if (!e.baseline) {
    e.baseline = compileScenario(layout.baselineScenario());
    compileStats.compiles++;
  }
  return e.baseline;
}
