# Release checklist (v1.0)

| Check | Result | How to check it again |
|---|---|---|
| Clean clone runs with one command | PASS (2026-12-06): `git clone` into an empty folder, then `npm start`: dependencies installed, a 6-round seeded run played, replay written, exit 0, 3 min 17 s | `git clone <repo> x && cd x && npm start` |
| Secrets scan is clean (files and full history) | PASS: 451 files and the git history, no key, token or private key | `npm run check` |
| README numbers match metrics.json | PASS: every marked number in README, WRITEUP, APPLICATION_SNIPPETS and VIDEO_SCRIPT matches | `npm run check` |
| Demo loads on a phone | PASS: https://llm-society.vercel.app at 375 px wide, no sideways scroll, no errors, B plays rounds 40 to 75 | open the link on a phone |
| Tests pass | PASS: core 297 of 297; project 1,200 passing, 0 failing, 20 skipped (they need the city models) | `npm test` |
| Long headless run without a crash | PASS: 200 of 200 rounds, seed 42, one launch, server exit code 0, every agent decided in every round | `npm run simulate -- --rounds 200 --seed 42 --name stability-200` |
| Same seed gives the same run | PASS: 32 of 32 decisions identical, positions 0.0 m apart; another seed 17 of 32 | `project/tools/compare-runs.mjs` |
| Tag v1.0 | DONE | `git tag` |

## Only the owner can do this
- **Record the video** from `VIDEO_SCRIPT.md`. The demo is live at https://llm-society.vercel.app, and its visitor counter is on (Vercel Web Analytics, switched on 2026-12-06).
