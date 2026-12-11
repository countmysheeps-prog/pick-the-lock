# Pick the Lock V2 — Architecture and Implementation Plan

**Fixed physics. Independent target lifecycles. Evolving playfield. Intelligent opportunities. Genuine skill.**

V1 is parked on the `v1` branch. V2 lives on `v2`.

## 1. Where V2 stands

| Milestone | Status |
| --- | --- |
| 1. Deterministic core gameplay | Done |
| 2. Independent target ecosystem | Done |
| 3. Intelligent procedural generation | Done |
| 4. Dynamic pacing and density | Done (section 8) |
| 5. Prediction and telemetry | Done (sections 13 to 15) |
| 6. Simulation and balancing | Not started. The four simple bots (`npm run sim`, and the dashboard's bot buttons) are a relative check only. |
| 7. Premium game feel | Not started beyond the V1 feedback layer. |

## 2. What changed from V1

| Area | V1 code | V2 |
| --- | --- | --- |
| Shrinking | One global width from elapsed game time | Each target shrinks from its own birth |
| Expiry | None | Each target is removed when its width reaches the expiry width; this is its own event, never a miss |
| Spawning | Only after a hit | Independent scheduler: timed intervals, refill when the dial is too empty, deferral when no valid spot exists |
| Game state changes | Only on player input | Also on expiry and spawn events, each at its exact timestamp |
| Target placement | Rejection sampling | Free-space analysis, candidates, hard rules, weighted scoring, softmax selection |
| Difficulty | Global shrink | Growing population and coverage ceilings by phase |
| Precision bonus points | +2 / +5 | Grades kept for feedback and statistics; bonus points default to 0 (no extra scoring rules without approval) |

The V1 `BasicDirector` and global-width code were removed; needle, angle maths, random streams and replay carried over.

## 3. Technical environment

TypeScript, Canvas 2D, Vite (single-file build), Vitest. No game engine: one dial does not need one, and an engine's frame loop would sit between the input and the rules.

`src/core` has no browser code. The browser, the tests and the bot script all run the same rules.

## 4. Module map

| Spec module | Location |
| --- | --- |
| GameConfiguration | `src/core/config.ts`; named rule sets in `src/core/presets.ts` |
| GameCore, GameClock, SpawnScheduler, ScoringEngine, TimeEconomyManager | `src/core/game.ts` (each is a few lines; they share one event loop and stay together until they outgrow it) |
| NeedleController | `src/core/needle.ts` |
| TargetLifecycleManager | `src/core/targets.ts` + lifecycle handling in `game.ts` |
| HitDetectionEngine | `press()` in `src/core/game.ts`, geometry in `src/core/angles.ts` |
| Spatial occupancy | `src/core/occupancy.ts` |
| DensityController | `src/core/density.ts` |
| PredictiveLookaheadEngine | `src/core/lookahead.ts` |
| IntelligentTargetDirector, PatternGenerator | `src/core/director.ts` |
| PacingDirector | `src/core/pacing.ts`; the stage and beat tables are in config |
| ReplayEngine | `src/core/replay.ts` |
| Random streams | `src/core/rng.ts` |
| InputEngine | `src/ui/main.ts` (timestamps) + debounce and cooldown in GameCore |
| FeedbackController | `src/ui/render.ts`, `src/ui/audio.ts` |
| TelemetryEngine | `src/core/telemetry.ts` |
| PlayerSkillEstimator | `src/core/skill.ts` |
| Debug dashboard | `src/ui/dev.ts`, overlay drawing in `src/ui/render.ts`; left out of production builds |
| Bots | `src/core/bots.ts` |
| SimulationEngine | Pending (M6) |

## 5. The event model

State changes only at discrete events, each processed at its exact timestamp:

- **Internal:** a target expiring, a stage starting or a beat ending, a spawn opportunity, the round ending.
- **External:** a press, or boost on/off.

Between events, the needle angle, every target's width and the time remaining are closed-form functions of time. Calling `advanceTo(t)` processes all internal events up to `t` in order, so it makes no difference whether frames arrive at 30 FPS, 120 FPS or after a half-second stall.

**Ordering when events share a timestamp:**

1. Round end. A press at exactly the end time does not count.
2. Target expiry. A target cannot be hit at the instant it expires.
3. Pacing change (a new stage or beat), so a spawn at the same instant already follows the new rules.
4. Spawn opportunity.
5. Player inputs, in arrival order.

An input stamped earlier than the core's clock is treated as happening at the clock time, and the recording stores that effective time. A round is fully described by `{config, seed, inputs}`.

- **Complexity:** each event is O(targets); at most a dozen targets.
- **Limitation:** input accuracy is bounded by the browser's event timestamps and hardware latency (`latencyOffsetMs` compensates).
- **Tested by:** one recorded input list replayed at 30, 60, 120 FPS and with frame drops must give identical logs.
- **Simpler alternative:** a fixed-timestep loop, rejected because it quantises inputs and expiry times.

## 6. Mathematics

Units: degrees, degrees per second, milliseconds. Angle 0 is the top of the dial, clockwise positive.

```
needle:    angle(t) = wrap360(angle0 + direction × speed × (t − t0))
target:    width(t) = max(0, initialWidth − (t − spawnTime) × shrinkRate)
           expireTime = spawnTime + (initialWidth − expireWidth) / shrinkRate
hit test:  |shortestDelta(centre, needleAngle)| ≤ width(t) / 2      (edge inclusive)
error:     angularError = shortestDelta(centre, needleAngle) × direction   (negative = early)
           normalizedError = |angularError| / (width(t) / 2)
time:      remaining(t) = startTime + timeAwarded − t
```

**Reachability against shrinking edges.** With needle speed `v`, shrink rate `r`, travel distance to the centre `d` and current half-width `h`:

```
entry after  (d − h) / (v − r/2)     the near edge retreats at r/2
exit after   (d + h) / (v + r/2)     the far edge approaches at r/2
window = exit − entry, cut short by expiry or the end of the round
margin = expireTime − entryTime
```

This is exact and O(1). It is used for the director's hard rule, the density measures, the lookahead and the dashboard, with normal speed, boosted speed, and either direction.

**When several targets are under the needle**, the smallest normalized error wins; ties go to the oldest target.

**A miss with more than one plausible target** (within three half-widths) records all of them and leaves the intended target empty.

## 7. Target generation

At each spawn opportunity the director:

1. Defers if the population or coverage ceiling in force (the stage's, as lowered by the current beat) would be exceeded.
2. Builds the free space: the dial minus every target (padded by half the new width plus a margin) minus a zone around the needle (preparation time at boosted speed ahead, a small clearance behind).
3. Defers if there is no free space.
4. Samples candidate centres uniformly from the free space.
5. Rejects any candidate that a normal-speed player could not reach with a usable hit window before it expires or the round ends.
6. Scores the rest:
   `utility = pacing + variety + spread + strategic + boost − repetition − congestion`, each with a configurable weight.
7. Picks one by softmax sampling, so better candidates are likelier but the best is not always chosen.
8. Records the decision: pattern, preferred and actual distance, every score, the three best candidates, how many were rejected and why, predicted arrivals, and the delay chosen for the next spawn.

| Score | Meaning |
| --- | --- |
| pacing | Travel distance is close to what the current pattern wants |
| variety | Far from recently used positions |
| spread | Far from targets already on the dial |
| strategic | With a target already on the dial, does the order of play matter? Highest when only one order collects both, or when it is one or the other; lower when both orders work and one is merely quicker; a little extra when the two are different colours (points now, or time). |
| boost | Boosting would save meaningful time |
| repetition | Same travel distance as the previous spawn |
| congestion | Too many targets within 60° |

- **Complexity:** O(candidates × targets), about 24 × 5 per spawn. The strategic score adds two two-step arrival calculations per pair and is skipped when its weight is zero.
- **Limitations:** uniform sampling means a pattern's preferred distance is honoured only when that part of the dial is free; scores are heuristics that have not been tuned against people.
- **Tested by:** every hard rule audited at every spawn over 200 bot sessions (more than 8,000 spawns) plus six extreme configurations.
- **Simpler alternative:** V1's rejection sampling. It cannot express patterns, choices or density limits.

**Pattern families** bias the next few spawns: `rapid` (short hops), `sweep` (long travel), `pingpong` (placed behind the needle, so it is ahead after the next reversal), `mixed` (short, medium, long in turn) and `choice` (quick successive spawns far apart, so targets coexist; this pattern multiplies the strategic weight by 4 and halves the pacing weight, so its targets are placed for the decision they create). The expiration-based decision pattern needs no code: it arises whenever an old and a fresh target coexist.

**Blue targets** come from a shuffle bag: one in every five. The director never looks at player performance.

## 8. Pacing and density

Three layers shape a round. None of them looks at the player.

### Stages

A fixed table keyed on elapsed time, identical for every player. A stage sets hard ceilings.

| Stage | From | Targets (min–max) | Coverage ceiling | Spawn interval | Beats allowed | Density band |
| --- | --- | --- | --- | --- | --- | --- |
| Introduction | 0 s | 1–2 | 25% | 1.1–1.5 s | flow | none |
| Establishment | 8 s | 1–3 | 35% | 0.8–1.3 s | flow, choice | 0.7–1.3 |
| Developing | 20 s | 2–4 | 45% | 0.6–1.1 s | all four | 1.0–1.8 |
| Advanced | 40 s | 2–5 | 50% | 0.45–0.9 s | all four | 1.3–2.3 |

The population is not forced to these numbers. It emerges from spawn rate, lifetimes and how fast the player clears targets; the table only sets ceilings and a refill floor.

### Beats: the pacing state machine

Inside a stage the game moves between four short states. Each lasts a random time between its minimum and maximum, then hands over to one of its permitted successors that the stage allows. A new stage always opens with `flow`.

| Beat | Lasts | Spawn interval | Target floor / ceiling | Patterns favoured | Can be followed by |
| --- | --- | --- | --- | --- | --- |
| flow | 5–9 s | as the stage | as the stage | as the stage | choice, burst, breather |
| burst | 3–5 s | × 0.65 | floor +1 | rapid, pingpong | breather, flow |
| choice | 4–7 s | × 0.85 | floor +1 | choice | flow, burst, breather |
| breather | 2.5–4 s | × 1.5 | both −1 | sweep, mixed | flow, choice, burst |

- Every transition depends on elapsed time and the seed alone (its own random stream). The whole schedule of a round is fixed before the first press, and `pacingSchedule(config, seed)` returns it without running a game.
- A beat can lower a stage's ceiling but never raise it; the configuration rejects a positive ceiling shift.
- Stage starts and beat ends are events at exact timestamps (section 5), so they do not depend on spawn timing or frame rate.
- **Complexity:** O(1) per transition; about ten transitions per minute.
- **Limitations:** beats are short and only bias the director, so a beat is a tendency, not a guaranteed shape. Durations and weights are proposals that have not been tuned against people.
- **Tested by:** 60 seeds checked for durations, permitted transitions, stage whitelists and the flow opening; the schedule compared event for event against an idle round and a played round of the same seed.
- **Simpler alternative:** the stage table alone (what V2 had before). It gives a steady ramp with no rhythm inside a stage.

### Density controller

Density is not the number of targets: five slivers about to vanish are not five opportunities. `measureDensity()` describes the dial as a player can use it.

| Metric | Meaning |
| --- | --- |
| population, blue | Targets on the dial |
| coverage, free degrees, widest gap, evenness | How the dial is filled |
| reachable (normal / boosted / after a reversal) | Targets the needle can still get to |
| effective | Live opportunities in fresh-target equivalents: each reachable target counts by the share of a fresh target's hit window it will still offer on arrival |
| mean age, mean remaining life | How old the field is |

The controller keeps an exponentially smoothed `effective` (time constant 1.5 s) and switches the scheduler between two policies:

- **hold:** the stage's spawn interval as it is.
- **fill:** spawn intervals × 0.75, until the dial has recovered.

`fill` starts only when the smoothed value falls below the stage's band and ends only when it rises above it, and a policy is kept for at least 1 s, so it cannot flip back and forth. Stages without a band leave the controller off.

Why it exists: before it, a strong player cleared targets as fast as they appeared and played on a nearly empty dial (the near-perfect bot averaged 1.58 targets). The controller reads the playfield only. It never sees accuracy, score or any skill estimate, it applies the same rule to everyone, and all it can change is how soon the next spawn is attempted, inside the stage's ceilings. Needle speeds, shrink rate, target sizes and scoring are untouched.

- **Complexity:** O(targets) per sample. Sampled only at spawn opportunities, hits and expiries, never per frame.
- **Limitations:** a faster player still ends up with more targets offered over a round, because the dial empties faster. That is a consequence of clearing the dial, not a reading of the player, but it does lengthen strong rounds (section 9). The band values are proposals.
- **Tested by:** unit tests of the smoothing, hysteresis and dwell; every spawn of 12 rounds checked against the interval its stage, beat, pattern and policy allow; the same recording stepped at 7 ms and in one jump gives identical policy changes.
- **Simpler alternative:** no controller, accepting a sparse dial for strong players; or raising the refill floor, which is blunter and ignores how usable the targets are.

### Does the round evolve?

Averages over eight rounds of the sharp bot, from the telemetry (section 14):

| Stage | Average targets | Live opportunities | Share of time with a real choice |
| --- | --- | --- | --- |
| Introduction | 0.91 | 0.75 | 2% |
| Establishment | 1.71 | 1.22 | 57% |
| Developing | 2.83 | 1.70 | 90% |
| Advanced | 3.53 | 1.88 | 93% |

"A real choice" means at least two different targets worth going for next. The opening is timing alone; from the third stage the player is almost always choosing.

## 9. Simulation numbers

`npm run sim` (60 sessions per bot, default settings). The bots press near the middle of the window with timing noise; they are far steadier than people, so treat the figures as relative.

| Bot | Score | Round length | Longest | Accuracy | Hits/s | Time recovery | Avg targets | Expired |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Sloppy | 412 | 42.3 s | 49.5 s | 77% | 0.97 | 0.29 | 2.67 | 13% |
| Average | 681 | 50.2 s | 61.5 s | 94% | 1.35 | 0.40 | 2.64 | 9% |
| Sharp | 1,039 | 60.7 s | 75.0 s | 99% | 1.71 | 0.50 | 2.56 | 5% |
| Near-perfect, always boosting | 1,918 | 86.9 s | 105.0 s | 100% | 2.20 | 0.65 | 2.40 | 2% |

Before Milestone 4 the same bots scored 383, 581, 807 and 1,291 in 41.5, 47.3, 53.9 and 68.3 s, with 2.39, 2.05, 1.78 and 1.58 targets on the dial.

Readings:

- Every bot now plays on a similarly busy dial (2.4 to 2.7 targets). Before, the dial thinned out as skill rose.
- Skill separates more widely: the best bot scores about 4.7 times the weakest, up from 3.4.
- Rounds are longer for strong play, because a fuller dial offers more blue targets. Time recovery still stays well below 1, so rounds end even for a near-perfect player. Most of the change comes from the density controller: beats alone moved the near-perfect bot from 68 s to 74 s. A stronger controller setting was tried and rejected because it took that bot to 113 s.
- A denser configuration (12 targets, slow shrink) did produce an endless round in testing. `maxSessionMs` and `maxRemainingMs` exist as explicit, visible limits for that reason; both are off by default.
- Whether these round lengths feel right is a playtesting question.

## 10. Confirmed requirements versus proposals

**Confirmed and implemented:** two fixed speeds; yellow and blue targets; reversal on every hit; per-target shrinking and expiry; spawning independent of hits; miss cooldown with no queueing; countdown with blue extensions; immutable per-round configuration; timestamp-based hit evaluation; seeded, separated random streams; deterministic replay; expiry is not a miss.

The reference footage (section 12) now answers what the original does for spawn frequency, population, colour share and density. Those measurements are available as a rule set; the V2 defaults below are unchanged.

**Proposals made here, to confirm:**

1. Stage table values, beat durations and transitions, density bands and the fill factor (section 8), and all numbers in section 11.
2. The seven scoring features and their weights.
3. The five pattern families and their distance bands.
4. Blue share of one in five by shuffle bag.
5. Yellow and blue start at the same width.
6. Hit grades (GOOD / GREAT / PERFECT) shown as feedback with no bonus points.
7. Rear clearance: a new target may appear close behind the needle, because it only becomes reachable after a hit and reversal.
8. The density controller itself: spawning sooner when the dial has few live opportunities. It reads the playfield, not the player, but it does make strong rounds longer.
9. The lookahead's limits (three hits ahead, six routes kept, 120 ms between hits, a 40 ms minimum window) and the skill estimator's smoothing factors and confidence thresholds.

## 11. Numbers that need human playtesting

| Value | Default | Value | Default |
| --- | --- | --- | --- |
| Normal speed | 180°/s | Miss cooldown | 600 ms |
| Boosted speed | 360°/s | Yellow / blue points | 10 / 10 |
| Starting time | 30 s | Blue time bonus | 1.5 s |
| Target width | 40° | Preparation time | 150 ms |
| Shrink rate | 6°/s (6.7 s lifetime) | Minimum arrival window | 60 ms |
| Expiry width | 0° | Separation margin | 8° |

A fresh target gives a 222 ms window at normal speed and 111 ms boosted; a target with 2 s of life left gives 67 ms and 33 ms.

## 12. Rule sets and the reference footage

A rule set (preset) is a named set of configuration overrides, chosen on the menu. The engine is the same for all of them, and the core values can still be edited on top. Defined in `src/core/presets.ts`.

| Rule set | What it is |
| --- | --- |
| V2 default | The values in sections 8 and 11. |
| Reference footage | Every value measured from one complete recorded run of the game this project is modelled on. |

**How the footage was measured.** The clip is 30 fps and 3,459 frames long: a 108 s run, 220 targets, 148 hits. The dial was unwrapped into a time-by-angle map. The needle was fitted as a constant-speed zigzag, and each target's edges were measured at half brightness on every frame. Every hit was cross-checked two ways: the score rose by exactly 1,000 per hit (148 hits, 148,000 points) and the timer jumped by 1.5 s on each of the 52 blue hits.

| Value | Measured in the footage | V2 default |
| --- | --- | --- |
| Needle speed | 127.5°/s, constant (2.8 s per lap) | 180°/s |
| Boosted speed | Not seen; boost was never used. The preset uses 255°/s (V2's 2× ratio). | 360°/s |
| Target width at spawn | 22.7°, both colours | 40° |
| Shrink rate | 5.95°/s, the same all run; gone after 3.8 s | 6°/s (6.7 s) |
| Starting time | 30 s | 30 s |
| Blue time bonus | +1.5 s | +1.5 s |
| Blue share | 31% of spawns, no visible pattern | 1 in 5 by shuffle bag |
| Points | 1,000 per hit, any colour, no bonuses | 10 |
| Most targets at once | 6 | 2 to 5 by phase |
| Spawn rhythm | The gap between spawns starts near 1.5 s and closes by about 32 ms per second of play, reaching zero at about 46 s. From then on the dial is kept full: a hit is replaced within 1–2 frames. | A random interval per phase (section 8) |
| Placement | Uniform around the dial. Never overlaps a live target, but may sit flush against one, land where one was just hit, or appear beside the needle. | Director rules (section 7) |
| Miss | The needle crawls for about 0.7 s and loses 0.60 s of travel; the timer keeps running; no points lost. | 600 ms input lock |

How the player hit, for calibration: the median target was 14° wide when hit (a 110 ms window); half of all hits came within 39 ms of the needle entering; 14% landed within 1° (8 ms) of an edge; the hit area matches the visible edge to about 1°.

**How the preset expresses this.** The spawn ramp is a table of 2-second phases, each with a fixed interval taken from the measured line, a ceiling of six and no refill floor; a final "Full dial" phase sets the floor to six so a freed slot is refilled after 30 ms. All seven placement weights, the separation margin, both needle clearances and the arrival-window rule are zero, which reduces the director to uniform placement. Pattern interval scales are 1 so they cannot stretch the rhythm. Blue is 3 in a bag of 10. The only engine change needed was to allow a refill floor of zero. The preset's stages have no beats and no density band, so the pacing state machine stays in `flow` and the density controller stays off: Milestone 4 does not alter this rule set.

**Where the preset differs from the footage:**

1. A miss is V2's input lock (700 ms). The needle does not crawl; that would be a new rule.
2. Boosted speed is a guess.
3. A target cannot appear directly under the needle. About 5% of footage spawns did.
4. Blue comes from a shuffle bag, so the share is exact and long runs are rarer than in the footage, which had six blues in a row once.
5. After an expiry on a full dial the replacement arrives in 30 ms; the footage shows about 0.3 s.
6. The ramp moves in 2-second steps, at most 32 ms off the measured line.

**Bot numbers for the reference rule set** (`npm run sim -- reference`, 60 sessions per bot, rounds capped at 600 s):

| Bot | Score | Round length | Accuracy | Hits/s | Time recovery | Avg targets | Expired |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Sloppy | 21,317 | 39.5 s | 55% | 0.53 | 0.23 | 3.24 | 49% |
| Average | 48,550 | 51.5 s | 78% | 0.92 | 0.40 | 3.41 | 37% |
| Sharp | 280,017 | 154.4 s | 95% | 1.74 | 0.76 | 4.69 | 31% |
| Near-perfect, always boosting | 1,624,500 | 600 s (cap) | 99% | 2.71 | 0.95 | 5.60 | 24% |

The footage player sits next to the sharp bot: 97% accuracy, 1.4 hits/s, time recovery 0.72, 31% of targets expired, 148,000 points in 108 s. The same timing noise that gives the average bot 94% accuracy on V2 defaults gives 78% here, which is the size of the difference in tightness. A near-perfect bot never runs out of time with these values, so the round-length limit matters for this rule set.

## 13. Prediction

All prediction is closed-form arithmetic on the same formulas as section 6. Nothing is simulated frame by frame.

**Reachability and expiry.** `reach()` answers, for one target: when would the needle enter and leave it at normal speed, boosted, and after a reversal, counted from the moment a press is possible again (the end of a miss cooldown) and no later than the end of the round. From that it names the target's fate:

| Fate | Meaning |
| --- | --- |
| comfortable | Reachable at normal speed with a roomy window |
| tight | Reachable at normal speed, but the window is under twice the minimum |
| boost-only | A normal-speed needle arrives too late or to a sliver; boosting gets there in time |
| reverse-only | Out of reach this way round, but reachable if a hit turns the needle first |
| lost | Will expire before the needle can reach it |

**Short-horizon lookahead.** `outlook()` searches the next few successful hits. For every target that could be hit first it runs a small beam search: after each hit the needle reverses from where it was pressed, and the remaining targets are re-evaluated at their own shrunken sizes, at both speeds. Routes are ranked by more hits, then more blue, then finishing sooner. It reports:

- one best route per possible first target;
- how many different targets could sensibly be taken next;
- whether the choice of next target changes which targets can still be collected (a real trade-off);
- the time lost by taking the second-best start;
- when the earliest hit could land.

Uses: the dashboard's predicted routes, the telemetry's measure of strategic depth, the judgement of a player's choices, and an optional planning bot. The director itself uses only the two-target version (`pairOrder`), once per candidate.

- **Complexity:** at most `targets × speeds` first steps, then `depth × beam × targets × speeds` arrival calculations for each, never more than `maxEvaluations` (4,000). Measured: 46 calculations and 26 µs with three targets, 346 and 73 µs with six.
- **Limitations:** it assumes centred presses and one speed per leg, with boost switched only at a hit. It ignores targets that have not spawned yet and treats a miss as never happening. It is a planning aid, not a prediction of what a person will do.
- **Tested by:** five hand-built fates; a hand-built trade-off; the cooldown and reaction limits; the budget cap; agreement with an exhaustive search (300 random dials of two to five targets: never more hits than exhaustive, never more than one fewer, equal in over 95%); and an end-to-end check in which the best route is played into the real game and every predicted hit lands on the predicted target at the predicted angle.
- **Simpler alternative:** single-step reachability only (what V2 had). It cannot say whether an order of play matters. Monte Carlo tree search and learned models were not considered: the beam already matches exhaustive search at this size.

**Is there strategic depth to find?** A bot that follows the lookahead's best route instead of taking the nearest target, same timing noise, 12 rounds each, capped at 300 s:

| Rule set and bot | Nearest target first | Lookahead route |
| --- | --- | --- |
| V2 default, average | 68 hits in 50 s | 72 hits in 52 s |
| V2 default, sharp | 95 hits in 57 s | 124 hits in 67 s |
| Reference, average | 59 hits in 58 s | 45 hits in 52 s |
| Reference, sharp | 306 hits in 167 s | 523 hits in 283 s |

Planning pays for an accurate player and costs an inaccurate one on the reference rule set, where the planned route goes for narrower targets that the noisy bot then misses.

## 14. Telemetry and skill estimation

**Telemetry** is built after the fact from the event log (`buildTelemetry`), so recording it cannot affect a round. One JSON document per round (about 200 kB a minute, 20 ms to build):

| Part | Contents |
| --- | --- |
| session | Session id, start time, rule set, seed, software, configuration and generator versions, whether the round finished |
| config, recording | The full configuration and the inputs: enough to replay the round exactly |
| inputs | Every press: time, needle angle, direction, speed, cooldown state, targets on the dial, outcome, target, angular and timing error, normalised precision, target width and age, score, time left, stage and beat, how many targets were on offer and how good the choice was |
| boosts | Every hold of boost: start, end, duration, hits and misses during it |
| targets | Every target from spawn to removal: properties, the needle's position at spawn, time to reach it at each speed, outcome, width and age at the hit, passes of the needle with no press, and the director's full decision record |
| playfield | Sampled every 100 ms: population, coverage, free space, remaining life, reachable targets, live opportunities, share of time with a choice and with a trade-off, idle time, spawn and expiry rates, patterns, time per beat, time under the fill policy, deferrals and candidate rejections |
| stages | The same figures per stage |
| timeEconomy | Blue spawned, hit and expired, their rates, time gained, the recovery ratio, the closest call, and time spent at each level of remaining time |
| skill | The profile below |

A pass over a target with no press is counted but never called a mistake: skipping a target can be the right decision. A miss with more than one plausible target records all of them and names none. A choice is judged where the leg began (after the previous reversal, or when the target appeared if later), against the best start the lookahead found from there.

**Skill estimation** (`estimateSkill`) reads the input records and returns nine separate estimates, never a single number:

| Estimate | Meaning |
| --- | --- |
| normalPrecision, boostedPrecision | Closeness to the centre, 1 = dead centre, 0 = the edge |
| timingConsistency | Spread of timing error in ms; independent of target size and speed |
| timingBias | Average timing error in ms; negative = early |
| reversalAdaptability | Share of presses that hit when made within 500 ms of a reversal |
| prioritization | How the target taken compares with the best available start |
| timeManagement | Share of blue targets collected before they expired |
| boostEfficiency | Hits per second while boosting relative to normal speed |
| densityHandling | Share of presses that hit with three or more targets on the dial |

Each carries a long-term value and a recent value (exponential moving averages with factors 0.08 and 0.3, a plain mean until enough samples have arrived), the number of samples and a confidence label: none, low (under 8 samples), medium (under 25), high. Accuracy and timing error are also reported per context (normal or boosted, sparse or dense dial) together with the average hit window faced, so an easy context is not mistaken for skill. Presses ignored during a cooldown are left out.

The estimate is for analysis and the dashboard only. Nothing in the game reads it: the director's interface carries the playfield and the clock and nothing else, and a test asserts that.

- **Limitations:** one round gives few samples for the rarer estimates (confidence says so); prioritization is only as good as the lookahead's assumptions; the thresholds are proposals.
- **Tested by:** totals reconciled with the game's own summary; every number finite and the document valid JSON; the recording inside it replays to the same result; pass counting on a hand-built round; the averaging rule; context separation; a sloppy bot and a sharp bot are told apart; building telemetry leaves the game unchanged.
- **Simpler alternative:** session averages only (what V2 had). They cannot separate precision from decision-making, or recent form from the whole round.

## 15. Developer dashboard

Press `` ` `` or use the link at the bottom of the menu to open it; `` ` `` or its Close button hides it. On a wide screen the dial moves aside; on a narrow one the dashboard overlays it.

**Readout,** refreshed every frame from the live game: needle (angle, direction, speed, cooldown); time (left, played, recovery); pacing (stage, beat and when it ends, the rules in force); playfield (population, coverage, free space, widest gap, reachable counts, remaining life); density (live opportunities, smoothed value, band, policy); scheduler (next spawn, next event, deferrals); director (the last decision: pattern, wanted and actual distance, every score, the three best candidates, rejections, recent patterns); outlook (possible next targets, trade-off, best route); player (accuracy, last timing error, last ten presses); skill estimates with confidence; and a table of every target with its width, age, life left, time to reach at each speed, window and fate.

**On the dial:** each target is labelled with its id and time to expiry, coloured by fate; a dashed arc shows where the needle will be over the next second; the best route is drawn leg by leg, numbered, one ring per leg, thicker where it is boosted.

**Tools:**

| Tool | What it does |
| --- | --- |
| Pause / Resume (`P`) | Freezes game time; the readout stays live |
| Step (`.`) | Advances to the next game event (spawn, expiry, pacing change, or the next recorded input in a replay) |
| Seed | A number here is used for the next round; empty means random |
| Replay | Re-runs the last round from its recording, checks the result is identical, then plays it back on the dial |
| Save / Copy telemetry | The JSON document of section 14, for a finished round or the one in progress |
| Run bots | The four bots, 12 rounds each, on the settings currently on the menu |
| Compare | The same for both rule sets side by side, followed by a list of every setting that differs |

The dashboard only reads the game and asks the shell to pause, step or replay; it cannot change a rule. `npm run build:production` builds without it (the code is removed, not hidden) into `dist-production/`; the normal build keeps it for development.

## 16. Testing

`npm test` runs 89 tests in three files.

- `tests/core.test.ts`: needle motion, independent lifecycles, expiry, scheduler behaviour and deferral, hit boundaries, cooldown, simultaneous-event ordering, time economy and limits, frozen configuration, occupancy maths, reachability maths checked against the real shrinking edges, stream independence, replay and frame-rate determinism, a 200-session generation audit, and seven stress runs (six extreme configurations and the reference rule set).
- `tests/presets.test.ts`: the rule sets: validity, the measured values, the spawn ramp, the empty-dial and full-dial behaviour, the ceiling of six, no overlaps and the blue share.
- `tests/m45.test.ts`: the pacing state machine, the density measures and controller, what the director is told, target fates, the lookahead (including against exhaustive search and against the real game), telemetry, skill estimation and the configuration comparison.

Checked in a real browser during development, not by `npm test`: a played round with the dashboard open, pause and single-step, a seeded round, replay verification and playback, telemetry save and copy, the bot run and the comparison, and that the production build contains no dashboard. Not covered at all: audio, and how any of this feels to a person.
