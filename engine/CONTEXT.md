# Engine context (Sashank's side)

Running notes on how the traffic engine works, the decisions behind it, and what's left.
Kept up to date per milestone, so a new session (or Sashank) can pick up without re-reading the code.
Spec references are to `FlowState-PRD.md`. Commands run from the repo root.

**Status (2026-11-28):** S1–S5, vehicle sizes and S7 merged to `main` (PRs #8, #9); Dev's front end merged (PR #10). **S8 + S9 ✅** merged to `main` (PR #11). **S10 ✅ on the test grid**, merged to `main` (PR #12).
**S6 ✅ end to end** (11/30): Dev's compile rule 10 merged; compiled roundabouts at n01/n02/n11/n22 tested in the engine (see S6).
**Scoring ✅ engine side** on `backend` (11/30): the engine computes scores against a shadow baseline run. It needs Dev's OK on the `shared/messages.ts` additions and his UI (send `baseline`, show the panel).
Next: re-run S10 on downtown once it's imported.

---

## Big picture

```
compiled network (JSON) ──loadNetwork──▶ Network (flat arrays)
preset (JSON) ─────────────────────────┐
seed ──────────────────────────────────┤
                                       ▼
                              Sim(network, preset, seed)
                                 step() every 0.1 s
   ┌────────────┬──────────────┬─────────────┬─────────────┬──────────────┐
   │ demand.ts  │ sim.ts       │ traffic.ts  │ routing.ts  │ idm.ts       │
   │ who spawns │ entry queues,│ move cars,  │ which way   │ how hard to  │
   │ & where to │ parking,     │ find leader │ to go       │ accelerate   │
   │            │ despawn      │             │             │              │
   └────────────┴──────────────┴─────────────┴─────────────┴──────────────┘
```

- The engine **never uses coordinates**. A vehicle is `(route, leg, s, v)`: which path it's on, meters along it (front bumper), speed. The front end turns that into x/y.
- **Determinism:** one seeded RNG (`rng.ts`), vehicles processed in ID order, two-phase steps (everyone decides from the same snapshot, then everyone moves). Same network + preset + seed ⇒ identical run. Tests check this.
- Fixed step `SIM_DT = 0.1 s` from `shared/messages.ts`. Playback speed will only change steps per real second (S7).

## Files

| File | Task | What it does |
|---|---|---|
| `src/idm.ts` | S1 | IDM acceleration formula, equilibrium speed, ballistic integration (never negative speed). |
| `src/ring.ts` | S1 | 1 km single-lane ring test bed; one slow car → stop-and-go wave. |
| `src/network.ts` | S2 | Validates a compiled network (v2) and builds flat arrays: `length`, `speedLimit`, `isLane`, `next`, `prev`, `byId`, nodes, points. |
| `src/traffic.ts` | S2/S3 | `Car`, `Occupancy` (who's on each path, front first), `lookAhead` (leader + speed cap), `stepCars`. |
| `src/rng.ts` | S3 | mulberry32 PRNG, weighted pick, Poisson draws. The only randomness. |
| `src/vehicles.ts` | S3 | Per-vehicle IDM behavior; lengths from `shared/vehicles.ts`. Default all cars. |
| `src/routing.ts` | S4 | Cost-to-go tables, routes, travel times, re-route rule, free-flow time. |
| `src/demand.ts` | S3 | Arrivals, trip / origin / destination choice, parking weights. |
| `src/control.ts` | S5 | Intersection control: signal plans, vehicle bodies, the gate (signals, stops, yields, merges, don't block the box; roundabout entries, S6). |
| `src/sim.ts` | S3 | `Sim` class tying it all together. |
| `src/stats.ts` | S7 | Per-path stats for the heatmap (speed ratio, occupancy, queue length, flow). |
| `src/score.ts` | D11 | Scores (PRD §9.2): run summaries and the edited-vs-baseline comparison. |
| `src/metrics.ts` | S8 | Control delay per node, max queue per path, HCM level-of-service helper. |
| `src/host.ts` | S7 | `EngineHost`: the §7.6 protocol + real-time loop, with injected post / clock / timer (testable in Node). |
| `src/worker.ts` | S7 | Web Worker entry: wires `self` to `EngineHost`. This is what the front end loads. |
| `src/index.ts` | | Public exports (`EngineHost`, `Sim`, `loadNetwork`, …) for headless use. |
| `test/*.test.ts` | | Vitest suites (run by root `npm test`). |
| `test/fixtures.ts` | | Tiny hand-built networks/presets for tests (yield T-junction, 4-way roundabout, the same 4-way as an all-way stop). |
| `test/wave.ts` | S1 | Prints the ring-road space-time diagram. |
| `test/load.ts` | S2 | Loads a compiled file and prints counts, or the validation error. |
| `test/tune.ts` | S10 | Tuning sweep: demand scale × signal offsets × seeds → busiest-node LOS, backlog, TTI, garage fill. |
| `test/trap.ts` | S10 | A/B harness: every single-edit layout (compiled with `@web/compile`) vs baseline, same seeds; ranks by total delay; lists added-lane traps. |
| `test/run.ts` | S9 | Headless harness (`npm run sim`): per-minute lines, throughput, trip delay, per-node delay + LOS, longest queues. |

## Commands
- `npm test` / `npm run typecheck`
- `npx tsx engine/test/wave.ts [--cars 60]`
- `npx tsx engine/test/load.ts data/compiled/test-grid.compiled.json`
- `npm run sim -- --preset morning|afternoon|night [--minutes 30] [--seed N] [--network file] [--quiet]` (S9 harness; same as `npx tsx engine/test/run.ts ...`)
- Inside the Claude sandbox, `tsx`'s CLI can't open its pipe; use `node --import tsx <file>` instead.

---

## S1: car following (IDM)
- Each step, a vehicle's acceleration comes from its speed, desired speed, gap to the leader, and the leader's speed (PRD §8.2 params: T 1.5 s, a 1.0, b 2.0, s₀ 2 m, δ 4, length 4.5 m).
- A stop line will be modeled as a stopped leader at the line (S5), so IDM needs no changes for intersections.
- Ring demo: waves only persist in dense traffic. 40 cars/km fades; **60 cars/km** gives a lasting backward-moving jam (the default).
- Guard: `v0` is floored at 0.001 only to avoid divide-by-zero (it was 0.1 until S3, which hid crawling cars from the gridlock check).

## S2: loading the map, following across paths
- **Validation** happens up front with errors that name the bad path: format, version (must be 2), `index` = position, every reference (`next`, `from`/`to`, `conflicts`, `yieldTo`, phases, `inPaths`, point access), lengths > 0, access `s` inside its lane. Unknown fields and `debugPolyline` are ignored.
- **Leader lookup** walks forward along the vehicle's *own route*, so the car ahead can be past a turn or on the next street. Gap = distance to the leader's **rear** using the **leader's** length (matters for trucks).
- **Braking for slower paths:** turn connectors are 6.7 m/s vs ~17.9 on streets. For each slower path ahead at distance d, acceleration is capped at −(v² − limit²)/2d, so vehicles reach the turn at its limit. (Lowering desired speed alone wasn't enough: a test caught cars entering at 9.9 m/s.)
- **Known gap until S5:** vehicles on two different connectors that cross or merge don't see each other.

## S3: spawning, entry queues, parking, despawning
- **Arrivals:** Poisson process at `spawnRateAt(curve, t)` vehicles/min for the whole map. After `durationSec` the last curve value continues.
- **Trip choice** (per new vehicle):
  1. Trip type by `share`.
  2. Origin of the listed types by `weight`; garages weighted by **parked cars** (*my call — PRD only defines garage weights as destinations*).
  3. Destination of the listed types by `weight`, **reachable from that origin only**, excluding the origin itself; garages weighted by **free spaces**.
  4. If a type can't be served on this map (no such points / nothing reachable), its share falls to the others. Requests with no possible trip are counted as `skipped`.
- **Parking:** a vehicle bound for a garage **reserves** a space at spawn. If every garage is full, it's sent to a reachable exit and counted `parkingFailed`. A vehicle leaving a garage frees its space when it's requested. Initial parked = round(capacity × `initialOccupancy`).
- **Entry queues:** one virtual FIFO line per origin access lane. The front vehicle enters only if:
  - the gap to the vehicle ahead is ≥ its min gap and IDM wouldn't brake harder than comfortable;
  - the vehicle behind (same lane, or front vehicle on each feeding path) could brake comfortably for it.

  Lane-start spawns enter at min(limit, leader speed); **mid-lane garages / lunch zones enter from rest**. At most one entry per queue per step.
- **Choosing an origin lane** (when a point has several): cheapest route + 2 s per vehicle already waiting there, which spreads vehicles across entry lanes.
- **Despawn:** when the front bumper reaches the trip's end `s` on its last path (lane end for exits, mid-lane for garages / lunch zones). Garage arrivals: `reserved--`, `parked++`.
- **Gridlock valve:** a vehicle below 0.1 m/s for more than 120 s is removed (`gridlockRemovals`) and its garage reservation released.
- **Trip records** (`CompletedTrip`, for S8): `tripTimeSec` counts **from the request, so entry-queue time is included** (PRD §8.5: a jammed map must not look good), free-flow time (route length ÷ speed limits), stopped time, entry queue time, origin, destination.

## S4: routing
- **Not A*:** A* needs a distance-to-goal estimate from coordinates, which the engine doesn't have. Instead, **backward Dijkstra from each destination** gives a "cost to go" (expected seconds from the start of every path to that destination). There are only ~20 destinations, so all tables are rebuilt every 30 s cheaply.
- **Path cost** = length ÷ expected speed. Expected speed = speed limit when empty, otherwise smoothed (≈30 s) mean speed of vehicles on it, **floored at 1 m/s** so a queue is slow, not impossible.
- **Route** = from the start lane, repeatedly take the next path with the lowest cost to go. This automatically picks the lane that can make the upcoming turn, and the less congested lane when there's a choice.
- **Re-route:** when a vehicle enters a new lane, if the best route from there is > 15% faster than the rest of its current route, it switches (PRD §8.3).
- **Unreachable** = infinite cost. Used to filter origins/destinations at spawn. Layouts never change mid-run (edits restart from empty), so a destination can only be unreachable at spawn time.

## S5: intersection control (2026-11-26)
- **Mechanism:** a vehicle about to enter a connector asks `Intersections.gate(car, conn, distToLine)`. If refused, the end of its lane becomes a stopped leader in `lookAhead`, so IDM stops it at the line. No IDM changes. The gate reads one snapshot per step (`control.update`), so runs stay deterministic. Vehicles held at a line are reported in `StepResult.held` / `sim.held` (for S7's yielding flag and S8's metrics).
- **Bodies:** each vehicle covers paths from its front back `length` meters along its route (`bodyPaths`), so a connector stays occupied until the **tail** leaves. Slivers under 1 µm are ignored (float leftovers).
- **Rules for every control:**
  - don't enter while any `cross` or `merge` conflict connector is occupied;
  - give way (critical gap) to each connector in `mustYieldTo`;
  - **don't block the box:** the outgoing lane needs room for length + min gap, after subtracting vehicles already on connectors into it, unless its rear vehicle is moving faster than 3 m/s. **Exception: a lane shorter than one vehicle + gap.** It can never offer that room, so requiring it refuses the movement forever. An empty one admits a single vehicle, which overhangs into the junction behind it — what happens on a block that short. `claimed` still keeps the second vehicle out. Downtown Dallas has 139 lanes under 8.5 m (the compile's `MIN_LANE_LENGTH` floor is 6 m, just under the 6.5 m a car needs); without this the map deadlocked and never drained, whatever the demand. Covered by `shortBlock` in `engine/test/fixtures.ts`.
- **`mustYieldTo`** = the data's `yieldTo`, plus a deterministic tie-break: where two conflicting connectors have no yield relation either way (same phase at a signal, or any unsignalled control except all-way stop), the higher-index one yields. Without it both could enter in the same step.
- **Signals:** fixed 60 s cycle, phases in array order, green ∝ distinct incoming lanes per phase, then 3 s yellow and 1 s all-red. Single-phase signals (`n10`) are always green. All offsets are 0 for now (S10 knob). Yellow means go only if you can't stop (v²/2b > distance). Red means stop. Protected-left is the same code with 4 phases.
- **Permissive turns** yield to `yieldTo` traffic with a 4 s gap, using real arrival time = distance ÷ speed. A **stopped or crawling** priority vehicle (< 0.5 m/s) only counts if it could actually go: its own gate is open and IDM would accelerate it ≥ 0.3 m/s². Then use its time from rest. Otherwise a left-turner could wait forever on an oncoming car stuck behind a full lane.
- **"Sneakers":** on yellow, a permissive turner waiting at the line may go, yielding only to oncoming vehicles too close to stop. Without this, lefts at busy signals never got a gap and blocked their lane for minutes.
- **Stop signs** (`stop: true`): a vehicle must be below 0.1 m/s within min gap + 1.5 m of the line before the gate opens, and the stop time is recorded.
  - All-way stop: first come, first served among conflicting approaches, but **only deferring to an earlier arrival that can actually go**. Deferring to one stuck behind a full lane deadlocked `n02` at night.
  - Yield minor approach: stop, then a 4 s gap.
- **Merge:** ramp connectors yield with a 3 s gap. **None** (diverge): shared rules only. **Roundabout:** see S6.
- **Gridlock limit raised 120 → 300 s** (`GRIDLOCK_SEC`, overridable with `new Sim(..., { gridlockSec })`). With signals, an oversaturated approach legitimately holds a queued vehicle for several cycles (measured up to 355 s in morning, with no deadlock). *This deviates from PRD §8.5's 120 s; revisit after S10 brings demand within capacity.*
- **Bugs found and fixed while building it:**
  1. Left-turners waiting forever on stopped oncoming cars (fixed by the free-to-go check and sneakers).
  2. All-way-stop FCFS deadlock (only defer to vehicles that can go).
  3. Float slivers making a cleared connector look occupied.
- **Tests (`test/control.test.ts`):**
  - Signal timing: lane-proportional split, yellow / all-red placement, single-phase always green, 4-phase protected-left.
  - Semi body straddling a turn.
  - **Safety invariants every step for 30 min of each preset, plus morning with trucks:** no two bodies on crossing connectors, no overlaps on any path, no red-light entries, no stop-sign entries without a stop.
  - **Drain tests:** each preset, plus morning with trucks, empties completely once arrivals stop, with gridlock removal off.
  - Nobody stops inside an intersection.
  - Yield T-junction: minor vehicles always stop and only go with a gap; major vehicles only wait while a minor vehicle is already in the junction.
  - Afternoon and night: 0 gridlock removals.

## S7: worker wrapper (2026-11-26)
- **Split:** `EngineHost` (`host.ts`) holds all protocol logic and takes `post`, `now`, `schedule` and `cancel` from outside. `worker.ts` is ~10 lines wiring it to `self`. Tests drive the host with a fake clock.
- **Front end starts it with** `new Worker(new URL('../../../engine/src/worker.ts', import.meta.url), { type: 'module' })` (relative path from `web/src/sim/`). Checked that Vite bundles it (47 KB), and ran the **built** bundle in Node against the test grid: 3 s real at 4× gave 11.9 s sim, all message types, all ticks transferred, no errors.
- **Messages in:**
  - `load` validates and builds `Sim`, then replies `ready {pathCount}` plus an empty tick, and stays paused. Bad input becomes an `error` message.
  - `run` / `pause`.
  - `setSpeed` changes steps per real second, never dt.
  - `skip` simulates ahead with no ticks, then sends one tick + stats + metrics.
  - `reset` re-loads the last network, preset and seed.
  - **Warm-up is the front end's job** (PRD §10: it sends `setSpeed`).
- **Loop:** wakes about 60×/s (`WAKE_MS`) and runs `elapsed × multiplier ÷ 0.1` steps, carrying fractions over. At most 20 steps per wake; after a stall (e.g. a background tab) the backlog is dropped rather than replayed. Sim time is still step-exact, so it stays deterministic.
- **Messages out:**
  - `tick` every step: 5 floats per vehicle, buffer transferred. Flags: braking if a < −0.5 m/s², stopped if v < 0.1, yielding if held at a line (`sim.held`), type code in bits 3–4.
  - `stats` every 1 sim-s (`stats.ts`).
  - `metrics` every 5 sim-s, **partial until S8**: `completedTrips` and `counts` are live, `nodes` / `paths` are `{}`.
  - Any exception becomes `error` and pauses.
- **Stats details:** speed ratio = mean front-on-path speed ÷ limit (1 when empty). Occupancy = body length ÷ path length. Queue = unbroken line of vehicles under 1 m/s starting within minGap + 5 m of the path end. Flow = exits per minute over the interval (`Sim.takeExits`).
- **Tests (`test/host.test.ts`):**
  - ready + empty tick; errors for v1 / broken refs / bad mix / run-before-load;
  - a tick per step whose buffer matches `sim.cars` and is in the transfer list;
  - 1× vs 4× step rates, pause, stall backlog dropped;
  - stopped + yielding flags at red lights, type codes for trucks and semis;
  - skip = exactly one tick + stats + metrics; reset reproduces identical ticks;
  - stats cadence and value ranges, queues and flow present; metrics cadence with trips and counts.

## S8 + S9: metrics and the headless harness (2026-11-28)
- **`metrics` message is now complete:**
  - `completedTrips`: since the last message;
  - `counts`: now;
  - **`nodes` and `paths`: running totals since load.** Per node: average control delay and vehicles served. Per path: max standing queue. *Dev's scoring should read them as cumulative.* LOS is an average over a period, and 5 s windows are shorter than a signal cycle. Reset or restart zeroes them.
- **Control delay** (`MetricsTracker`):
  - the approach starts when a vehicle joins a lane (at its start, or mid-lane for garage exits);
  - when it leaves the connector at the end of that lane, delay = elapsed − (lane remainder ÷ lane limit + connector ÷ connector limit), clamped at 0;
  - every compiled node counts (signals, stops, merge, diverge);
  - vehicles that end mid-lane or are removed as gridlocked aren't counted;
  - fed from `Sim.step` using each vehicle's route leg before re-routing, so a short connector crossed in one step is still caught.
- **Max queue:** same definition as the `stats` queue, sampled every sim-second (also during `skip`).
- **`levelOfService(delay, control)`:** HCM bounds from PRD §9.2. Signals use the signalized table (10/20/35/55/80 s); everything else the unsignalized one (10/15/25/35/50 s). Used by the harness; Dev's scoring grades its own UI.
- **S9:** root `npm run sim` now runs `engine/test/run.ts` (was a placeholder in Dev's `package.json`; Sashank approved the edit). It prints per-minute lines (`--quiet` skips them), throughput, trip delay, a per-intersection table (served, avg delay, LOS) and the 5 longest queues.
- **Tests (`test/metrics.test.ts`):**
  - LOS boundaries for both tables;
  - a lone vehicle through an uncontrolled junction has < 0.2 s delay (step rounding); a busier one < 3 s (following);
  - vehicles served equals connector exits at every grid node;
  - signals and the all-way stop show positive delay; always-green `n10` < busy `n22`;
  - max queue equals the largest per-second stats queue; never-queued paths are 0;
  - the metrics message covers all 11 nodes and 147 paths, totals never decrease, and reset zeroes them.
- **Results, default seed, 30 min on the test grid:**

  | Preset | Intersection grades |
  |---|---|
  | Morning (over capacity) | n22 F 101.7 s · n02 F 181.8 s · M F 65.4 s · n01 E 57.1 s · n20 C · n00/n12/n21/n11 B · n10 A |
  | Afternoon | n21 D 50.2 s · n01 E 61.9 s · n02 E 44.6 s · n11 D · n20/n22 C · n12 B · n10/n00/M/D A |

  PRD §9.2's calibration target is **LOS C–D at the busiest nodes for morning on the current layout**, so S10 has to bring morning demand down.

## S10: tuning (test grid, 2026-11-28)
Downtown isn't imported yet (Dev's step 8, Sun 11/29), so everything was tuned on the test grid, with tools that re-run unchanged on downtown (`--network` / `--scenario`).

**Engine changes:**
- **Parking reserves on entry, not on request** (Sashank approved). A vehicle in the entry queue no longer holds a garage space. If its garage filled while it waited, `Demand.redirect` sends it to another reachable garage with room, else an exit (`parkingFailed`). Result: morning `parkingFailed` went 328 → 0 while garages had room. Test: a parking failure only ever happens when every garage is full.
- **Signal offsets** (`SignalOffsets`: `'none' | 'progression' | {node: s}`, `new Sim(..., { signalOffsets })`). `progression` is a simple green wave from the busiest signal outward: each neighbour is shifted by the lane's free-flow travel time, aligned to the phase that serves that lane. **Measured: no consistent gain** (morning ≈ same, afternoon slightly worse), so the default stays `'none'` (`DEFAULT_SIGNAL_OFFSETS`). Kept for downtown, where corridors are longer.
- `Sim.totalDelaySec()`: completed-trip delay + delay so far of vehicles on the map + full wait of queued vehicles. Used to compare layouts.
- **Gridlock limit stays 300 s.** At tuned demand there are 0 removals, but morning still has single vehicles stopped up to ~230 s on the `e1b` → `n01` permissive-left corridor (to `park-g1`). That's slow but moving, and it's what the player can fix (see the trap below), so cutting it at 120 s would hide it.

**Tuned presets** (`data/presets/*.json`, only the spawn curve changed):

| Preset | Peak (veh/min) | Before | Curve |
|---|---|---|---|
| Morning | 24 | 60 | 6 → 18 (5 min) → 24 (15 min) → 12 (25 min) → 6 |
| Afternoon | 15 | 25 | 6 → 15 (10–20 min) → 6 |
| Night | 24 | 60 | same shape as morning |

The test grid's signalized capacity tops out around 600–680 finished trips per 30 min. Above about 0.5× the old demand, extra vehicles just queue at the entrances.

**Results, seed average 1–3, 30 min, `tune.ts`:**

| Preset | Busiest nodes | Waiting at 30 min | TTI | Finished | Garages % at 10/20/30 min |
|---|---|---|---|---|---|
| Morning | n20 23 s **C**, n01 48 s **D**, M 11 s B | 0 | 3.5 | 464 | 22 / 43 / 61 (filling) |
| Afternoon | n21 19 s B, n20 15 s B, n11 23 s C | 0 | 3.2 | 338 | 79 / 77 / 77 (flat) |
| Night | n21 46 s D, n20 20 s B, n10 7 s A | ~30 (garage exits) | 4.3 | 412 | 75 / 52 / 38 (emptying all run) |

The three presets are clearly different: morning fills garages, night drains them steadily (not by minute 20 any more), and afternoon is light and flat. Night's ~30 backlog is vehicles pulling out of mid-block garages into queued streets.

**The added-lane trap** (`trap.ts`, tuned morning, 6 seeds, total delay vs baseline):

| Edit | Δ total delay | Per seed | Effect |
|---|---|---|---|
| **Protected-left signal at `n02`** (instead of the all-way stop) | **+17.1%** | +20/16/26/23/7/11 | `n02` E → F |
| **Left-turn lane on Frontage Rd `eF3`** | **+9.3%** | +3/7/6/27/9/6 | queue moves to ramp merge `M`, B → D |
| Two-way `e2a` | +5.9% | +3/7/12/7/3/3 | |
| (contrast) **left-turn lane on 1st Ave `e1b`** | **−23.5%** | all better | fixes the n01 permissive-left starvation |
| (best) two-way `eB1` | −35.0% | all better | |

No plain `widen` is reliably worse on the test grid; widen results are mixed. **Suggested demo:** add the left-turn lane on `eF3` and watch the ramp merge `M` back up. Then show the same edit on `e1b` actually helping: same fix, different place, opposite result. A protected-left signal at `n02` is the "adding a signal" version. Locked in by tests (`tuning.test.ts`: eF3 worse and e1b better, seeds 1–3).

**Tests (`test/tuning.test.ts`):**
- tuned presets in range: morning busiest at C–D with garages filling and backlog < 10; afternoon ≤ C with no backlog; night draining across all 30 min and still > 25% full at minute 20;
- parking failures only when every garage is full; queued vehicles hold no spaces;
- offsets shift a plan exactly, and progression is deterministic and in range;
- the trap and its contrast.

Plus: gridlock tests are back to **0 removals** for every tuned preset (3 seeds, with and without trucks). Engine sim test files set `testTimeout: 60_000` because full runs exceed 5 s when the whole suite runs in parallel.

**For downtown (Sunday):**
1. `npm run compile` the downtown scenario;
2. `tune.ts --network <downtown compiled> --preset morning|afternoon|night` and pick the scales;
3. `trap.ts --scenario <downtown scenario>` to find a real-street trap (longer corridors may make plain `widen` traps appear, and may make `progression` offsets worth it);
4. update presets and the guard tests' expectations.

## S6: roundabouts (engine side, 2026-11-28)
**Format (PRD §7.4 rule 10, as proposed to Dev 11/28):** a one-lane ring, counterclockwise, cut into **ring sections** between consecutive points where traffic joins or leaves. Each is a connector `C/{node}/ring/{i}` with `from` = previous section, `to` = next section, `turn` through, no phase, no stop, no yields.
- A section that ends where an exit leaves has `next` = `[next section, exit]`. This is the **only** exception to "a connector's `next` is exactly `[to]`". The loader (`isRingSection` in `network.ts`) allows it only when both `from` and `to` are connectors, `to` is in `next`, and everything in `next` is a connector of the same node.
- **Entry:** approach lane → the section starting at its join point. `stop` false, `yieldTo` = the section ending at the join point (upstream), also a `merge` conflict with it. It merges; it doesn't cross anything.
- **Exit:** section → departure lane. About 6.7 m/s everywhere on the ring; lengths from `params.radius`.
- A 4-way has 8 sections (short exit → entry ones, long entry → next exit ones), 4 entries, 4 exits.

**Why it needed so little:** the gate only runs on lane → connector, so entries yield (4 s gap, plus the upstream section must be empty) and ring traffic is never stopped by control. Routing already searches the plain `next` graph, so picking the 1st/2nd/3rd exit, or a U-turn, falls out of Dijkstra.

**What changed:**
- `network.ts`: the ring-section `next` exception above.
- `control.ts` `hasRoom`: an entry leads into a short ring section (6 m in the fixture, under a semi's 18 m), so the room check keeps measuring along the ring (up to 8 sections) until there's room or it reaches a vehicle. Before this a semi could never enter.
- `traffic.ts` `lookAhead`, only where a connector leads into a connector (so ordinary intersections are untouched; test-grid results identical):
  - **merging leader:** a ring car and an entering car heading for the same section see each other; whoever is closer to the join goes first (ties by ID), the other follows.
  - **diverging tail:** at an exit split, a car also treats a vehicle on the other branch whose tail still reaches back across the split as its leader. This fixed the only overlaps the probe found (a car taking the exit drove through the tail of one stopped just past the split).
- `metrics.ts`: free-flow time for control delay now adds every connector crossed at the node (lane → entry → ring … → exit → lane), not just the first. Otherwise ring travel time counted as delay (5–8 s per car).
- `test/trap.ts`: no longer filters roundabout options. Until compile rule 10 lands they show as "skip …" lines.

**On the test grid (11/30, Dev's compile rule 10, all presets with the truck mix).** Running the real compiled roundabouts found four bugs, all fixed:
1. **Exit backs up onto the ring** (n02, morning: 1st Ave toward the n01 bottleneck fills; ~40 min of ring-stopped time). Added the exit-room rule: an entry only goes if its departure lane has room after every vehicle already on that roundabout heading to the same lane (`exitClaimed` in `control.ts`). Ring stops → 0; the wait moves to the entries, where it belongs.
2. **Semi tail across a short exit.** The diverging-tail check only looked one path down the other branch; a semi can have its front on the departure lane and its tail still on the ring. Now it follows the branch until it covers a full semi (25 m).
3. **Same tail problem at ordinary lane ends (an S5 bug).** A semi turning at n21 with its tail still on the lane got driven through by the car behind going another way. Only shows at night with trucks, which no test ran. The tail check now runs at every split, not just on rings. Cost: 1–6% more total delay on the grid (the real cost of waiting behind turning semis). Added "night + trucks" to the S5 safety tests.
4. **Semis never spawning** (n22, morning: 8 vehicles stuck forever with gridlock removal off). A lane-start spawn entered at the full limit (15.65 m/s) 78 m before a 6.7 m/s entry, which a semi can't brake for comfortably, so insertion was refused even on an empty map. `Sim.comfortableEntrySpeed`: spawns enter no faster than they can comfortably brake for what's ahead.

Results after the fixes: no overlaps, ring traffic never held, every layout drains. One gridlock removal remains at n22 morning: a truck waiting > 300 s at the n02 all-way stop behind the n01 jam (not the roundabout; it drains when removal is off).

| Roundabout at | Morning | Afternoon | Night |
|---|---|---|---|
| n01 1st & B | 12 s B | 8 s A | 6 s A |
| n02 1st & A | 44 s E (exit into the n01 queue) | 6 s A | 8 s A |
| n11 2nd & B | 5 s A | 8 s A | 24 s C |
| n22 3rd & A | 6 s A | 6 s A | 8 s A |

**Trap finder with roundabouts (morning, 6 seeds):** a roundabout at **n01 is the best edit on the map (−38% total delay, better every seed)**; n22 −8% every seed. After fix 3, the eF3 left-turn lane is +7% on average but better in one seed ("mixed"), so it's no longer a clean trap. The one capacity-adding edit worse in every seed is the **protected-left signal at n02 (+15%)**. `tuning.test.ts` now checks n02 protected-left (worse), e1b left-turn lane (better) and the n01 roundabout (better), seeds 1–3.

**Results (fixture, 30 min, 90/8/2 car/truck/semi mix):**

| Demand (veh/min) | Roundabout delay | Same 4-way as all-way stop |
|---|---|---|
| 6 | 6 s (LOS A) | 28 s (LOS D) |
| 15 | 15 s, no backlog | 376 s, 158 waiting |
| 25 | 95 s, 44 waiting (past capacity, about 21 veh/min) | 459 s, 447 waiting |

No gridlock, and everything drains once arrivals stop, even at 35/min. A lone car shows about 4 s of delay: the slow-down to ring speed, which counts as geometric delay.

**Tests (`test/roundabout.test.ts`):** loader accepts the exception and still rejects it elsewhere; exits for a right turn, left turn and U-turn; at 6/15/25 per min: no overlaps, ring cars never held, entries only with a 4 s gap, no gridlock removals; drains at 35/min; semis fit; lone-car delay < 5 s; beats the all-way stop by more than 2× at light demand (LOS A/B on the stop table).

## Scoring (2026-11-30; PRD §9.2, D11 taken over from Dev)
**Question it answers:** did the player's layout make traffic better than the real one?

**Shadow baseline.** `LoadMessage.baseline` (new, optional) carries the compile of the scenario with every element on "Current". The host builds a second `Sim` from it with the same preset and seed, and steps it in lockstep with the edited run, `skip` included. Every `metrics` message carries `scores` (new, optional `Metrics.scores`). Ticks and stats still come only from the edited run. Without a baseline, every part is 50 and `scores.baseline` is null. A broken baseline posts an `error` prefixed with `baseline:`. Cost: about 2× CPU.

**The formula** (`score.ts`), on running totals since load at the same sim time:
`part = 50 + 50 · clamp(log2(baseline / edited), −1, 1)` for lower-is-better measures (the ratio flips for higher-is-better). 50 = no change, half as bad = 100, twice as bad = 0. Symmetric and easy to say out loud.

| Score | Part (weight) | Measure | Floor |
|---|---|---|---|
| Efficiency | delay (50%) | total vehicle delay incl. on-map and waiting (`Sim.totalDelaySec`) | 0.05 veh-h |
| | throughput (25%) | trips finished | 5 |
| | LOS (25%) | share of busy nodes (≥ 20 served) at LOS D or better | 0.05 |
| Happiness | travelTime (40%) | mean TTI (trip time incl. entry wait ÷ free flow) | 0 |
| | stopped (40%) | mean stopped s per finished trip | 1 s |
| | penalties (20%) | 5 × gridlock removals + parking failures + vehicles waiting to enter | 20 |

- Overall = the mean of the two.
- **Floors** are added to both sides so near-zero values don't swing a part: one gridlock removal against none puts penalties at about 34, not 0.
- `ready` stays false until both runs have finished 20 trips (about 5 min into morning).
- `Sim.tripTotals` keeps running TTI and stopped totals, because `takeCompleted()` drains.
- No bike/transit bonus: the engine never sees those lanes. The UI can add one.

**Results (test grid, tuned morning, 30 min, seeds 1–3):**

| Edit | Delay change | Efficiency | Happiness | Overall |
|---|---|---|---|---|
| none | 0% | 50 | 50 | 50 |
| n01 roundabout | −33% | 65 | 79 | 72 |
| e1b left-turn lane | −22% | 59 | 68 | 63 |
| n22 roundabout | −12% | 55 | 59 | 57 |
| eF3 left-turn lane | +2% (mixed) | 49 | 50 | 50 |
| **n02 protected left (the trap)** | **+18%** | **43** | **39** | **41** |

Throughput barely moves: the grid is demand-limited, so nearly everyone finishes either way. Delay and stopped time carry the score. `trap.ts` now prints E/H/O per edit.

**Tests (`test/score.test.ts`):** the math (50 when equal, 0/100 at 2×, clamping, floors, `ready`); the unedited layout scores exactly 50; the n02 trap scores below 45 overall, and e1b above 55 and the n01 roundabout above 60 in efficiency, in every seed; the host steps both runs together, scores without a baseline, reports a broken baseline as an error, and is deterministic.

## Lanes (decision, 2026-11-23)
- Each lane is its own path, so a vehicle's lane is just its path. **No mid-block lane changes** (PRD §1/§8.3).
- Vehicles choose lanes **at intersections** via connectors (PRD §7.4 rule 4) and the routing cost, which includes congestion, so traffic spreads across lanes. This matters for the added-lane trap: a new lane only helps if vehicles use it.
- Sashank's "road chunks with car-sized slots" idea was discussed and deferred: it would replace the continuous IDM model and change the contract. A cheaper version for after the MVP: lane changes at checkpoints (~every 40 m) with a gap check using the existing leader lookup.

## Vehicle sizes (done, 2026-11-26)
- Contract landed in PR #7: `shared/vehicles.ts` (car 4.5 m, box truck 9 m, semi 18 m) is the single source of truth for lengths. Type code goes in tick `flags` bits 3–4 (`withVehicleCode` / `vehicleCodeOf`). Optional preset `vehicleMix` (`validateVehicleMix`, `vehicleMixOf`). Missing = all cars.
- Engine: `vehicles.ts` takes **length from shared** and keeps only driving behavior (truck: a 0.7, b 1.5, T 1.8 s, s₀ 2.5 m; semi: a 0.5, b 1.2, T 2.2 s, s₀ 3 m). Each `Car` has `params` and `type`. Gaps use the leader's length, entry checks use the new vehicle's length. `Sim` throws on an invalid `vehicleMix`.
- S7 must write `withVehicleCode(flags, vehicleCode(car.type ?? 'car'))` into each tick.
- Tests (`test/vehicles.test.ts`): lengths equal shared, flag round-trip, invalid mix rejected, follower sees a semi's 18 m across a path boundary, mixed traffic keeps a positive gap everywhere on a merge-free road (incl. mid-lane garage exits), type shares match the mix.
- Morning on the test grid with the PRD mix (90/8/2): 1214 finished vs 1232 all-cars, mean trip 164.5 s vs 142.5 s, entry queue 55.4 s vs 49.0 s.
- **Pre-S5 issue (fixed by S5's merge rules):** 1 gridlock removal with the mix. A box truck waiting to merge onto `eA1/b/0` kept getting cut off by newer cars from another approach (no merge conflicts yet), and a semi behind it passed 120 s stopped. S5's merge / FCFS rules should fix it; then tighten that test back to `gridlockRemovals === 0`.
- S5 must treat a connector as clear only when the vehicle's **tail** has left it, and "don't block the box" must reserve the full length.

---

## Results on the test grid

`npx tsx engine/test/run.ts --preset <p> --minutes 30`, default seed, **with S5 intersection control**:

| Preset | Requested | Finished | Waiting to enter at 30 min | Gridlock | Mean trip | Free-flow | Travel time index | Stopped / trip | Entry queue |
|---|---|---|---|---|---|---|---|---|---|
| Morning | 1253 | 689 | 431 | 4 | 296.6 s | 33.2 s | 9.90 | 101.2 s | 100.0 s |
| Afternoon | 611 | 514 | 33 | 0 | 148.5 s | 30.9 s | 5.46 | 57.7 s | 6.3 s |
| Night | 1250 | 859 | 222 | 0 | 280.1 s | 40.5 s | 6.33 | 65.1 s | 102.6 s |

Before S5 (no control) morning finished 1232 with a travel time index of 4.14. Signals cut the test grid's capacity a lot.

- **Morning and night are over capacity** on the signalized test grid: hundreds of vehicles are still waiting to enter at 30 min. With arrivals switched off afterwards, everything drains (all 1253 / 1250 trips finish), so it's overload, not deadlock. **S10 must tune demand down** (or signal splits / offsets up).
- **Morning `parkingFailed` (328) happens while garages still have space:** vehicles waiting in entry queues already hold garage reservations (PRD §8.5 reserves at spawn), so free spaces run out on paper. Worth revisiting in S10 (e.g. reserve on entry instead of on request).
- Afternoon is light (25 veh/min) yet trips take ~5× free flow: several fixed 60 s signals per trip, no coordination. Offsets are an S10 knob.
- Earlier, pre-S5: the `park-g1` single-lane bottleneck and night garages emptying by minute 20 (both still true).

---|---|---|---|---|---|---|---|
| Morning | 1253 | 1232 | fill 730/730; then 331 `parkingFailed` | 142.5 s | 34.7 s | 4.14 | 49.0 s |
| Afternoon | 611 | 600 | ~80% full throughout | 52.4 s | 29.1 s | 1.90 | 1.1 s |
| Night | 1250 | 1222 | empty by minute 20 | 162.1 s | 43.8 s | 3.53 | 67.4 s |

- **Morning bottleneck (real, not a bug):** `park-g1` (400 spaces, largest, so most-chosen) is only reachable through a single-lane street with two 6.7 m/s turns: ~24 veh/min capacity vs ~25 demanded. The queue backs up 70+ vehicles onto the off-ramp. Traced the leader chain to confirm there's no cycle. Good candidate for an added-lane-trap demo.
- **Night (S10 tuning):** garages (657 cars at 90%) empty within 20 of 30 minutes, then only through traffic remains.
- These numbers will change a lot once S5 adds signals and conflicts.

---

## Contract history the engine depends on
- `flowstate-network` **v2** (PR #4): required `ConnectorPath.stop` (stop sign: all connectors at `allStop`, minor approaches at `yield`). Asked for by Sashank. Engine rejects v1.
- `CompiledPoint.type` is the `PointType` union (PR #4).
- **Roundabout ring format proposed (11/28, see S6).** Once he agrees, Dev updates `shared/network.ts` + PRD rule 10 and builds compile rule 10; engine side done.
- Asked Dev for `data/compiled/hard-case.compiled.json` alongside the planned hard-case scenario (5-way, roundabout, yield, curves), since the engine only reads compiled files.

## Schedule (PRD §13 as of PR #6)
| Date | Sashank |
|---|---|
| Mon 11/23 | S1, S2 ✅ (+ S3, S4 ✅ early) |
| Tue 11/24 | S3, S4 |
| Wed 11/25 | S5, S7 |
| Thu 11/26 | S8 |
| Fri 11/27 | S5, S9, **first integration** |
| Sat 11/28 | S10, **MVP on test grid** |
| Sun 11/29 | S10 (downtown) |

## S5 notes to self (done; kept for reference)
- Stop lines = stationary leader at the end of the incoming lane when the vehicle may not enter the connector (red/yellow, stop sign before its full stop, no gap).
- Signals: fixed-time 60 s cycle, green split ∝ incoming car lanes per phase, 3 s yellow, 1 s all-red, phases in array order. Permissive lefts yield via `yieldTo`.
- `stop: true` ⇒ come to a full stop first; `allStop` = first-come-first-served while no conflicting connector is occupied; `yield` = 4 s critical gap to conflicting major vehicles; `merge` = 3 s gap.
- Don't block the box: only enter a connector if the outgoing lane has room for the whole vehicle.
- Conflicts: a connector is occupied until the last vehicle's **tail** leaves it.
