# "Editing makes it laggy": what the second simulation actually costs

**Status:** measured 2026-12-01 on downtown Dallas at ~1000 vehicles. Reproduce with
`npx tsx tools/perf-dual-sim.ts` (add `--preset night`).

**Update, same day:** fixes 1 and 3 below are built on `performance-changes`
(`b529e7f`, `b84a7dd`). The warm-up skip no longer freezes the worker: the
longest uninterrupted block is now **84 ms unedited / 140 ms edited** instead of
9.1 s / 19.2 s. The total warm-up time is unchanged (+2–5%), so fix 2 is still
the only thing that would shorten an edited Run. The measurements and code
excerpts below describe the code *before* those fixes; see
[After the fixes](#after-the-fixes) for what changed.

## The symptom

Running the simulation as-is is smooth. Changing a layout element and running again is
extremely laggy. The suspicion was the lockstep baseline: on an edited layout the host
runs **two** simulations, the edited one and the all-"Current" baseline, so that
`scores` has something to compare against (PRD §9.2). The proposed fix was to stop
running the baseline live and use an estimated baseline score instead, so only one
simulation is ever in flight.

## What the numbers say

`EngineHost.step()` steps both sims on the same thread:

```ts
// engine/src/host.ts
private step(sendTick: boolean): void {
  const sim = this.sim!;
  sim.step();
  this.baseline?.step();      // <-- the second simulation
  ...
}
```

Driving the real host the way the app does, downtown Dallas / morning / 9 edited
junctions on Main Street:

| | compile on Run | warm-up skip | 60 s of sim | cost at 1× | cost at 4× |
|---|---|---|---|---|---|
| unedited, no baseline | 58 ms | **7.6 s frozen** | 0.62 s | 1.0% of a core | 4% |
| edited, baseline ON (today) | 95 ms | **16.1 s frozen** | 1.37 s | 2.3% of a core | 9% |
| edited, baseline OFF | 43 ms | **7.8 s frozen** | 0.66 s | 1.1% of a core | 4% |

**The hypothesis is half right, and the half that's right is not the half that was
expected.**

### The second sim does not cause sustained lag

Stepping both simulations costs **2.3% of one core instead of 1.0%**, and that work is
inside the Web Worker, off the render thread entirely. Even at 4× playback it is 9% of a
core. Removing the baseline cannot make sustained playback smoother, because sustained
playback was never sim-bound — there is 97% of a core sitting idle in the worker either
way. If the picture still stutters after the baseline is gone, the baseline was not why.

### The second sim does double a 16-second freeze

This is the real cost, and it is severe. `skip` is a synchronous loop in the host:

```ts
private skip(simSeconds: number): void {
  const steps = Math.max(0, Math.round(simSeconds / SIM_DT));
  for (let i = 0; i < steps; i++) this.step(false);   // nothing posted until this returns
  ...
}
```

Every Run warms up by skipping to the demand peak — `warmupTargetSec(morning)` is
**t=900 s, i.e. 9000 steps**. Nothing is posted and no timer fires until that loop
finishes. The worker is simply gone: **7.6 s unedited, 16.1 s edited.** The renderer
keeps its last tick on screen, cars stand still, and the HUD freezes. That is almost
certainly what "extremely laggy after a change" is — not a low frame rate but a
sixteen-second dead stop, twice as long as the unedited case the player just compared it
against.

Note that the unedited case is already 7.6 s of freeze. The baseline makes an existing
problem twice as bad; it did not create it.

## On the proposed fix: precompute the baseline, don't estimate it

Estimating a single baseline score and reusing it across runs and seeds would work, but
it throws away accuracy it does not need to throw away. Every part of the score is a log
ratio of **running totals at the same sim time**:

```
part = 50 + 50 · clamp(log2(baseline / edited), −1, 1)
```

A single constant cannot track that — the baseline's delay, trips and TTI all move as
the run proceeds, and the ratio at t=900 is not the ratio at t=1500. A constant would
make the score drift as the run went on, and it would be wrong by a different amount in
each preset.

It does not have to be an estimate, because **the baseline run is fully determined**.
The tool verifies both properties it depends on:

- `baseline network is the same whatever was edited: true` — `baselineScenario()` is the
  construction-time selection set, so the baseline layout is one fixed network per
  scenario, not one per edit.
- `two independent baseline runs are identical: true` — same network, same preset, same
  seed, and all three presets ship `"seed": 20261201` with no UI to change it.

So there are exactly **three** baseline runs in the entire application. Run each one
once, offline, recording the `RunSummary` every 5 s (the metrics interval), and ship the
table: **72 KB per preset, 216 KB for all three.** At runtime the host looks up the
sample for the current sim time instead of stepping a second `Sim`.

**This produces scores identical to today's, to the last digit** — it is not an
approximation at all, it is caching a pure function. And it removes the second
simulation completely: the freeze drops back to 7.8 s and the compile on Run halves.

Two things to get right when building it:

1. **Invalidate loudly.** The table is only valid for one (scenario, preset, seed, engine
   build). Store a hash of all four and refuse to show scores — rather than show wrong
   ones — if it doesn't match. A stale table is worse than no score, because nothing
   about a wrong number looks wrong.
2. **Generate it in CI, not by hand.** It is a `data/` output, so per `CLAUDE.md` it must
   be generated, and it has to be regenerated whenever the scenario, a preset or the sim
   changes. Adding it to the golden-test run is the cheapest way to notice drift.

## Other fixes, in the order I'd do them

**1. Chunk the warm-up skip.** *(Done — see [After the fixes](#after-the-fixes).)* The largest single win and it is independent of the
baseline, because it also fixes the 7.6 s unedited freeze. Break `skip` into slices of a
few hundred steps across successive timer callbacks, and post progress so the UI can
show a warming-up state instead of appearing hung. This alone turns both the 7.6 s and
the 16.1 s freeze into something the player can watch happen.

**2. Precompute the baseline**, as above. After chunking, this is what takes the edited
Run from 2× the unedited warm-up back to 1×.

**3. Stop recompiling the whole scenario on every option click.** *(Partly done —
see [After the fixes](#after-the-fixes).)* `main.ts:329` and
`main.ts:342` call `compileScenario(layoutState.scenario)` on each pick — a **43–58 ms**
full-downtown compile on the main thread, synchronously, inside the click handler,
before the geometry rebuild that follows it. If the lag the player feels is while
*clicking through options* rather than after pressing Run, this is the cause and neither
of the fixes above touches it. The compile is already scoped to the touched edge/node
for the *rebuild*; the compile itself is not.

**4. If sustained playback is genuinely slow, it is the render thread, and I could not
measure it.** I have no browser here. What is known: the congestion grid still uses
`DEFAULT_CELL_SIZE = 8`, which is ~40,500 cells on downtown, re-uploaded on a throttle
from every `stats` message; and the edited trap layout carries 1034 cars against the
baseline layout's 946, so an edit that makes traffic worse also adds ~9% more instanced
geometry. Neither is affected by removing the second sim. Before building anything for
this, open the profiler and confirm which thread is actually busy — the measurements
above say it is not the worker.

**5. Only if 1–3 are not enough: give the baseline its own worker.** Two sims in
parallel rather than in series, freeze back to ~8 s, scores still exact and still live.
More moving parts than precomputing for the same outcome, which is why it is last.

## After the fixes

Built on `performance-changes`, 2026-12-01. Re-measured with
`tools/perf-dual-sim.ts` (updated to drive the sliced skip), downtown, morning,
9000 warm-up steps:

| | longest worker block before | after | warm-up wall time before | after |
|---|---|---|---|---|
| unedited | 9.1 s | 84 ms | 9.1 s | 9.6 s (278 slices) |
| edited, baseline ON | 19.2 s | 140 ms | 19.2 s | 19.6 s (546 slices) |
| edited, baseline OFF | 9.7 s | 88 ms | 9.7 s | 9.8 s |

(These are from a different run than the table at the top, so the "before" column
is a little higher than the 7.6 s / 16.1 s measured earlier. Typical slices are
~30 ms; the 140 ms is an outlier.)

### Fix 1: the warm-up skip runs in slices (`engine/src/host.ts`)

```ts
// SKIP_SLICE_STEPS = 300, SKIP_SLICE_MS = 30, SKIP_YIELD_MS = 1
private skip(simSeconds: number): void {
  ...
  this.skipQueue.push(steps);
  if (this.skipQueue.length > 1) return;          // queue behind the one in flight
  if (this.timer !== null) this.io.cancel(this.timer); // park playback
  this.skipTimer = this.io.schedule(this.skipSlice, SKIP_YIELD_MS);
}
```

- Each slice runs up to 300 steps or 30 ms of real time, whichever comes first,
  then yields for 1 ms so queued `pause` / `load` / `reset` messages get through.
- Each slice posts at most one tick, so cars fill in visibly during warm-up. The
  last slice posts the same tick + stats + metrics the old synchronous skip did.
- Same steps, same order: the final state is identical to the old loop (tested
  against plain `sim.step()`, baseline included). Determinism is unaffected.
- `load`, `reset` and errors cancel an in-flight skip and the queue. `run` during
  a skip sets `running` but playback only starts once the queue drains, so the
  playback timer and the slices never step the sim together. `pause` stops
  playback; the skip still finishes. Further `skip`s queue.
- No protocol change. The client sets `warmingUp` from sending the warm-up skip
  until its `metrics` arrives (`skipping` covers any skip), and the panel shows
  "Warming up… skipping ahead to peak demand" / "Skipping ahead…".
- The stub engine (`?engine=stub`) still skips synchronously.

What it does **not** do: shorten the warm-up. It is the same 9 s / 19 s of
work, now spread out so the page stays live and the player watches the city
fill. Shortening an edited Run still needs fix 2 (or fix 5).

### Fix 3: compiles are cached by selection (`web/src/ui/compileCache.ts`)

The click-time compile turned out to be needed: `networkView.rebuild` uses the
compiled paths of the touched edge/node, so it can't just move to Run. Instead,
`compiledNetwork(layoutState)` memoizes `compileScenario` per `LayoutState`,
keyed by `layoutState.hash()` (last 8 layouts), and `compiledBaseline` compiles
the all-"Current" layout once per scenario. Every `compileScenario` call in
`main.ts` (both click paths, revert all, Run, theme rebuild, startup) goes
through it.

- N picks then Run used to cost N + 2 compiles; now N + 1 (Run reuses the last
  pick's compile, the baseline is compiled once and kept).
- Reverting, or going back to a layout already seen, compiles nothing.
- **A pick of a new option still compiles once (40–75 ms on downtown).** Removing
  that needs an incremental compile of the touched element, which was not built.
  If clicking through options still feels slow, that is the remaining cost.
- Tested: the cached network equals a plain compile for every option of every
  unlocked edge and node on the test grid; the golden compile test still passes.

### Still open

Fix 2 (precompute the baseline) is now harder than described above: since the
per-intersection scores (`b198677`), `scoreNodes` reads every junction's metrics
from a live baseline `Sim`, so the precomputed table would need per-node samples
too (much larger than 72 KB per preset), and `scoreNodes` would have to read from
it. Fixes 4 and 5 are unchanged.

## Before the demo

The freeze is gone on `performance-changes`, but an edited Run still takes ~19 s
to reach the demand peak. Pressing Run once before anyone is watching still
helps, and the on-screen "Warming up…" notice now says what the old freeze
didn't — narrate it ("it's skipping ahead to rush hour").
