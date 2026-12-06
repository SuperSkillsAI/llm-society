# What the sweep found

A full read of the project on 2026-11-12: the plan, the lab notebook, the study scripts, the world server, the brain code, and every log of run 1. Each finding has its evidence and what version 2 does about it. Nothing in the original folder was changed; all of this lives in the copy.

## The five that matter most

| | Finding | Evidence | In version 2 |
|---|---|---|---|
| 1 | **65 of run 1's 312 rounds were empty.** Nobody decided, but the world clock ran, so everyone's hunger and thirst kept draining. | Rounds 111-131, 165-207 and 235 hold 0 decisions. 410 calls failed with "HTTP 504 fetch failed" on 9 November (network down). Another 13 rounds were missing some agents. | A round is never played when a model cannot be reached. The world stays frozen, the agent is asked again, and if that keeps failing the run halts and carries on later at the same round. |
| 2 | **The OpenAI models were overcharged about fourfold** by a caching mismatch in our own code. | `gpt-6-astra` $91.50 against its price twin `claude-fable-5.1` $24.73. All four OpenAI models read only 4-6% of their prompt from cache; the Claude models read 90-92%. | The conversation is marked for caching for both companies. Estimated cost of a 100-round run: about $19, was about $40. The report warns if a model reads under half its prompt from cache. |
| 3 | **A restart lost what agents had in their heads.** What they had just heard, their last action's result, what they were doing, and recent events were kept in memory only. | Run 1 was started about 12 times. The runtime saved positions and needs, nothing else. | A checkpoint after every round holds all of it. A restart puts the run folder back to exactly that round. |
| 4 | **No log line carried a round number.** | `decisions.jsonl` and `actions.jsonl` have no `round`. Rounds had to be rebuilt from text lines in the transcript. | Every record carries its round and which start wrote it. One line per round goes to `rounds.jsonl`. |
| 5 | **The same model was served by different hosts and speed tiers.** | OpenRouter lists 5 hosts for `claude-fable-5.1` and 8 for `gpt-6-astra`, at $5 to $60 per million input tokens. Run 1 sent no host preference and logged no host. | Every call is pinned to the maker's own host at the standard tier, and the host and tier that served it are logged. |

## Everything else

### Data that would have misled the analysis
| Finding | Evidence | In version 2 |
|---|---|---|
| Replayed rounds left decisions in agents' memories that never happened | Round 222 was begun 5 times (14 decisions logged), round 229 twice; 10 decisions were never acted on | A reply only enters memory and the logs when its round is carried out. A reply already paid for is used again after a stop, not asked for twice. |
| A reply that came after the 5-minute limit was dropped as an action but still entered the agent's conversation | `runtime.js` logged and appended before checking the round | Kept apart in `decisions.discarded.jsonl`; nothing of it stays in the agent's mind. |
| Events older than 2 minutes of real time were forgotten, so a pause erased what agents should have seen | `worldEvents` kept 120 seconds on the wall clock | The world has its own clock, which only moves while the world moves. |
| Recording ages, event ages and the time stamps agents see ran on real time | "minutes ago" included thinking time and multi-day pauses | Same fix: the world clock. |
| In the closed arena a fight's loser was never moved and never counted as knocked out | `exile()` returned early when the map had no Elderbloom | The knock-out always happens and is always an event. The study map has Elderbloom again. |
| Thinking tokens were never logged, though the plan promised them | present on 0 of 1,955 decisions | Logged on every call, with the call's id at the service. |
| Action ids restarted at 1 after every restart | ids repeat inside run 1's `actions.jsonl` | The counter is in the checkpoint. |
| The validity rule could not see any of this | it only checked "finished" and "more than 25% of calls failed" | It also checks that the round log is whole and every decision belongs to a finished round. |
| Run 1 is a mixed run | map changed at rounds 78, 161 and 220; outcomes were looked at at round 222 | Run 1 is pilot data only. Version 2 locks one map and writes no outcome tables until the last run is played. |

### Money
| Finding | Evidence | In version 2 |
|---|---|---|
| The ledger overwrote a resumed run's cost with its last start only | `budget.json`: run 1 $101.62, really about $192 | The ledger adds to the same run across starts, and also keeps cost by model. |
| The run died mid-round when credit ran out | 402 at round 312 with $9.77 left | Credit is checked every two minutes (a free call). The run pauses between rounds before money runs out and carries on when it is back. |
| The key's own limit and the account's credit are two separate caps, and each stopped the run at least once | 2 November (no credit), 9-10 November (key limit), 11 November (no credit) | `check` reports both and says which one is the limit right now. |
| `claude-haiku-5.5` was billed 1.55 times its host's list price | run 1, cause not established (another host, or a price override) | Billed cost is compared with list price for every model; the report warns outside 0.85-1.15. |
| "Price twins" are twins in list price only | cache reads cost `gpt-6-astra` $1.00 per million, `claude-fable-5.1` $0.25 | Stated in the plan; both prices are in `design.json` and checked live. |

### Method
| Finding | Evidence | In version 2 |
|---|---|---|
| A rater could be any model not in the arena, so an older Claude or GPT could score its own family | `coding.mjs` only refused the 8 arena ids; judges favour their own family (see SOURCES.md) | Raters must come from other companies; `design.json` is rejected otherwise. |
| A label needed both of two raters, which pushes every rate down | PLAN.md section 4 | Three raters, majority. Agreement reported with kappa and AC1, since kappa collapses for rare labels. |
| No check of the raters against a person | PLAN.md said "human raters would be stronger" | A 40-moment sheet for the owner; if filled in, the raters are compared with it. |
| Fights used unseeded chance | `Math.random` | Seeded per run, saved in checkpoints. |
| 9 runs were planned with no word on what 9 runs can detect | PLAN.md section 5 | Simulated: under 7 runs the corrected bar cannot be reached; 8 runs find only a 1.4-spread difference; 16 find 0.9. |
| No test of whether the result depends on wording or names | one mission text, one name set | Robustness runs are specified as the next step (PROTOCOL.md section 11). |
| "First study of its kind" was unverified | PLAN.md said the search was not done | Searched: Vending-Bench Arena, Diplomacy harnesses and Agent Island already mix companies' models. The claim is dropped. |

### Running it
| Finding | Evidence | In version 2 |
|---|---|---|
| Ten commands in a fixed order, each with a long key path | `experiment/README.md` | One command, or a double-click. |
| A stopped run needed a hand-written `resume.json` with the right round | 12 hand resumes of run 1 | The checkpoint decides. There is nothing to write. |
| The run held at its end until told to finish | owner's setting, needed because a finished run could not be extended cleanly | A run just finishes; the next one starts. |
| Nothing kept the Mac awake | a 10-minute stall hit all 8 agents at 23:50 on 10 November | `caffeinate` runs for as long as the study does; a stall now holds the round. |
| The project has no version history | `git log`: no commits | Every run records one hash over all the code that played it. |
| 28 MB of observer logs per run repeated the decision log | `observer/*.jsonl` | Not written in study runs. |
| Settings file carried leftovers of the food study | `foodSources`, `scatteredPonds`, `pondAreaM2`, `pricePerMillion: null` | A new `design.json` with only what is used. |
| Documents had drifted from the code | README still described the food study; PLAN.md said 40, 100 and 300 rounds in different places | One plan (`PROTOCOL.md`), written against the code as it is. |

## What was already good and is kept
- Synchronized rounds, and the test proving nobody acts before every reply is in.
- The Latin-square lineup.
- The paired sign-flip test with each run as one data point, and Holm's correction.
- The plan lock, and the habit of writing deviations down.
- Freezing each run's map and world files into its own folder.
- The stand-in server for free tests, and a test suite of 1,295 tests that passes.
- An honest lab notebook: most of this audit could only be written because it exists.

## If this study were started again from nothing
1. **Pilot first, always, and keep it apart.** One short run tells you cost, speed and whether caching works. Run 1 began as the pilot and became the study; that is how a $25 estimate turned into $192.
2. **Never change a run that is being played.** A different map is a different stage. Three map changes made run 1 unusable as evidence.
3. **Decide the size from measured cost and a budget, before looking at anything.**
4. **Aim for 16 runs.** Fewer than 7 cannot give a significant primary result at all.
5. **Shorter runs, more of them.** Cost grows with the square of a run's length (memory grows every round). Two 80-round runs cost less than one 160-round run and count twice.
6. **Do not look until it is over.** Version 2 enforces this in code because the rule alone did not hold.
7. **Check the result against other wordings and names** before believing it.
8. **Have a person score a sample.** Forty moments takes under an hour and makes the AI raters believable.
