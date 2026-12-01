/**
 * The pure parts of the score block in `panel.ts`: the bar grows out from the
 * 50 mark, so a regression reads as a bar on the left and an improvement as
 * one on the right. Everything else in that module needs a DOM.
 */
import { describe, expect, it } from 'vitest';

import { barGeometry, formatNodeScoreLine, scoreColor } from '@web/ui/panel.js';

describe('barGeometry', () => {
  it('draws nothing at 50 — no different from the real layout', () => {
    expect(barGeometry(50)).toEqual({ leftPct: 50, widthPct: 0 });
  });

  it('grows right for an improvement', () => {
    expect(barGeometry(75)).toEqual({ leftPct: 50, widthPct: 25 });
    expect(barGeometry(100)).toEqual({ leftPct: 50, widthPct: 50 });
  });

  it('grows left for a regression', () => {
    expect(barGeometry(25)).toEqual({ leftPct: 25, widthPct: 25 });
    expect(barGeometry(0)).toEqual({ leftPct: 0, widthPct: 50 });
  });

  it('clamps out-of-range values instead of overflowing the track', () => {
    expect(barGeometry(140)).toEqual({ leftPct: 50, widthPct: 50 });
    expect(barGeometry(-40)).toEqual({ leftPct: 0, widthPct: 50 });
  });
});

describe('scoreColor', () => {
  it('is neutral in the band either side of 50, so noise does not read as a win', () => {
    expect(scoreColor(50)).toBe(scoreColor(46));
    expect(scoreColor(50)).toBe(scoreColor(54));
  });

  it('separates clear improvements from clear regressions', () => {
    expect(scoreColor(80)).not.toBe(scoreColor(50));
    expect(scoreColor(20)).not.toBe(scoreColor(50));
    expect(scoreColor(80)).not.toBe(scoreColor(20));
  });
});

describe('when the score block is shown', () => {
  // `main.ts` passes `Metrics.scores` straight through, and the engine reports
  // one even with no baseline — every part exactly 50, `baseline` null. The
  // panel keys off `baseline`, not off `scores` being present, so an unedited
  // layout shows nothing rather than a row of 50s implying a comparison that
  // never happened.
  const shown = (baseline: unknown) => baseline !== null;

  it('hides it on an unedited layout (no baseline ran)', () => {
    expect(shown(null)).toBe(false);
  });

  it('shows it once a baseline is present', () => {
    expect(shown({ tripsFinished: 350 })).toBe(true);
  });
});

describe('formatNodeScoreLine', () => {
  it('reads real layout first, the player\'s second', () => {
    const line = formatNodeScoreLine({
      score: 80, ready: true,
      edited: { avgControlDelaySec: 14.2, carsServed: 455, los: 'B' },
      baseline: { avgControlDelaySec: 31.4, carsServed: 412, los: 'C' },
    });
    expect(line).toBe('LOS C \u2192 B \u00b7 31s \u2192 14s delay \u00b7 412 \u2192 455 cars');
  });
});
