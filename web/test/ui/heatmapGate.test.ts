import { describe, expect, it } from 'vitest';

import { formatSimClock } from '@web/ui/clock.js';
import { HEATMAP_WARMUP_SEC, heatmapGate, heatmapToggle, shouldRefreshHeatmap } from '@web/ui/heatmapGate.js';

describe('heatmapGate', () => {
  it('not ready when no samples have been collected yet', () => {
    const result = heatmapGate({ simTime: 200, samples: 0 });
    expect(result).toEqual({ ready: false, reason: 'Run the sim to collect data' });
  });

  it('not ready before HEATMAP_WARMUP_SEC of sim time, with the remaining time in the reason', () => {
    const result = heatmapGate({ simTime: 5, samples: 10 });
    expect(result.ready).toBe(false);
    if (!result.ready) {
      expect(result.reason).toBe(`Needs ${formatSimClock(HEATMAP_WARMUP_SEC - 5)} more`);
    }
  });

  it('ready once enough sim time and samples have accrued, even while the sim is still running', () => {
    const result = heatmapGate({ simTime: HEATMAP_WARMUP_SEC + 10, samples: 10 });
    expect(result).toEqual({ ready: true });
  });

  it('boundary: exactly HEATMAP_WARMUP_SEC is ready', () => {
    const result = heatmapGate({ simTime: HEATMAP_WARMUP_SEC, samples: 1 });
    expect(result).toEqual({ ready: true });
  });

  it('checks rules in order: zero samples wins over insufficient time', () => {
    const result = heatmapGate({ simTime: 0, samples: 0 });
    expect(result).toEqual({ ready: false, reason: 'Run the sim to collect data' });
  });

  it('insufficient time still blocks once samples exist', () => {
    const result = heatmapGate({ simTime: 10, samples: 5 });
    expect(result).toEqual({ ready: false, reason: `Needs ${formatSimClock(HEATMAP_WARMUP_SEC - 10)} more` });
  });
});

describe('heatmapToggle', () => {
  it('hides when already visible, regardless of gate state', () => {
    expect(heatmapToggle({ visible: true, simTime: 0, samples: 0 })).toEqual({ kind: 'hide' });
    expect(heatmapToggle({ visible: true, simTime: HEATMAP_WARMUP_SEC + 10, samples: 10 })).toEqual({ kind: 'hide' });
  });

  it('shows when not visible and the gate is ready', () => {
    const result = heatmapToggle({ visible: false, simTime: HEATMAP_WARMUP_SEC + 10, samples: 10 });
    expect(result).toEqual({ kind: 'show' });
  });

  it('rejects with the gate reason when not visible and not ready', () => {
    const result = heatmapToggle({ visible: false, simTime: 0, samples: 0 });
    expect(result).toEqual({ kind: 'reject', reason: 'Run the sim to collect data' });
  });

  it('rejects with the warm-up remaining-time reason', () => {
    const result = heatmapToggle({ visible: false, simTime: 5, samples: 3 });
    expect(result).toEqual({ kind: 'reject', reason: `Needs ${formatSimClock(HEATMAP_WARMUP_SEC - 5)} more` });
  });
});

describe('shouldRefreshHeatmap (6 Hz wall-clock throttle)', () => {
  it('does not refresh when not enough wall-clock time has passed', () => {
    expect(shouldRefreshHeatmap({ nowMs: 1000, lastRefreshAtMs: 950, intervalMs: 100 })).toBe(false);
  });

  it('refreshes once at least the interval has elapsed', () => {
    expect(shouldRefreshHeatmap({ nowMs: 1050, lastRefreshAtMs: 950, intervalMs: 100 })).toBe(true);
  });

  it('refreshes on the very first call, when lastRefreshAtMs is far in the past (e.g. 0)', () => {
    expect(shouldRefreshHeatmap({ nowMs: 50_000, lastRefreshAtMs: 0, intervalMs: 1000 / 6 })).toBe(true);
  });

  it('direction check: a tiny elapsed time does not refresh, a large one does, for the same interval', () => {
    const intervalMs = 1000 / 6; // ~166.67ms, the 6 Hz cadence main.ts uses
    expect(shouldRefreshHeatmap({ nowMs: 10, lastRefreshAtMs: 0, intervalMs })).toBe(false);
    expect(shouldRefreshHeatmap({ nowMs: 200, lastRefreshAtMs: 0, intervalMs })).toBe(true);
  });
});
