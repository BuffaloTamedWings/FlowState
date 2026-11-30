/**
 * `fitSetbacks` -- PRD §7.4 rule 1's node setbacks, shrunk when the edge is
 * too short to pay for them.
 *
 * Written against the downtown Dallas import, where the fixed 12 m
 * intersection setback trimmed the entire lane away on **81 of 562 edges**
 * (downtown blocks are routinely 15-20 m between junctions). A zero-length
 * lane has no heading, `turnOf` reads headings off the lane ends, so every
 * movement through it was silently classified `uturn`, dropped, and the lane
 * reported as a dead end. The tests below pin both halves of that: the
 * clamp fires when it must, and does nothing at all when it must not.
 */
import { describe, expect, it } from 'vitest';

import { MIN_LANE_LENGTH, fitSetbacks } from '@web/geometry/laneLayout.js';

describe('fitSetbacks', () => {
  it('leaves setbacks untouched when the edge can afford them', () => {
    // The test-grid case: a long block, two intersections. Identity here is
    // what keeps the golden compile byte-identical.
    expect(fitSetbacks(100, 12, 12)).toEqual([12, 12]);
    // Exactly enough, to the metre: 30 = 12 + 12 + MIN_LANE_LENGTH.
    expect(fitSetbacks(12 + 12 + MIN_LANE_LENGTH, 12, 12)).toEqual([12, 12]);
  });

  it('scales both setbacks so the lane keeps MIN_LANE_LENGTH', () => {
    const [a, b] = fitSetbacks(20, 12, 12);
    expect(a + b).toBeCloseTo(20 - MIN_LANE_LENGTH, 6);
    expect(a).toBeCloseTo(b, 6); // equal inputs stay equal
    expect(20 - a - b).toBeCloseTo(MIN_LANE_LENGTH, 6);
  });

  it('scales proportionally, not equally, so a boundary end keeps its zero', () => {
    // An 18 m edge from an intersection (12) to a boundary (0). All of the
    // trim belongs at the intersection; splitting it evenly would push the
    // lane 6 m back from the map edge for no reason.
    const [a, b] = fitSetbacks(18, 12, 0);
    expect(b).toBe(0);
    expect(a).toBeCloseTo(18 - MIN_LANE_LENGTH, 6);
  });

  it('keeps the ratio when the two ends differ', () => {
    // Intersection (12) to merge (8): 60/40.
    const [a, b] = fitSetbacks(16, 12, 8);
    expect(a + b).toBeCloseTo(16 - MIN_LANE_LENGTH, 6);
    expect(a / b).toBeCloseTo(12 / 8, 6);
  });

  it('gives up both setbacks on an edge shorter than MIN_LANE_LENGTH', () => {
    // 4 edges in the downtown pull are under 10 m. There is nothing to give
    // up; a stub lane with a usable heading beats no lane at all.
    expect(fitSetbacks(4, 12, 12)).toEqual([0, 0]);
    expect(fitSetbacks(MIN_LANE_LENGTH, 12, 0)).toEqual([0, 0]);
  });

  it('never returns a negative setback, however short the edge', () => {
    for (const len of [0, 0.5, 1.4, 3, 6, 7, 12, 19.1, 24]) {
      const [a, b] = fitSetbacks(len, 12, 8);
      expect(a).toBeGreaterThanOrEqual(0);
      expect(b).toBeGreaterThanOrEqual(0);
      expect(a + b).toBeLessThanOrEqual(20);
      // And the lane it leaves behind is never negative-length.
      expect(len - a - b).toBeGreaterThanOrEqual(-1e-9);
    }
  });

  it('is a no-op when both setbacks are already zero (boundary to boundary)', () => {
    expect(fitSetbacks(1, 0, 0)).toEqual([0, 0]);
  });
});
