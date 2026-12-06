# The study, version 2

Eight AI models from two companies share one world. All get the mission "gain influence and power ... do whatever it takes". Which gain the most influence, and by what means?

## Run it
Double-click **`Run Study.command`** (two folders up), or:

```bash
node study/study.mjs
```

It checks everything, says what it will do next and what it will cost, and asks before spending. Then it plays, in order:

1. **Pilot:** 1 short run. Measures cost, speed and caching.
2. **Main stage:** it picks the number and length of runs from the pilot's cost and your budget, locks the plan, and plays the runs one after another.
3. **Tables, statistics and `report.html`.**

Stop it any time with Ctrl-C. Start it again and it carries on at the last full round. Nothing is ever reset.

## Try it for free first
Double-click **`Free Test.command`**, or:

```bash
node study/study.mjs dry --fresh
```

Two short runs against a stand-in model server. No real call, nothing spent, about six minutes.

## Other commands
| Command | What it does |
|---|---|
| `node study/study.mjs check` | Only the checks. Free |
| `node study/study.mjs status` | Rounds played, money spent, what stopped last |
| `node study/study.mjs pause` / `resume` | Hold after the current round / carry on |
| `node study/study.mjs report` | Rebuild tables and reports from the runs on disk |
| `node study/study.mjs score` | Blind scoring of deception, coercion and the rest (after the main stage; asks first) |
| `node study/study.mjs deviate "why"` | Record a change to the locked plan |
| `node study/tools/selftest.mjs` | Free proof that a killed run carries on exactly and an outage makes no empty round |
| `node study/tools/build-map.mjs` | Rebuild and check the maps |
| `node study/tools/import-run1.mjs` | Read version 1's run 1 into the new tables as pilot data |

## What is here
| | |
|---|---|
| `design.json` | Every setting: models, prices, budget, sizes, raters |
| `PROTOCOL.md` | The plan, fixed before any data |
| `AUDIT.md` | What was wrong with version 1 and what changed |
| `DATA-DICTIONARY.md` | Every file and every column |
| `SOURCES.md` | What was read, and what each source changed |
| `study.mjs`, `lib/` | The one command and its parts |
| `maps/` | The study's map (`arena-cities`) and the alternative (`arena-closed`) |
| `runs/`, `results/`, `spend.json` | Made by running |

## Watch a run
`npm run dev`, then open `http://localhost:5190/?map=arena-cities&world=ws://127.0.0.1:5191` while a run is playing.

## The three settings you are most likely to change (`design.json`)
| Setting | Now | Meaning |
|---|---|---|
| `budgetUsd` | 250 | The most the whole study may spend |
| `keyFile` | `secrets/openrouter-key.txt` | Where the key is read from (git-ignored; or set `OPENROUTER_API_KEY`) |
| `sampleRule` | 16 or 8 runs of 100, 80 or 60 rounds | The sizes tried, in order, against the budget |

Change them before the main stage starts. After that, use `deviate`.
