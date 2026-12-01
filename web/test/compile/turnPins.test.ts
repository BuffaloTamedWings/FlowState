/**
 * What happens to a lane pinned to a movement that does not exist at its
 * junction.
 *
 * `assignTurns` intersects a lane's explicit `turns` with the movements that
 * actually exist. A pin that is partly satisfiable keeps its satisfiable half.
 * A pin that is **not satisfiable at all** used to be kept as an empty
 * assignment, and an empty assignment means no connector -- a lane cars can
 * enter and never leave. That matched `tools/reference/make_sample.py`, and it
 * cost real things:
 *
 * 1. The import reads OSM `turn:lanes` but never emits it as `Lane.turns`,
 *    because a simplified edge spans several junctions so the pin lands on the
 *    wrong end as often as the right one. That was 9 of the downtown import's
 *    first 42 validation errors.
 * 2. The generated `leftTurnLane` option (PRD 7.3) pins a lane to `left`, and
 *    nothing on the Python side can know whether a left turn exists at that
 *    junction -- it depends on lane geometry. So the catalog had to be
 *    compile-checked by `tools/option-sweep.ts`, which dropped 21 downtown
 *    edges' `leftTurnLane` from the menu purely because of this.
 *
 * An unsatisfiable pin is now discarded and the lane treated as unpinned: a
 * left arrow painted where there is no left turn should still let traffic go
 * straight. This is a deliberate divergence from the reference script. The
 * golden test-grid compile is unaffected -- no lane in the unedited test grid
 * carries an unsatisfiable pin -- so `data/compiled/test-grid.compiled.json`
 * is unchanged.
 */
import { describe, expect, it } from 'vitest';

import type { LanePath } from '@shared/network.js';
import type { Turn } from '@shared/scenario.js';

import { assignTurns } from '@web/compile/movements.js';

function lane(id: string, laneIndex: number, turns: Turn[] | null = null): LanePath {
  return {
    id,
    kind: 'lane',
    edge: 'e1',
    dir: 'f',
    laneIndex,
    fromNode: 'nA',
    toNode: 'nB',
    turns,
    index: laneIndex,
    length: 50,
    speedLimit: 13.4,
    next: [],
  };
}

describe('assignTurns with pinned lanes', () => {
  it('honours a pin that the junction can satisfy', () => {
    const lanes = [lane('L/e1/f/0', 0, ['left']), lane('L/e1/f/1', 1)];
    const got = assignTurns(lanes, new Set<Turn>(['left', 'through']));
    expect([...(got.get('L/e1/f/0') ?? [])]).toEqual(['left']);
    // The free lane takes what is left over, which is the through movement.
    expect([...(got.get('L/e1/f/1') ?? [])].sort()).toEqual(['through']);
  });

  it('keeps the satisfiable half of a partly satisfiable pin', () => {
    const got = assignTurns(
      [lane('L/e1/f/0', 0, ['left', 'right']), lane('L/e1/f/1', 1)],
      new Set<Turn>(['left', 'through']),
    );
    expect([...(got.get('L/e1/f/0') ?? [])].sort()).toEqual(['left']);
  });

  it('discards a pin the junction cannot satisfy, rather than stranding the lane', () => {
    const lanes = [lane('L/e1/f/0', 0, ['left']), lane('L/e1/f/1', 1)];
    const got = assignTurns(lanes, new Set<Turn>(['through', 'right']));
    // `buildConnectors` filters approach lanes by `allowed.get(id)?.has(turn)`,
    // so an empty set here would make this lane the source of no connector at
    // all. It is treated as unpinned instead.
    expect(got.get('L/e1/f/0')?.size).toBeGreaterThan(0);
    expect([...(got.get('L/e1/f/0') ?? [])]).toContain('through');
    expect([...(got.get('L/e1/f/1') ?? [])]).toContain('through');
  });

  it('leaves a sole unsatisfiable lane able to drive the whole approach', () => {
    const got = assignTurns([lane('L/e1/f/0', 0, ['left'])], new Set<Turn>(['through', 'right']));
    expect([...(got.get('L/e1/f/0') ?? [])].sort()).toEqual(['right', 'through']);
  });

  it('every lane keeps at least one movement, however it was pinned', () => {
    const cases: Array<[Turn[] | null, Turn[]]> = [
      [['left'], ['through', 'right']],
      [['left', 'right'], ['through']],
      [['right'], ['left']],
      [null, ['left', 'through', 'right']],
    ];
    for (const [pin, avail] of cases) {
      const got = assignTurns([lane('L/e1/f/0', 0, pin), lane('L/e1/f/1', 1)], new Set<Turn>(avail));
      for (const id of ['L/e1/f/0', 'L/e1/f/1']) {
        expect(got.get(id)?.size, `${JSON.stringify(pin)} against ${avail.join('+')} — ${id}`).toBeGreaterThan(0);
      }
    }
  });

  it('a satisfiable pin still excludes its movement from the free lanes', () => {
    // The fix must not leak: `covered` is what stops two lanes both claiming
    // the left turn, and it still applies whenever the pin holds.
    const got = assignTurns(
      [lane('L/e1/f/0', 0, ['left']), lane('L/e1/f/1', 1)],
      new Set<Turn>(['left', 'through', 'right']),
    );
    expect([...(got.get('L/e1/f/0') ?? [])]).toEqual(['left']);
    expect([...(got.get('L/e1/f/1') ?? [])]).not.toContain('left');
  });
});
