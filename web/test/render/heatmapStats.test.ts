/**
 * Proves the heatmap is fed real data from a real run, not just synthetic
 * buffers: drives the real `EngineHost` (`@engine/host.js`) the same way
 * `web/test/sim/engineClient.test.ts` does -- an in-process `EngineTransport`
 * with a fake clock the test advances by hand -- loads the morning preset on
 * the test grid, runs long enough to collect several `stats` messages, and
 * asserts every one of them is well-formed and maps through the heatmap
 * without throwing or producing NaN.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { readPathStats, STATS_STRIDE, type StatsMessage } from '@shared/messages.js';
import { isLanePath, type CompiledNetwork } from '@shared/network.js';
import type { Preset } from '@shared/preset.js';
import type { Bounds } from '@shared/common.js';

import { speedRatioColor } from '@web/render/heatmap.js';
import { congestionScore, createCongestionField } from '@web/render/congestionField.js';
import { EngineClient } from '@web/sim/engineClient.js';

import { FakeHostTransport } from '../support/fakeHostTransport.js';

const dataDir = resolve(import.meta.dirname, '../../../data');
function readJson<T>(relPath: string): T {
  return JSON.parse(readFileSync(resolve(dataDir, relPath), 'utf8')) as T;
}
const grid = (): CompiledNetwork => readJson<CompiledNetwork>('compiled/test-grid.compiled.json');
// The **test-grid** presets (`engine/test/presets/`), not the shipped ones:
// everything here runs on the test grid, and `data/presets/` now carries
// downtown's ~500-vehicle demand, which buries the grid in congestion and
// would make "light traffic produces no hot spots" false by construction.
const presetDir = resolve(import.meta.dirname, '../../../engine/test/presets');
const readPreset = (name: string): Preset =>
  JSON.parse(readFileSync(resolve(presetDir, `${name}.json`), 'utf8')) as Preset;
const morning = (): Preset => readPreset('morning');
const presetNamed = (name: string): Preset => readPreset(name);
const gridBounds = (): Bounds =>
  readJson<{ meta: { bounds: Bounds } }>('scenarios/test-grid.scenario.json').meta.bounds;

describe('heatmap fed by a real run (morning preset, test grid)', () => {
  it('collects several well-formed stats messages and maps every one through the heatmap without throwing or producing NaN', async () => {
    const network = grid();
    const transport = new FakeHostTransport();
    const stats: StatsMessage[] = [];
    const client = new EngineClient({
      transport,
      onStats: (simTime, buf) => stats.push({ type: 'stats', simTime, buf }),
    });

    await client.load(network, morning(), 20261201);
    client.run();
    // 10 real seconds at the default 1x playback = 10 sim seconds -> at least
    // 10 `stats` messages (STATS_INTERVAL_SEC = 1), plus whatever the warm-up
    // skip already produced.
    transport.advance(10_000);

    expect(stats.length).toBeGreaterThanOrEqual(10);

    const lanePaths = network.paths.filter(isLanePath);

    let sawCongestion = false;

    for (const message of stats) {
      // Buffer is exactly pathCount * STATS_STRIDE floats.
      expect(message.buf.length).toBe(network.paths.length * STATS_STRIDE);

      // congestionScore (congestionField.ts) over every real path in the
      // network -- lanes and connectors -- must stay finite and in [0, 1].
      for (const path of network.paths) {
        const s = readPathStats(message.buf, path.index);
        const score = congestionScore(s, path.length);
        expect(Number.isNaN(score)).toBe(false);
        expect(score).toBeGreaterThanOrEqual(0);
        expect(score).toBeLessThanOrEqual(1);
        if (score > 0) sawCongestion = true;
      }

      for (const path of lanePaths) {
        const s = readPathStats(message.buf, path.index);

        expect(Number.isNaN(s.speedRatio)).toBe(false);
        expect(s.speedRatio).toBeGreaterThanOrEqual(0);
        expect(s.speedRatio).toBeLessThanOrEqual(1);
        expect(Number.isNaN(s.occupancy)).toBe(false);

        // Mirrors `heatmapView.ts`'s "no data" rule: an empty lane (occupancy
        // ~0) is left uncolored; everything else maps to a real, finite color.
        const ratio = s.occupancy > 1e-4 ? s.speedRatio : null;
        const color = speedRatioColor(ratio);
        if (ratio === null) {
          expect(color).toBeNull();
        } else {
          expect(color).not.toBeNull();
          expect(Number.isNaN(color!.r)).toBe(false);
          expect(Number.isNaN(color!.g)).toBe(false);
          expect(Number.isNaN(color!.b)).toBe(false);
        }
      }
    }

    // A real morning run on the test grid should produce at least one path
    // with nonzero congestion at some point -- otherwise the field would
    // have nothing to show.
    expect(sawCongestion).toBe(true);
  });
});

/**
 * Calibration guard for the congestion field's `hotAt` and `queueFullM`.
 *
 * These two constants decide whether the heatmap communicates anything, and
 * **no unit test can check them** -- they are only wrong in the presence of
 * real traffic. Both failed in exactly that way during development, and both
 * looked fine against synthetic buffers:
 *
 *  - `hotAt` of 0.35 clamped morning's *median* covered cell to full red, so
 *    64% of the map was above 0.5. The map was legible, bright, and useless:
 *    everywhere was red, so nowhere stood out.
 *  - Scoring any point inside a standing queue a flat 1.0 made the *night*
 *    preset cover 20% hot area against morning rush's 21%. The map could not
 *    distinguish a quiet night from rush hour, which is its entire job.
 *
 * So this drives the real engine over two presets of very different load and
 * asserts the field tells them apart and is neither saturated nor dead. The
 * bounds are deliberately loose -- they pin the two failure modes above, not
 * today's exact floats, so retuning the presets or the blur does not break
 * them spuriously. 300 sim seconds because congestion needs time to build:
 * at 120s morning has not yet produced a single hot cell.
 */
describe('congestion field calibration against a real run', () => {
  const SIM_SECONDS = 300;
  const COVERED = 0.2;

  async function fieldStats(presetName: string): Promise<{ hotFraction: number; median: number; max: number }> {
    const network = grid();
    const field = createCongestionField(network, gridBounds());
    const transport = new FakeHostTransport();
    const client = new EngineClient({ transport, onStats: (_t, buf) => field.accumulate(buf) });

    await client.load(network, presetNamed(presetName), 20261201);
    client.run();
    transport.advance(SIM_SECONDS * 1000);

    const g = field.build();
    const vals: number[] = [];
    for (let i = 0; i < g.heat.length; i++) {
      if ((g.coverage[i] ?? 0) > COVERED) vals.push(g.heat[i] ?? 0);
    }
    vals.sort((a, b) => a - b);

    // Every cell finite, while we have a real field in hand.
    for (let i = 0; i < g.heat.length; i++) {
      expect(Number.isFinite(g.heat[i] ?? NaN)).toBe(true);
      expect(Number.isFinite(g.coverage[i] ?? NaN)).toBe(true);
    }
    expect(vals.length).toBeGreaterThan(0);

    return {
      hotFraction: vals.filter((v) => v >= 0.6).length / vals.length,
      median: vals[vals.length >> 1] ?? 0,
      max: vals[vals.length - 1] ?? 0,
    };
  }

  it('shows real hot spots in morning rush without saturating the map', async () => {
    const m = await fieldStats('morning');

    // Something is actually hot: the map has somewhere to point at.
    expect(m.max).toBeGreaterThan(0.6);

    // ...and it is not hot everywhere. Measured p50 is 0.10; both known
    // miscalibrations push it to 0.19 and 0.24 respectively, so this bound
    // sits between them with headroom rather than hugging today's value.
    expect(m.median).toBeLessThan(0.15);
  });

  it('reads a quiet night as clearly cooler than morning rush', async () => {
    // **Night, not afternoon, is the discriminating comparison**, and getting
    // that wrong made the first version of this test vacuous: afternoon is so
    // light that it stays cool even with the field badly miscalibrated, so
    // comparing against it passed against both known-bad implementations.
    // Night carries real traffic (garages emptying across the run) and is
    // where the flat-1.0 queue score actually broke -- it scored night
    // *hotter* than rush hour.
    //
    // Measured hot-area fractions, morning vs night:
    //   current (hotAt 0.65, queue scaled)  7.6%  vs  1.7%   -- 4.5x apart
    //   hotAt 0.35                         17.7%  vs 14.6%   -- indistinguishable
    //   flat 1.0 per queued point          13.1%  vs 14.3%   -- inverted
    const m = await fieldStats('morning');
    const n = await fieldStats('night');

    expect(n.hotFraction).toBeLessThan(m.hotFraction * 0.5);
    expect(n.max).toBeLessThan(m.max - 0.1);
  });

  it('reads an all-but-empty afternoon as essentially clear', async () => {
    const a = await fieldStats('afternoon');
    // The engine's own tuning tests describe afternoon as light with no
    // backlog and nothing worse than LOS C, so an honest map shows no hot
    // spots at all here. Weak on its own (see the night test above) but it
    // pins that the field does not invent congestion out of light traffic.
    expect(a.hotFraction).toBe(0);
    expect(a.max).toBeLessThan(0.5);
  });
});
