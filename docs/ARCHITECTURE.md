# Pick the Lock — Architecture and Implementation Plan (V1)

Development philosophy: **fixed rules, intelligent challenges, controlled randomness, genuine mastery, exceptional game feel.**

## 1. Technical environment

The repository started empty, so the stack was chosen for this project:

| Choice | Why |
| --- | --- |
| TypeScript, no game engine | The game is one dial. An engine would add weight and put a frame loop between the input and the rules. |
| Canvas 2D rendering | Enough for arcs, a needle and particles at any refresh rate. |
| Vite | Dev server and a single self-contained `dist/index.html` build. |
| Vitest | Unit and integration tests run headless in Node against the real rules. |

The game core (`src/core`) has no browser dependencies. The same code runs in the browser, in tests, and later in the headless simulator, so a simulation can never drift from the real rules.

## 2. Module map

| Spec module | Location | Status |
| --- | --- | --- |
| GameConfiguration | `src/core/config.ts` | Done (M1) |
| GameCore, TimeManager, ScoringEngine | `src/core/game.ts` | Done (M1). Time and scoring are a few lines each; they stay inside GameCore until they grow. |
| NeedleController | `src/core/needle.ts` | Done (M1) |
| HitDetectionEngine | `src/core/hitDetection.ts` | Done (M1) |
| TargetDirector | `src/core/targetDirector.ts` | Interface + `BasicDirector` (M1). Candidate scoring arrives in M2. |
| ReplayEngine | `src/core/replay.ts` | Done (M1) |
| Seeded random streams | `src/core/rng.ts` | Done (M1) |
| InputEngine | `src/ui/main.ts` (timestamps) + debounce and cooldown in GameCore | Done (M1) |
| FeedbackController | `src/ui/render.ts`, `src/ui/audio.ts` | Basic (M1), polish in M6 |
| DebugDashboard | `` ` `` key overlay in `src/ui/main.ts` | Minimal (M1), grows with each milestone |
| PatternGenerator | — | M2 |
| PacingDirector | — | M3 |
| TelemetryEngine, PlayerSkillEstimator | — | M4. The event log in GameCore already carries the raw data. |
| SimulationEngine | — | M5 |

Dependency rule: `src/ui` imports `src/core`; `src/core` never imports `src/ui`.

## 3. The core design decision: event-driven, analytical time

The game state changes only when a **timestamped input** arrives or the round ends. Between events, everything is a pure function of time:

```
angle(t)     = wrap360(angle0 + direction × speed × (t − t0))
width(t)     = max(minWidth, initialWidth − t × shrinkRate)
remaining(t) = endTime − t
```

A hit, a boost change or a reversal starts a new segment (`angle0`, `t0`) at the exact input timestamp, which keeps the angle continuous.

- **Problem solved:** frame-rate dependence. A 12° target at 360°/s is crossed in 33 ms, about two frames at 60 FPS. Per-frame collision checks would miss or mis-time it.
- **Why it fits:** needle motion is piecewise linear, so the exact position at any instant is one multiplication.
- **Complexity:** O(1) per query, O(targets) per press (at most four targets).
- **Limitations:** accuracy is bounded by the browser's input timestamp (`event.timeStamp`, typically sub-millisecond on desktop, coarser on some mobile browsers) and by hardware latency, which the `latencyOffsetMs` setting compensates for.
- **Tested by:** the same recorded inputs replayed at 30, 60 and 120 FPS and with frame drops must give identical logs.
- **Simpler alternative:** a fixed-timestep loop. It would still quantise inputs to the step size, so it was rejected.

Inputs are processed in arrival order. An input stamped slightly earlier than one already processed is clamped forward to that time, so state never runs backwards. A round is fully described by `{config, seed, inputs}` and replays exactly.

## 4. Mathematical conventions

- Units are degrees, degrees per second and milliseconds. Angle 0 is the top of the dial; positive is clockwise.
- **Hit test:** `|shortestDelta(targetCentre, needleAngle)| ≤ width / 2`, edge inclusive.
- **Angular error** is signed along the direction of travel: negative is early, positive is late. **Timing error** is `angularError / speed`.
- **Normalized error** is `|angularError| / (width / 2)`: 0 centre, 1 edge, above 1 a miss.
- **Hit window** is `width / speed`. With defaults: 222 ms normal and 111 ms boosted at the start, 67 ms and 33 ms at minimum width.
- **Travel time** is `directedDistance / speed`, where directed distance is measured in the needle's current direction.
- **Shrinking** depends on elapsed gameplay time only, so blue time bonuses never widen targets. All targets on the dial share the current width and shrink visibly and continuously; the drawn arc is always exactly the hit area.
- **Several targets under the needle:** the smallest normalized error wins, then the lowest target id.

## 5. Target generation in Milestone 1

`BasicDirector` uses constrained rejection sampling: draw a travel distance, reject it if it breaks a hard rule, otherwise accept.

Hard rules: the target is never under the needle, cannot be reached sooner than the preparation time even when boosting, and never overlaps another target. A soft rule avoids repeating nearly the same distance twice in a row. Target colour comes from a shuffle bag (one blue in every five by default), which guarantees a steady blue supply without streaks or droughts.

- **Complexity:** O(attempts × targets), at most 24 × 4 per spawn.
- **Limitation:** it has no notion of rhythm, patterns or pacing. That is the purpose of M2 and M3, which plug in behind the same `TargetDirector` interface.
- **Tested by:** more than 5,000 spawns over 150 seeds checked against every rule.

## 6. Confirmed requirements versus proposals

**Confirmed and implemented in M1:** two fixed speeds, yellow and blue targets, direction reversal on every hit, continuous shrinking with a floor, miss cooldown with no input queueing, countdown timer, blue time extension, configurable values locked per round, timestamp-based hits, seeded randomness with separate streams, results screen.

**Optional modules, on by default, each with a switch or weight in the config:**

- Precision grading (GOOD / GREAT / PERFECT) with bonus points of 0 / 2 / 5.
- Streak counter, with sound and visual feedback only. No score multiplier.

**Provisional decisions to confirm:**

1. Targets shrink while on the dial, rather than keeping the width they spawned with.
2. One target on the dial at a time. The engine supports up to four; M3 uses that for strategic choices.
3. A missed press is the only penalty. Letting the needle pass a target costs travel time and nothing else.
4. Missed targets never expire.
5. There is no cap on banked time. With the defaults a round stays finite: breaking even needs about 2.5 hits per second (one blue in five, 2 s each), and average travel allows about 2 per second even when boosting. Other settings can make rounds endless, so M5 simulation will check whether a cap is needed.
6. Personal bests are stored per settings combination, in the browser only.

## 7. Provisional default values

Every value lives in `src/core/config.ts`. None has been tuned yet; M5 exists to tune them.

| Value | Default | Value | Default |
| --- | --- | --- | --- |
| Normal speed | 180°/s | Miss cooldown | 600 ms |
| Boosted speed | 360°/s | Yellow points | 10 |
| Starting time | 30 s | Blue points | 10 |
| Initial width | 40° | Blue time bonus | 2 s |
| Minimum width | 12° | Blue share | 1 in 5 |
| Shrink rate | 0.5°/s | Spawn distance | 60°–300° |
| Preparation time | 120 ms | Debounce | 20 ms |

## 8. Milestones and dependencies

```
M1 Core prototype ──► M2 Target generation ──► M3 Pacing
        │                      │
        ├──► M4 Telemetry and skill model ──► M5 Simulation and balancing
        └──► M6 Game feel (can start any time; final tuning after M5)
```

- **M2** needs M1's director interface and random streams.
- **M3** needs M2's pattern library to have something to schedule.
- **M4** needs only M1's event log.
- **M5** needs M4's metrics to report on, and M2/M3 to have patterns worth measuring.
- **M6** polish is independent, but its difficulty-facing numbers wait for M5.

## 9. Testing

`npm test` runs 24 tests covering the critical cases in the specification: angle wrapping, constant speeds, boost continuity, single reversal per hit, cooldown and blocked inputs, constant shrink with a floor, blue rewards, boundary hits, deterministic multi-target resolution, game over, frozen configuration, stream independence, replay determinism, frame-rate independence and placement constraints.

Not yet automated: the browser input path (checked by a scripted browser round during development, not part of `npm test`) and audio.
