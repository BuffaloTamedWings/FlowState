# "Editing makes it laggy": what the second simulation actually costs

**Status:** measured 2026-12-01 on downtown Dallas at ~1000 vehicles. Reproduce with
`npx tsx tools/perf-dual-sim.ts` (add `--preset night`).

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

**1. Chunk the warm-up skip.** The largest single win and it is independent of the
baseline, because it also fixes the 7.6 s unedited freeze. Break `skip` into slices of a
few hundred steps across successive timer callbacks, and post progress so the UI can
show a warming-up state instead of appearing hung. This alone turns both the 7.6 s and
the 16.1 s freeze into something the player can watch happen.

**2. Precompute the baseline**, as above. After chunking, this is what takes the edited
Run from 2× the unedited warm-up back to 1×.

**3. Stop recompiling the whole scenario on every option click.** `main.ts:329` and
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

## Before the demo

None of this is required for today. The 16 s freeze happens once per Run, at the
beginning, and it recovers on its own. The cheap mitigations are to press Run once
before anyone is watching, and to narrate the warm-up ("it's skipping ahead to rush
hour") rather than let it look like a hang. Fix 1 is the one worth building first
afterwards.
