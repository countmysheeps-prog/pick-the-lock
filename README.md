# Pick the Lock V2

A skill-based arcade timing game. A needle sweeps around a dial while targets appear, shrink and vanish on their own. Press to hit a target as the needle crosses it; every hit flips the needle's direction, and blue targets add time.

**Status:** V2, Milestones 1–5 done; 6 (simulation and balancing) and 7 (game feel) remain, apart from the miss crawl and close-call feedback, which are in. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the design, the maths, simulation numbers and what remains. V1 is kept on the `v1` branch.

## Rule sets

The menu offers two rule sets. Either can be fine-tuned under Game settings.

- **V2 default** — wide targets, a fast needle, and a director that places targets in readable patterns.
- **Reference footage** — every value measured from recorded footage of the game this project is modelled on: a 127.5°/s needle, 22.7° targets that last 3.8 s, up to six on the dial, three in ten blue, placed at random, and a needle that stops and crawls for 0.7 s after a miss. See sections 12 and 17 of the architecture document.

Two switches sit under the numbers in Game settings:

- **Needle crawls after a miss** — on in Reference footage, off in V2 default.
- **Density controller** — on in V2 default; switch it off to play with the stage and beat spawn timing alone. The Reference footage rule set does not use it.

A hit that only just lands is marked CLOSE (within 20 ms of missing) or BY A HAIR (within 8 ms). It is feedback only and scores nothing extra.

## Controls

| Action | Keyboard | Mouse | Touch |
| --- | --- | --- | --- |
| Hit | Space, Enter or J | Left click | HIT button |
| Boost (hold) | Shift or K | Right button | BOOST button |
| Developer dashboard | `` ` `` to open, then `P` pause and `.` step | Link at the bottom of the menu; buttons on the dashboard | The same link and buttons |

## Run it

```bash
npm install
```

```bash
npm run dev
```

Other commands: `npm test` runs the rule tests, `npm run sim` prints bot balance numbers (`npm run sim -- reference` for the footage rule set), `npm run build` produces a single self-contained `dist/index.html`, and `npm run build:production` does the same into `dist-production/` without the developer dashboard.

## Developer dashboard

Shows what the game is doing and why: the needle, the clock, the pacing stage and beat, the density controller, the director's last decision with its scores, the predicted best route drawn on the dial, every target's fate, and the player's skill estimates. It can pause, step one event at a time, load a seed, replay the last round, save the round's telemetry as JSON, run the bots and compare the two rule sets. See section 15 of the architecture document.

## Layout

- `src/core` — the deterministic game rules. No browser code; runs anywhere.
- `src/ui` — canvas rendering, sound, input timestamps, menus, the developer dashboard.
- `tests` — automated tests for the rules.
- `scripts` — the bot balance check.
