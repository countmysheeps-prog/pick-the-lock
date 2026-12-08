# Pick the Lock

A skill-based arcade timing game. A needle sweeps around a dial; press to stop it on a target. Every hit flips the needle's direction, targets shrink as the round goes on, and blue targets add time.

**Status:** V1, Milestone 1 (core playable prototype). See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the design, the maths and the plan for the remaining milestones.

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

Other commands: `npm test` runs the rule tests, `npm run build` produces a single self-contained `dist/index.html`.

## Layout

- `src/core` — the deterministic game rules. No browser code; runs anywhere.
- `src/ui` — canvas rendering, sound, input timestamps, menus.
- `tests` — automated tests for the rules.
