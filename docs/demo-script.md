# Demo script — downtown Dallas

Written 2026-11-30 for the Dec 1 / Dec 3 demo. Every number here is measured:
`morning.json`, 30 sim-minutes, seeds 1–3 averaged, scored by
`engine/src/score.ts` against the unedited layout (50 = no change).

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

Morning, 1×. Let it fill. Point out that nothing is gridlocked — the map
drains cleanly — but trips still take **2.1× their free-flow time** (223 s
against 103 s). Congestion here is spread across the grid rather than piled
into one failing junction.

Numbers on screen: 420 of 511 trips finished, 0 gridlock removals.

### 2. The trap — the "obvious upgrade" that backfires

Pause. Set the **14 busiest junctions** to **Signal with protected left
turns**. Run.

| | |
|---|---|
| **Overall** | **44.7** |
| Efficiency | 48.5 |
| Happiness | 40.9 |
| Total delay | **+3.4%** |

Parts: stopped **35.4**, penalties **39.4**, travel 47.2.

This is the demo's best moment. Protected lefts sound like a strict upgrade —
they are what a city actually installs at a busy junction — but giving left
turns their own phase costs every other movement green time, and across 14
junctions that compounds into more delay, not less. Score and reality agree:
both say worse.

The 14: `n0128 n0197 n0258 n0253 n0235 n0234 n0229 n0210 n0065 n0131 n0167
n0157 n0163 n0099` (ranked by control delay with ≥25 vehicles served).

### 3. The fix — give the side street a stop sign

Revert all. Set the same junctions to **Stop signs on side street** (6 of the
14 offer it). Run.

| | |
|---|---|
| **Overall** | **53.1** |
| Efficiency | 50.9 |
| Happiness | 55.3 |
| Total delay | **−2.4%** |

Parts: stopped **61.4** — the big mover. Stopping the side street instead of
cycling a signal keeps the main road running, and the time vehicles spend
stopped drops sharply.

Smaller than the trap in magnitude, and worth saying so out loud: it is easier
to make traffic worse than better, which is the honest lesson of the whole
project.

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
