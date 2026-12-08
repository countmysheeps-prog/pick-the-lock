# Pick the Lock V2 — Architecture and Implementation Plan

**Fixed physics. Independent target lifecycles. Evolving playfield. Intelligent opportunities. Genuine skill.**

V1 is parked on the `v1` branch. V2 lives on `v2`.

## 1. Where V2 stands

| Milestone | Status |
| --- | --- |
| 1. Deterministic core gameplay | Done |
| 2. Independent target ecosystem | Done |
| 3. Intelligent procedural generation | Done |
| 4. Dynamic pacing and density | Partly: time-based phase table with population and coverage ceilings. No pacing state machine, smoothing or hysteresis yet. |
| 5. Prediction and telemetry | Partly: exact single-step reachability, a full event log, session statistics, a debug overlay. No multi-step lookahead, skill estimator or telemetry export yet. |
| 6. Simulation and balancing | Not started, apart from a small bot script (`npm run sim`). |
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
| Spatial occupancy / DensityController metrics | `src/core/occupancy.ts` |
| PredictiveLookaheadEngine (single step) | `src/core/lookahead.ts` |
| IntelligentTargetDirector, PatternGenerator | `src/core/director.ts` |
| PacingDirector | Phase table in config (state machine pending, M4) |
| ReplayEngine | `src/core/replay.ts` |
| Random streams | `src/core/rng.ts` |
| InputEngine | `src/ui/main.ts` (timestamps) + debounce and cooldown in GameCore |
| FeedbackController | `src/ui/render.ts`, `src/ui/audio.ts` |
| Debug dashboard | `` ` `` key overlay in `src/ui/main.ts` |
| TelemetryEngine, PlayerSkillEstimator, SimulationEngine | Pending (M5, M6). `GameCore.log` and `allTargets` already hold the raw data. |

## 5. The event model

State changes only at discrete events, each processed at its exact timestamp:

- **Internal:** a target expiring, a spawn opportunity, the round ending.
- **External:** a press, or boost on/off.

Between events, the needle angle, every target's width and the time remaining are closed-form functions of time. Calling `advanceTo(t)` processes all internal events up to `t` in order, so it makes no difference whether frames arrive at 30 FPS, 120 FPS or after a half-second stall.

**Ordering when events share a timestamp:**

1. Round end. A press at exactly the end time does not count.
2. Target expiry. A target cannot be hit at the instant it expires.
3. Spawn opportunity.
4. Player inputs, in arrival order.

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

This is exact and O(1). It is used for the director's hard rule and the debug overlay, with normal speed, boosted speed, and either direction.

**When several targets are under the needle**, the smallest normalized error wins; ties go to the oldest target.

**A miss with more than one plausible target** (within three half-widths) records all of them and leaves the intended target empty.

## 7. Target generation

At each spawn opportunity the director:

1. Defers if the population or coverage ceiling of the current phase would be exceeded.
2. Builds the free space: the dial minus every target (padded by half the new width plus a margin) minus a zone around the needle (preparation time at boosted speed ahead, a small clearance behind).
3. Defers if there is no free space.
4. Samples candidate centres uniformly from the free space.
5. Rejects any candidate that a normal-speed player could not reach with a usable hit window before it expires or the round ends.
6. Scores the rest:
   `utility = pacing + variety + spread + strategic + boost − repetition − congestion`, each with a configurable weight.
7. Picks one by softmax sampling, so better candidates are likelier but the best is not always chosen.
8. Records the decision (pattern, preferred and actual distance, utility, rejections, predicted arrivals).

| Score | Meaning |
| --- | --- |
| pacing | Travel distance is close to what the current pattern wants |
| variety | Far from recently used positions |
| spread | Far from targets already on the dial |
| strategic | Arrives at a clearly different moment from existing targets, creating a choice |
| boost | Boosting would save meaningful time |
| repetition | Same travel distance as the previous spawn |
| congestion | Too many targets within 60° |

- **Complexity:** O(candidates × targets), about 24 × 5 per spawn.
- **Limitations:** uniform sampling means a pattern's preferred distance is honoured only when that part of the dial is free; scores are heuristics that have not been tuned against people.
- **Tested by:** every hard rule audited at every spawn over 200 bot sessions (more than 8,000 spawns) plus six extreme configurations.
- **Simpler alternative:** V1's rejection sampling. It cannot express patterns, choices or density limits.

**Pattern families** bias the next few spawns: `rapid` (short hops), `sweep` (long travel), `pingpong` (placed behind the needle, so it is ahead after the next reversal), `mixed` (short, medium, long in turn) and `choice` (quick successive spawns far apart, so targets coexist). The expiration-based decision pattern needs no code: it arises whenever an old and a fresh target coexist.

**Blue targets** come from a shuffle bag: one in every five. The director never looks at player performance.

## 8. Progression

A fixed table keyed on elapsed time, identical for every player:

| Phase | From | Targets (min–max) | Coverage ceiling | Spawn interval |
| --- | --- | --- | --- | --- |
| Introduction | 0 s | 1–2 | 25% | 1.1–1.5 s |
| Establishment | 8 s | 1–3 | 35% | 0.8–1.3 s |
| Developing | 20 s | 2–4 | 45% | 0.6–1.1 s |
| Advanced | 40 s | 2–5 | 50% | 0.45–0.9 s |

The population is not forced to these numbers. It emerges from spawn rate, lifetimes and how fast the player clears targets; the table only sets ceilings and a refill floor.

## 9. First simulation numbers

`npm run sim` (60 sessions per bot, default settings). The bots press near the middle of the window with Gaussian noise; they are far steadier than people, so treat the figures as relative.

| Bot | Score | Round length | Longest | Accuracy | Hits/s | Time recovery | Avg targets | Expired |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Sloppy | 383 | 41.5 s | 48.0 s | 78% | 0.92 | 0.27 | 2.39 | 12% |
| Average | 581 | 47.3 s | 54.0 s | 94% | 1.22 | 0.36 | 2.05 | 5% |
| Sharp | 807 | 53.9 s | 61.5 s | 99% | 1.49 | 0.44 | 1.78 | 2% |
| Near-perfect, always boosting | 1291 | 68.3 s | 76.5 s | 100% | 1.89 | 0.56 | 1.58 | 0% |

Readings:

- Skill separates clearly: the best bot scores about 3.4 times the weakest.
- Time recovery stays well below 1, so rounds end even for a near-perfect player.
- A denser configuration (12 targets, slow shrink) did produce an endless round in testing. `maxSessionMs` and `maxRemainingMs` exist as explicit, visible limits for that reason; both are off by default.
- Strong players clear targets as fast as they appear, so the dial stays sparse for them. Whether that is desirable is a design question for M4.

## 10. Confirmed requirements versus proposals

**Confirmed and implemented:** two fixed speeds; yellow and blue targets; reversal on every hit; per-target shrinking and expiry; spawning independent of hits; miss cooldown with no queueing; countdown with blue extensions; immutable per-round configuration; timestamp-based hit evaluation; seeded, separated random streams; deterministic replay; expiry is not a miss.

The reference footage (section 12) now answers what the original does for spawn frequency, population, colour share and density. Those measurements are available as a rule set; the V2 defaults below are unchanged.

**Proposals made here, to confirm:**

1. Phase table values (section 8) and all numbers in section 11.
2. The seven scoring features and their weights.
3. The five pattern families and their distance bands.
4. Blue share of one in five by shuffle bag.
5. Yellow and blue start at the same width.
6. Hit grades (GOOD / GREAT / PERFECT) shown as feedback with no bonus points.
7. Rear clearance: a new target may appear close behind the needle, because it only becomes reachable after a hit and reversal.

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

**How the preset expresses this.** The spawn ramp is a table of 2-second phases, each with a fixed interval taken from the measured line, a ceiling of six and no refill floor; a final "Full dial" phase sets the floor to six so a freed slot is refilled after 30 ms. All seven placement weights, the separation margin, both needle clearances and the arrival-window rule are zero, which reduces the director to uniform placement. Pattern interval scales are 1 so they cannot stretch the rhythm. Blue is 3 in a bag of 10. The only engine change needed was to allow a refill floor of zero.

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
| Sharp | 279,983 | 154.5 s | 95% | 1.74 | 0.76 | 4.69 | 31% |
| Near-perfect, always boosting | 1,624,500 | 600 s (cap) | 99% | 2.71 | 0.95 | 5.60 | 24% |

The footage player sits next to the sharp bot: 97% accuracy, 1.4 hits/s, time recovery 0.72, 31% of targets expired, 148,000 points in 108 s. The same timing noise that gives the average bot 94% accuracy on V2 defaults gives 78% here, which is the size of the difference in tightness. A near-perfect bot never runs out of time with these values, so the round-length limit matters for this rule set.

## 13. Testing

`npm test` runs 56 tests. `tests/presets.test.ts` covers the rule sets: validity, the measured values, the spawn ramp, the empty-dial and full-dial behaviour, the ceiling of six, no overlaps and the blue share. `tests/core.test.ts` covers: needle motion, independent lifecycles, expiry, scheduler behaviour and deferral, hit boundaries, cooldown, simultaneous-event ordering, time economy and limits, frozen configuration, occupancy maths, reachability maths checked against the real shrinking edges, stream independence, replay and frame-rate determinism, a 200-session generation audit, and seven stress runs (six extreme configurations and the reference rule set).

Not covered by `npm test`: the browser input path and rendering (checked with a scripted browser round during development) and audio.
