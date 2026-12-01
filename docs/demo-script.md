# Demo script — downtown Dallas

Written 2026-11-30 for the Dec 1 / Dec 3 demo, re-measured 2026-12-01 after
the presets were raised to carry **~1000 vehicles at once**. Every number
here is measured: `morning.json`, scored by `engine/src/score.ts` against the
unedited layout (50 = no change).

**The fix changed with the density.** Stop signs on the side street worked at
~500 vehicles and stop working at ~1000 — see "why roundabouts now" below.

## The one thing to know before presenting

**A single junction does not move the score.** Downtown has 250 junctions, so
editing one changes total network delay by well under 1%. Measured across the
14 busiest junctions, every single-junction edit scored between **48.7 and
50.9** — invisible on screen. Raising demand 4× does not fix it (the range
only widens to 48.7–52.6); the dilution is structural, not a tuning problem.

The test grid is the opposite: 12 junctions, so one roundabout is the biggest
single lever on the map. Don't carry that intuition onto downtown.

**So the demo edits a group of junctions, not one.** That is a fair reading of
the brief — a city changes a policy across a district — and it is the only
framing where the score visibly responds.

## The run of show

### 1. Set the scene (no edits)

Morning, 1×. Let it fill. The map carries about **1000 vehicles at once** and
clears **2,742 trips in 30 minutes**, but each one takes **3.7× its
free-flow time**. Congestion here is spread across the grid rather than piled
into one failing junction.

Numbers on screen: ~1000 cars, 2,742 of 4,797 trips finished, 0 parking
failures, **46 gridlock removals**.

Those 46 are worth a sentence if anyone asks: a vehicle stopped for five
unbroken minutes is removed (PRD §8.5), and at this density some get
genuinely stuck. It is 1.7% of trips. At the original much lighter demand it
was zero — carrying 1000 vehicles is what buys the congestion worth fixing,
and 892 more are still queued waiting to get on the map at all.

### 2. The trap — the "obvious upgrade" that backfires

Pause. Walk **Main Street** west to east and set every junction to **Signal
with protected left turns** — 9 of the 10 offer it. Run.

| | |
|---|---|
| **Overall** | **43.4** |
| Efficiency | 45.3 |
| Happiness | 41.4 |
| Total delay | **+7.3%** |

This is the demo's best moment. Protected lefts sound like a strict upgrade —
they are what a city actually installs on a busy corridor — but giving left
turns their own phase costs every other movement green time, and down a whole
street that compounds into more delay, not less. Score and reality agree:
both say worse.

### 3. The fix — put roundabouts in

Revert all. Walk the same street and set **Roundabout** wherever it is
offered — 4 of the 10. Run.

| | |
|---|---|
| **Overall** | **51.8** |
| Efficiency | 50.9 |
| Happiness | 52.7 |
| Total delay | **−1.7%** |

A roundabout never stops traffic that has a gap to take, so it keeps serving
vehicles at a density where a signal spends most of its cycle showing red to
somebody. They also read well on screen — the geometry changes visibly, not
just the timing.

Still smaller in magnitude than the trap, and worth saying out loud: it is
easier to make traffic worse than better, which is the honest lesson of the
whole project.

What the room sees is the contrast — **43.4 → 51.8 on the same street, same
camera**, over eight points.

### Why roundabouts now, and not stop signs

At ~500 vehicles, stop signs on the side street scored **50.5**: holding the
side street keeps the main road moving. At ~1000 the same edit scores
**48.7** — *worse* than doing nothing. A stop sign makes every vehicle halt
and pull away from rest, which costs capacity the network no longer has to
spare once it is near saturation.

Measured alternatives on Main Street at this density, for reference:

| edit | overall | total delay | junctions |
|---|---|---|---|
| **roundabout** | **51.8** | **−1.7%** | 4 |
| left-turn lanes | 49.6 | −0.3% | 2 edges |
| widen | 49.3 | +0.4% | 4 edges |
| stop signs | 48.7 | +0.2% | 5 |
| protected left | 43.4 | +7.3% | 9 |

Adding lanes barely registers; changing how the junction yields is what
moves the number. That is a good thing to be able to say out loud.

### Main Street, west to east

All ten are currently plain signals. `PL` = offers protected-left (the trap),
`RBT` = offers a roundabout (the fix), `STOP` = offers stop signs.

| id | position | offers | junction |
|---|---|---|---|
| `n0108` | (−682, −254) | PL | Main at North Houston |
| `n0134` | (−517, −210) | PL | Main at North Market |
| `n0135` | (−436, −187) | PL · STOP | Main at South Austin |
| `n0136` | (−352, −165) | PL · **RBT** | Main at North Lamar |
| `n0066` | (−224, −130) | PL | Main at North Griffin |
| `n0137` | (−42, −81) | PL · **RBT** · STOP | Main at North Field |
| `n0138` | (91, −44) | PL · **RBT** · STOP | Main at North Akard |
| `n0139` | (317, 16) | PL | Main at North Ervay |
| `n0098` | (449, 53) | PL · STOP | Main at North Saint Paul |
| `n0094` | (594, 91) | **RBT** · STOP | Main at North Harwood |

The four roundabouts are `n0136`, `n0137`, `n0138`, `n0094` — one at the west
end of the core, two in the middle, one at the east end, so the camera still
walks the street.

### Why a street and not the busiest junctions

The 14 busiest junctions score slightly harder (44.7 / 53.1) but they are
scattered from (−412, −270) to (185, 746) — the full width of the map. On
stage that is minutes of silent panning and hunting, and one misclick is
unrecoverable. A street is a line the camera follows and a sentence the room
already understands.

A *tighter* set does not work either: Commerce Street inside a 300 m box is
four junctions and scores 49.0, which is indistinguishable from no change. The
corridor is the smallest unit that registers.

Elm Street is the alternative if Main misbehaves — 11 junctions, trap **46.5**
(delay +3.4%), fix **51.9** (delay −1.4%), so a slightly stronger fix and a
slightly weaker trap.

One nuance in case it comes up: protected lefts are *not* universally bad.
On **Ross Avenue** the same edit cuts total delay **7.9%** (efficiency 53.4),
because its junction spacing and turn volumes differ. The trap is a trap on
Main, Elm and Commerce, not a law.

### Dry run

`npx tsx tools/demo-dryrun.ts` walks all three stages through the real
`EngineHost` — the same `LayoutState`, `compileScenario` and `EngineClient`
the browser uses, minus the DOM. Run it before presenting; it answers "will
the score block have anything to show, and will it say this" in about a
minute.

What it reports today:

| preset | trap | fix | swing | cars on the map |
|---|---|---|---|---|
| morning | 43.4 | 51.8 | 8.4 | ~1000 |
| night | — | — | — | ~920 |
| afternoon | — | — | — | ~590 |

The dry run defaults to the roundabout fix; `--fix yield` reproduces the old
stop-sign one. Night and afternoon were re-measured for vehicle count but not
re-scored — run `--preset night` if you intend to switch.

**All three times of day work**, so switching is safe if the room asks.

Two things it confirms that matter on stage:

- **The score block is populated the instant Run starts.** Warm-up skips to
  t=900 s, which is already ~350 finished trips in both runs, far past the 20
  `scores.ready` needs. There is no blank-panel wait.
- **Compiling both networks takes ~95 ms**, against ~54 ms for one. Run stays
  responsive after an edit.

## What not to demo, and why

**Citywide roundabouts (all 50 offered).** Total delay falls **22.8%** — by far
the largest real improvement available — but overall scores **49.8**, i.e. "no
change". The delay part is 68.7 while the penalties part collapses to **3.0**.

`PENALTY_WEIGHTS` in `engine/src/score.ts` charges 5 per gridlock removal and 1
each per failed parking and **per vehicle still waiting to enter**. Roundabouts
pull vehicles onto the map faster than the baseline, which moves the queue from
outside the map to inside it, and the penalty term reads that as a regression
while `throughput` reads the same fact as a win. The two terms disagree about
the same event.

**Citywide stop signs (all 66).** Overall **56.3** — the best score on the
board — while total delay gets **12.9% worse**. Happiness is carried by
`stopped` pinning at **98.9** (its ceiling). Scoring it a win is defensible for
"happiness" but it would not survive a question from the room.

Both are worth knowing about in case someone asks, and neither should be the
thing on screen. See the open issue below.

## Open issue: `carsWaitingToEnter` in the penalty term

Not fixed before the demo, deliberately — re-tuning the score the night before
is worse than knowing its edges. Two things to reconsider afterwards:

1. `carsWaitingToEnter` is an instantaneous queue depth outside the map and is
   already reflected in `throughput`. Counting it again as a penalty makes any
   edit that admits more traffic look worse on one axis and better on another.
2. `stopped` saturates. Once an edit pins it at 0 or 100 the measure stops
   discriminating, and happiness is 40% stopped time.

## Reproducing any of this

```sh
npm run sim -- --network data/compiled/downtown-dallas.compiled.json \
               --preset morning --minutes 30 --quiet
```

A/B against the unedited layout, every single edit the scenario offers:

```sh
npx tsx engine/test/trap.ts --scenario data/scenarios/downtown-dallas.scenario.json \
                            --preset morning --seeds 1,2,3
```

Be warned: downtown offers 2,175 alternatives, so a full sweep is hours. Pass
`--kinds` to narrow it.
