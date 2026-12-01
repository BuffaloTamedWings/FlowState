import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import type { Scenario } from '@shared/scenario.js';
import { compileScenario } from '@web/compile/index.js';
import { compileStats, compiledBaseline, compiledNetwork } from '@web/ui/compileCache.js';
import { LayoutState } from '@web/ui/layoutState.js';

const scenarioJson = readFileSync(resolve(import.meta.dirname, '../../../data/scenarios/test-grid.scenario.json'), 'utf8');
const fresh = () => new LayoutState(JSON.parse(scenarioJson) as Scenario);

describe('compile cache', () => {
  it('compiles once per distinct selection set, and the result equals a plain compile', () => {
    const layout = fresh();
    const before = compileStats.compiles;
    const a = compiledNetwork(layout);
    expect(compiledNetwork(layout)).toBe(a); // e.g. click, then Run
    expect(compileStats.compiles).toBe(before + 1);
    expect(JSON.stringify(a)).toBe(JSON.stringify(compileScenario(layout.scenario)));
  });

  it('matches a full compile for every option of every edge and node, and reuses a layout seen before', () => {
    const layout = fresh();
    const original = compiledNetwork(layout);
    let picks = 0;
    for (const edge of layout.scenario.edges.filter((e) => !e.locked)) {
      const prev = edge.selected;
      for (const o of edge.options) {
        if (o.id === prev) continue;
        layout.selectEdgeOption(edge.id, o.id);
        let expected: string | null = null;
        try { expected = JSON.stringify(compileScenario(layout.scenario)); } catch { /* option may not compile */ }
        if (expected !== null) {
          expect(JSON.stringify(compiledNetwork(layout))).toBe(expected);
          picks++;
        }
      }
      layout.selectEdgeOption(edge.id, prev);
      expect(compiledNetwork(layout)).toBe(original);
    }
    for (const node of layout.scenario.nodes.filter((n) => !n.locked)) {
      const prev = node.selected;
      for (const o of node.options) {
        if (o.id === prev) continue;
        layout.selectNodeOption(node.id, o.id);
        let expected: string | null = null;
        try { expected = JSON.stringify(compileScenario(layout.scenario)); } catch { /* option may not compile */ }
        if (expected !== null) {
          expect(JSON.stringify(compiledNetwork(layout))).toBe(expected);
          picks++;
        }
      }
      layout.selectNodeOption(node.id, prev);
      expect(compiledNetwork(layout)).toBe(original);
    }
    expect(picks).toBeGreaterThan(5);
  });

  it('caches the baseline for good, and it ignores edits', () => {
    const layout = fresh();
    const base = compiledBaseline(layout);
    const node = layout.scenario.nodes.find((n) => !n.locked && n.options.length > 1)!;
    layout.selectNodeOption(node.id, node.options.find((o) => o.id !== node.selected)!.id);
    expect(compiledBaseline(layout)).toBe(base);
  });
});
