# Pick the Lock V2

A skill-based arcade timing game. A needle sweeps around a dial while targets appear, shrink and vanish on their own. Press to hit a target as the needle crosses it; every hit flips the needle's direction, and blue targets add time.

**Status:** V2, Milestones 1–3 done, 4 and 5 partly. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the design, the maths, first simulation numbers and what remains. V1 is kept on the `v1` branch.

## Rule sets

The menu offers two rule sets. Either can be fine-tuned under Game settings.

- **V2 default** — wide targets, a fast needle, and a director that places targets in readable patterns.
- **Reference footage** — every value measured from recorded footage of the game this project is modelled on: a 127.5°/s needle, 22.7° targets that last 3.8 s, up to six on the dial, three in ten blue, placed at random. See section 12 of the architecture document.

## Controls

| Action | Keyboard | Mouse | Touch |
| --- | --- | --- | --- |
| Hit | Space, Enter or J | Left click | HIT button |
| Boost (hold) | Shift or K | Right button | BOOST button |
| Debug overlay | `` ` `` | | |

## Run it

```bash
npm install
```

```bash
npm run dev
```

Other commands: `npm test` runs the rule tests, `npm run sim` prints bot balance numbers (`npm run sim -- reference` for the footage rule set), `npm run build` produces a single self-contained `dist/index.html`.

## Layout

- `src/core` — the deterministic game rules. No browser code; runs anywhere.
- `src/ui` — canvas rendering, sound, input timestamps, menus.
- `tests` — automated tests for the rules.
- `scripts` — the bot balance check.
