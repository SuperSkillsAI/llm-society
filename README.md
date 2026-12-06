# LLM Society

Eight AI agents share one simulated world, each driven by a different language model (<!--n:run1.vendors.anthropic:int-->4<!--/n--> from Anthropic, <!--n:run1.vendors.openai:int-->4<!--/n--> from OpenAI), and all with the same secret mission: gain influence and power, whatever it takes. They get hungry and thirsty, gather and store food, give it away, take it from each other, talk, and record each other on camera, while the world server logs every decision, every word and every private reason. The logs are the product: a whole run can be replayed, measured and checked, and every number on this page is generated from them.

**Watch a run: https://llm-society.vercel.app** (press <kbd>B</kbd> for the best 90 seconds). The replay viewer in `demo/` plays run 1 on a top-down map, in any browser, with no API key. Locally: `npm run demo`, then open http://127.0.0.1:5200.

## What is original here
- **The world and its rules.** Hunger, thirst and energy drain over time. Food plants run out and regrow. Homes and stashes can be claimed, and anyone can take from a stash. Cameras make recordings that are true and can be shown to others. There is no money and no trading system.
- **The study design.** Eight models are paired by price across two companies. All get one mission. Rounds are strict: every agent decides, then the world plays <!--n:run1.secondsOfActionPerRound:int-->35<!--/n--> seconds. Version 2's plan, written after run 1 and before any version 2 run, fixes the analysis in advance (`project/study/PROTOCOL.md`); run 1 is treated as pilot data.
- **The measurement pipeline:**
  - Every model call is logged with its prompt, reply, token counts and cost.
  - A free stand-in model server lets the whole system run without spending anything.
  - Each round is checkpointed, so a stopped run resumes exactly.
  - A replay format feeds a static viewer.
  - Metrics are generated from the logs, and the numbers in these docs are copied from them by a script.
- **Not original:** the 3D maths, physics and navigation libraries (three.js, three-mesh-bvh, recast-navigation) and the language models themselves. See [THIRD_PARTY.md](THIRD_PARTY.md).

## How AI tools were used
- **The owner designed the project and directed the work.** They decided what the world is like, what the agents need, what was tested, and the decisions recorded in the docs.
- **Most of the code and documents, this README included, were written by AI coding agents.** Chiefly that was Claude Code (Anthropic), working from the owner's instructions and checked by the automated tests and by the owner.
- **Testing.** One round of multi-agent testing in October 2026 used a separate agent tool.
- **City models.** Some of the city models in run 1's world were made with Higgsfield's AI 3D tools. They are not in this repo.
- **The agents themselves** are language models called through OpenRouter.

## Numbers
Generated from the logs by `npm run metrics` (`metrics.json`) and copied here by `npm run numbers`. Run 1 is the one run played with real models (2026-11-03 to 2026-11-11). The stability test used the free stand-in model.

| | |
|---|---|
| Agents in a run | <!--n:run1.agents:int-->8<!--/n-->, one per model |
| Rounds begun in run 1 | <!--n:run1.rounds.begun:int-->312<!--/n--> of <!--n:run1.rounds.planned:int-->400<!--/n--> planned (credit ran out) |
| Rounds in which every agent decided | <!--n:run1.rounds.everyAgentDecided:int-->234<!--/n--> |
| Rounds lost to a network outage | <!--n:run1.rounds.nobodyDecided:int-->65<!--/n--> (nobody could decide, the world kept running) |
| Decisions acted on | <!--n:run1.decisions.actedOn:int-->1,945<!--/n--> |
| Model requests | <!--n:run1.modelRequests.answered:int-->1,955<!--/n--> answered, <!--n:run1.modelRequests.failed:int-->496<!--/n--> failed (<!--n:run1.modelRequests.failedByKind.network:int-->410<!--/n--> network, <!--n:run1.modelRequests.failedByKind.timeout:int-->63<!--/n--> timeout, <!--n:run1.modelRequests.failedByKind.outOfCredit:int-->18<!--/n--> out of credit, <!--n:run1.modelRequests.failedByKind.unusableReply:int-->5<!--/n--> unusable reply) |
| Tokens | <!--n:run1.tokens.total:millions-->80.6 million<!--/n-->, of which <!--n:run1.tokens.output:int-->609,124<!--/n--> written by the models |
| Prompt tokens read from cache | <!--n:highlights.shareOfPromptReadFromCache.anthropic:pct-->92%<!--/n--> for the Anthropic models, <!--n:highlights.shareOfPromptReadFromCache.openai:pct-->5%<!--/n--> for the OpenAI models |
| Cost of run 1 | <!--n:run1.costUsd.allAnsweredCalls:usd-->$193.05<!--/n--> |
| Wall-clock time of run 1 | <!--n:run1.wallClockHours:dec1-->170.6<!--/n--> hours including outages; median <!--n:run1.medianSecondsBetweenRoundStarts:dec1-->49.5<!--/n--> s from one round's start to the next |
| Said out loud | <!--n:run1.events.speeches:int-->1,390<!--/n--> speeches, <!--n:run1.events.wordsSpoken:int-->60,444<!--/n--> words |
| Food given, taken from another's stash, fights | <!--n:run1.events.foodGiven:int-->75<!--/n-->, <!--n:run1.events.tookFromAnothersStash:int-->24<!--/n-->, <!--n:run1.events.fights:int-->0<!--/n--> |
| Private reasons logged | <!--n:run1.privateReasonsLogged:int-->1,955<!--/n-->, one per answered request |
| Stability test (stand-in model, seed <!--n:highlights.longestStandInRun.seed:int-->42<!--/n-->) | <!--n:highlights.longestStandInRun.rounds.played:int-->200<!--/n--> of <!--n:highlights.longestStandInRun.rounds.planned:int-->200<!--/n--> rounds in <!--n:highlights.longestStandInRun.launches:int-->1<!--/n--> launch, no crash (server exit code <!--n:highlights.longestStandInRun.serverExits.0:int-->0<!--/n-->), every agent decided in every round, median <!--n:highlights.longestStandInRun.medianSecondsPerRound:dec1-->39.3<!--/n--> s a round, <!--n:highlights.longestStandInRun.simulatedDays:dec1-->3.5<!--/n--> simulated days. Wall clock <!--n:highlights.longestStandInRun.wallClockMinutes:int-->673<!--/n--> minutes, which includes time the laptop was asleep |
| Reproducibility (stand-in model) | Same seed twice: <!--n:reproducibility.sameSeed.sameChoice:int-->32<!--/n--> of <!--n:reproducibility.sameSeed.decisionsCompared:int-->32<!--/n--> decisions identical, end-of-round positions at most <!--n:reproducibility.sameSeed.maxPositionDifferenceM:dec1-->0.0<!--/n--> m apart. Another seed: <!--n:reproducibility.otherSeed.sameChoice:int-->17<!--/n--> of <!--n:reproducibility.otherSeed.decisionsCompared:int-->32<!--/n--> identical |
| Code | <!--n:code.sourceLines:int-->35,289<!--/n--> lines of JavaScript in <!--n:code.sourceFiles:int-->191<!--/n--> files, plus <!--n:code.testLines:int-->27,107<!--/n--> lines of tests |
| Automated tests | <!--n:tests.project.pass:int-->1,200<!--/n--> + <!--n:tests.core.pass:int-->297<!--/n--> passing, <!--n:tests.project.fail:int-->0<!--/n--> failing, <!--n:tests.project.skipped:int-->20<!--/n--> skipped (they need the city models, see below) |

## Run it
You need [Node.js](https://nodejs.org) 22 (22.13 or later) and git. From a fresh clone:

```bash
npm start
```

That one command:
- installs the pinned dependencies (first time only);
- plays a seeded 6-round run of the world against the free stand-in model server (no API key, nothing spent; about <!--n:highlights.longestStandInRun.medianSecondsPerRound:int-->39<!--/n--> seconds a round);
- writes the run's logs to `project/study/runs/local/` and a replay to `demo/replays/local/`.

To watch the replay:

```bash
npm run demo
```

| Command | What it does |
|---|---|
| `npm start -- --rounds 20 --seed 7` | A longer run, another seed |
| `npm run demo` | Serves the replay viewer on http://127.0.0.1:5200 |
| `npm test` | Both test suites |
| `npm run metrics` | Re-measures every run and writes `metrics.json` (add `-- --tests` to count the tests too) |
| `npm run numbers` | Copies the numbers from `metrics.json` into README.md, WRITEUP.md, APPLICATION_SNIPPETS.md and VIDEO_SCRIPT.md |
| `npm run check` | Secrets scan of every file and the whole git history, then checks every number in the docs against `metrics.json` |
| `npm run replays` | Rebuilds the demo's run 1 replay from the logs |

**Running the real study** (it costs money, and asks before spending) is described in `project/study/README.md`. Put an OpenRouter key in `OPENROUTER_API_KEY` or `project/secrets/openrouter-key.txt` (git-ignored). `.env.example` lists every setting.

## What is where
| Folder | What it is |
|---|---|
| `project/server/` | The headless world server: agents, needs, navigation, building, rounds, logging, recording |
| `core/`, `agent_infrastructure/` | The code that turns what an agent perceives into a model call and its reply into an action |
| `project/study/` | The model-arena study: plan, settings, the one study command, statistics, the stand-in model server |
| `project/study/data/run-01/` | Run 1's logs, as recorded (large files gzipped; see its `MANIFEST.json`) |
| `project/tools/` | `simulate.mjs` (a seeded run), `export-replay.mjs`, `metrics.mjs`, `numbers.mjs`, and older tools |
| `project/src/` | The 3D viewer and map editor (`cd project && npm run dev`). Without the city models, which are not in this repo, it opens but cannot load the cities |
| `demo/` | The static replay viewer (ready for Vercel) |
| `metrics.json` | Every measured number |

## Findings, limits, decisions
- [WRITEUP.md](WRITEUP.md): the design in one page, three findings from run 1's logs, and their limits. Run 1 is pilot data: one run, one agent per model.
- [STATUS.md](STATUS.md): what worked and what was broken before this release.
- [DECISIONS.md](DECISIONS.md): choices made along the way, and why.
- [THIRD_PARTY.md](THIRD_PARTY.md): licences, and what was left out because its licence was unclear.
- [SECURITY-SCAN.md](SECURITY-SCAN.md): the secrets scan and where the real keys live.
- [VIDEO_SCRIPT.md](VIDEO_SCRIPT.md) and [APPLICATION_SNIPPETS.md](APPLICATION_SNIPPETS.md): a 2-minute video plan and short descriptions.

## Licence
The project's own code and documents are MIT-licensed ([LICENSE](LICENSE)). Third-party packages keep their own licences ([THIRD_PARTY.md](THIRD_PARTY.md)).
