/**
 * What happens to a lane pinned to a movement that does not exist at its
 * junction: **nothing good, deliberately.**
 *
 * `assignTurns` intersects a lane's explicit `turns` with the movements that
 * actually exist and treats the result as the lane's assignment even when it
 * is empty. An empty assignment means no connector, which means a lane cars
 * can enter and never leave. The reference implementation
 * (`tools/reference/make_sample.py`) does the same and the golden file
 * depends on it, so these tests pin the behaviour rather than fix it -- but
 * the cost is real and worth writing down, because two things in step 8 ran
 * straight into it:
 *
 * 1. The import reads OSM `turn:lanes` but **never emits it** as
 *    `Lane.turns`. A simplified edge spans several junctions, so the pin is
 *    attached to the wrong end as often as the right one. That was 9 of the
 *    downtown import's first 42 validation errors.
 * 2. The generated `leftTurnLane` option (PRD §7.3) pins a lane to `left`,
 *    and nothing on the Python side can know whether a left turn exists at
 *    that junction -- it depends on lane geometry. So the catalog is
 *    compile-checked by `tools/option-sweep.ts`, and the 15 downtown edges
 *    where the pin strands a lane are dropped from the menu.
 *
 * Worth knowing if this is ever changed: the "added-lane trap" in
 * `engine/test/tuning.test.ts` depends on it. On the test grid, eF3's
 * `leftTurnLane` pins a lane to `left` at a node whose only movements are
 * `through` and `right`, so the new lane gets no connector, and that -- not
 * induced demand -- is why adding it makes delay worse.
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

  it('strands a lane whose pin the junction cannot satisfy', () => {
    const lanes = [lane('L/e1/f/0', 0, ['left']), lane('L/e1/f/1', 1)];
    const got = assignTurns(lanes, new Set<Turn>(['through', 'right']));
    // The empty set is the whole problem: `buildConnectors` filters the
    // approach lanes by `allowed.get(id)?.has(turn)`, so this lane is the
    // source of no connector at all.
    expect(got.get('L/e1/f/0')?.size).toBe(0);
    // ...and the movements it was supposed to make do not move to the free
    // lane either -- they are "covered".
    expect([...(got.get('L/e1/f/1') ?? [])].sort()).toEqual(['right', 'through']);
  });

  it('strands a sole pinned lane too, leaving the approach with nothing', () => {
    const got = assignTurns([lane('L/e1/f/0', 0, ['left'])], new Set<Turn>(['through', 'right']));
    expect(got.get('L/e1/f/0')?.size).toBe(0);
  });
});
