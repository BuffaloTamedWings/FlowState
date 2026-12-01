/**
 * Tests `EngineClient` against the **real** `EngineHost` (`@engine/host.js`),
 * not a mock, via an in-process `EngineTransport` with a fake clock the test
 * drives manually. This is possible because `EngineHost` takes an injected
 * `HostIO` with no Worker APIs in it — see its header comment.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

// These run the real sim in a worker/engine; under the parallel full suite 5 s is too tight.
vi.setConfig({ testTimeout: 30_000 });

import type { Metrics } from '@shared/messages.js';
import type { CompiledNetwork } from '@shared/network.js';
import type { Preset } from '@shared/preset.js';

import { EngineClient, warmupTargetSec, type TickFrame } from '@web/sim/engineClient.js';

import { FakeHostTransport } from '../support/fakeHostTransport.js';

const dataDir = resolve(import.meta.dirname, '../../../data');
function readJson<T>(relPath: string): T {
  return JSON.parse(readFileSync(resolve(dataDir, relPath), 'utf8')) as T;
}
const grid = (): CompiledNetwork => readJson<CompiledNetwork>('compiled/test-grid.compiled.json');
const morning = (): Preset => readJson<Preset>('presets/morning.json');

function setup(options: { warmupMode?: 'skip' | 'playback'; onError?: (m: string) => void } = {}) {
  const transport = new FakeHostTransport();
  const ticks: TickFrame[] = [];
  const errors: string[] = [];
  const client = new EngineClient({
    transport,
    onTick: (f) => ticks.push(f),
    onError: (m) => {
      errors.push(m);
      options.onError?.(m);
    },
    ...(options.warmupMode ? { warmupMode: options.warmupMode } : {}),
  });
  return { transport, client, ticks, errors };
}

/** Fake ms enough for the host to finish a morning warm-up (9000 steps in 300-step slices, 1 ms apart). */
const WARMUP_MS = 200;

describe('load', () => {
  it('resolves when ready arrives, and warms up via skip by default', async () => {
    const { transport, client, ticks } = setup();
    await client.load(grid(), morning(), 20261201);
    expect(client.warmingUp).toBe(true); // skip runs in slices now
    transport.advance(WARMUP_MS);
    expect(client.warmingUp).toBe(false);
    // The warm-up skips to the busiest point of morning.json's spawn curve
    // (t=900s), not to `realSeconds * playbackSpeed` -- see `warmupTargetSec`.
    const latest = client.latestTick();
    expect(latest).not.toBeNull();
    expect(latest!.simTime).toBeCloseTo(warmupTargetSec(morning()), 6);
    expect(ticks.length).toBeGreaterThan(0);
    expect(transport.terminated).toBe(false);
  });
});

describe('running', () => {
  it('run produces ticks and cars appear after warm-up', async () => {
    const { transport, client } = setup();
    await client.load(grid(), morning(), 20261201);
    transport.advance(WARMUP_MS);
    expect(client.carCount).toBeGreaterThan(0); // warm-up already put cars on the map
    client.run();
    expect(client.running).toBe(true);
    transport.advance(5000);
    expect(client.simTime).toBeGreaterThan(10);
    expect(client.carCount).toBeGreaterThan(0);
  });

  it('pause stops ticks', async () => {
    const { transport, client } = setup();
    await client.load(grid(), morning(), 20261201);
    client.run();
    transport.advance(2000);
    const simTimeAtPause = client.simTime;
    client.pause();
    expect(client.running).toBe(false);
    transport.advance(2000);
    expect(client.simTime).toBeCloseTo(simTimeAtPause, 6);
  });

  it('setSpeed is accepted and changes tick rate', async () => {
    const { transport, client, ticks } = setup();
    await client.load(grid(), morning(), 20261201);
    client.run();
    ticks.length = 0;
    transport.advance(5000);
    const at1x = ticks.length;
    client.setSpeed(4);
    ticks.length = 0;
    transport.advance(5000);
    const at4x = ticks.length;
    expect(at4x).toBeGreaterThan(at1x * 2);
  });
});

describe('skip and reset', () => {
  it('skip advances simTime', async () => {
    const { transport, client } = setup();
    await client.load(grid(), morning(), 20261201);
    transport.advance(WARMUP_MS);
    const before = client.simTime;
    client.skip(300);
    expect(client.skipping).toBe(true);
    expect(client.warmingUp).toBe(false); // the player's skip is not the warm-up
    transport.advance(WARMUP_MS);
    expect(client.skipping).toBe(false);
    expect(client.simTime).toBeCloseTo(before + 300, 3);
  });

  it('reset empties the map (state is cleared on ready, before warm-up refills it)', async () => {
    const { transport, client } = setup({ warmupMode: 'skip' });
    await client.load(grid(), morning(), 20261201);
    transport.advance(WARMUP_MS);
    client.run();
    transport.advance(5000);
    expect(client.carCount).toBeGreaterThan(0);

    // Reset re-sends `ready` (empty) then re-applies warm-up (skip), exactly
    // like a fresh `load` with the same seed -- so the post-reset state
    // should match the post-load state, not stay empty.
    client.reset();
    expect(client.warmingUp).toBe(true);
    expect(client.simTime).toBe(0); // cleared on ready; the warm-up refills it in slices
    transport.advance(WARMUP_MS);
    // Adapted: the run resumed after reset, so playback ticks on past the warm-up target
    // once the (sliced) skip finishes, rather than the clock sitting exactly on it.
    expect(client.simTime).toBeGreaterThanOrEqual(warmupTargetSec(morning()) - 1e-6);
    expect(client.simTime).toBeLessThan(warmupTargetSec(morning()) + 1);
    expect(client.carCount).toBeGreaterThan(0);
  });
});

describe('error handling', () => {
  it('an error message pauses the client and reaches onError', async () => {
    const { transport, client, errors } = setup();
    const badGrid = grid();
    badGrid.version = 1; // EngineHost rejects this with an `error` message
    // load() never resolves on error (no `ready` arrives, so the promise it
    // returns stays pending forever) -- don't await it. The whole chain
    // (post -> EngineHost.handle -> fail -> error message -> onError) runs
    // synchronously within this call, so the assertions below don't need to wait.
    void client.load(badGrid, morning(), 1);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toMatch(/version is 1/);
    expect(client.running).toBe(false);
    void transport; // transport is still usable; nothing else to assert on it here
  });
});

describe('tick retention', () => {
  it('keeps only the two most recent ticks', async () => {
    const { transport, client } = setup();
    await client.load(grid(), morning(), 20261201);
    client.run();
    transport.advance(1000);
    const latest = client.latestTick();
    const previous = client.previousTick();
    expect(latest).not.toBeNull();
    expect(previous).not.toBeNull();
    expect(latest!.simTime).toBeGreaterThan(previous!.simTime);
    // simTime steps by SIM_DT (0.1s) per tick, so two retained ticks are exactly one step apart.
    expect(latest!.simTime - previous!.simTime).toBeCloseTo(0.1, 6);
  });
});

describe('reset', () => {
  it('resumes running afterwards when the sim was running, and stays paused when it was not', async () => {
    const { transport, client } = setup();
    await client.load(grid(), morning(), 20261201);
    client.run();
    transport.advance(2000);
    client.reset();
    expect(client.running).toBe(true); // the player never asked to pause
    transport.advance(2000);
    expect(client.simTime).toBeGreaterThan(10); // warm-up ran again, then stepped on

    client.pause();
    client.reset();
    expect(client.running).toBe(false);
  });
});

describe('scoring baseline (PRD §9.2)', () => {
  /** Loads `network`, optionally against `baseline`, and returns the first `scores` the engine reports. */
  async function scoresAfterSkip(baseline?: CompiledNetwork) {
    const transport = new FakeHostTransport();
    const seen: Array<Metrics['scores']> = [];
    const client = new EngineClient({
      transport,
      onMetrics: (_t, m) => seen.push(m.scores),
    });
    await client.load(grid(), morning(), 20261201, baseline);
    client.skip(300);
    transport.advance(1000);
    return seen;
  }

  it('reports no baseline when none was sent', async () => {
    const seen = await scoresAfterSkip();
    expect(seen.length).toBeGreaterThan(0);
    const s = seen[seen.length - 1]!;
    expect(s).toBeDefined();
    expect(s!.baseline).toBeNull();
    // With nothing to compare against, every part is exactly "no change".
    for (const part of Object.values(s!.parts)) expect(part).toBe(50);
  });

  it('runs the baseline in lockstep and scores against it when one is sent', async () => {
    const seen = await scoresAfterSkip(grid());
    const s = seen[seen.length - 1]!;
    expect(s!.baseline).not.toBeNull();
    // Baseline identical to the edited layout, same preset and seed, so the
    // two runs must agree exactly -- which is the determinism guarantee as
    // much as it is a scoring check.
    expect(s!.baseline!.tripsFinished).toBe(s!.edited.tripsFinished);
    expect(s!.baseline!.totalDelayVehHours).toBeCloseTo(s!.edited.totalDelayVehHours, 9);
    expect(s!.overall).toBeCloseTo(50, 9);
  });
});
