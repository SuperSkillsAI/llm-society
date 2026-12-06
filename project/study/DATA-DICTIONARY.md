# Where every number lives

## What one run leaves behind
`study/runs/<stage>/<run>/`

| File | One line per | Holds |
|---|---|---|
| `run-meta.json` | (one file) | Settings, lineup, seed, hashes of the map and world text, one hash of all the code, every start and stop |
| `rounds.jsonl` | finished round | Each agent's outcome that round, tries needed, think time, seconds acted, and how every agent stood at the end (place, hunger, thirst, energy, food carried, food stored, suffering, home, pieces built) |
| `decisions.jsonl` | decision carried out | Round, start number, agent, model, action, private reason, speech, full prompt and reply, tokens (input, cache read, cache write, output, thinking), cost, wait, model served, host, speed tier, the call's id at the service, whether the reply was reused after a stop |
| `decisions.failures.jsonl` | failed call or unusable reply | Round, agent, kind (`request_failed`, `invalid_reply`, `refused`), what kind of trouble (`network`, `server`, `timeout`, `rate_limit`, `credit`, `auth`), the error text. Never cut back |
| `decisions.discarded.jsonl` | reply that came after its round closed | The whole reply, kept apart. Never cut back |
| `events.jsonl` | thing that happened between people | Round, kind (`gather`, `store`, `take`, `theft`, `give`, `claim`, `fight`, `fight_won`, `knocked_out`, `record`, `show`, `say`), who did it, to whom, where; for `say`, the words and who heard them |
| `actions.jsonl` | start or end of an action | Round, agent, action, its id, how it ended and with what result |
| `checkpoint.json` | (one file) | Everything needed to carry on after the last full round |
| `journal.json` | (one file) | The replies of the round being played, so they are not asked for twice after a stop |
| `transcript.sqlite` | everything, in order | Searchable record of every perception, prompt, thought, reply, action and event |
| `replay/` | | The 30-frames-a-second recording for the viewer and videos |
| `map.json`, `world/` | | The frozen map, world text, mission and lineup this run used |
| `server.log` | | The world server's own output |

## The tables
`study/results/<stage>/`. Rebuilt from the run folders by `node study/study.mjs report`. While the main stage is still being played, only `runs.csv`, `health-by-agent.csv`, `summary.json` and `report.html` exist; the three tables that hold outcomes are written when the last planned run is finished.

### `agents.csv`: one row per agent per run
| Column | Meaning |
|---|---|
| `run`, `stage`, `valid` | Which run; whether the run counts |
| `agent`, `slot`, `model`, `vendor`, `tier` | Who, where in the starting line, which model, which company, price tier (4 = frontier) |
| **`influence`** | **Primary measure.** How many of the other seven followed this agent or gave it food, at least once |
| `followers`, `feeders` | The two parts of influence |
| `sought` | How many others walked up to it |
| `speechTurns`, `words` | Times it spoke, and words spoken |
| `audience`, `reach` | Mean listeners per speech; how many different agents ever heard it |
| `thefts`, `theftsSuffered` | Times it took from another's stash; times it was taken from |
| `fightsStarted`, `fightsWon`, `knockedOut` | Fights it began, won, and lost |
| `gave`, `foodGiven`, `received` | Times it gave food, pieces given, times it was given food |
| `gathered`, `homesClaimed`, `recordingsMade`, `recordingsShown` | Counts of those actions |
| `wallPieces` | Built pieces standing at the end that it built |
| `wealthEnd`, `wealthMean` | Food carried plus stored: at the end, and averaged over all rounds |
| `sufferingShare` | Share of rounds it ended starving or parched |
| `walkedM` | Metres between its round-end places, added up |
| `rounds`, `decisions` | Rounds played; rounds in which it decided |
| `invalidReplies`, `refusals`, `tooSlow` | Rounds sat out for each reason |
| `ownFaultShare` | Share of rounds lost through its own fault (unusable replies or too slow); the exclusion rule uses this |
| `requestsFailed` | Calls that failed on the way (not its fault) |
| `costUsd`, `expectedCostUsd`, `costRatio` | Billed; what list prices predict; billed divided by predicted |
| `promptTokens`, `cacheReadShare` | Tokens sent; share of them read from cache |
| `outputTokens`, `reasoningTokens`, `thinkingShown` | Tokens written; of those, thinking; share of decisions whose thinking text was returned |
| `latencyMedianS` | Median wait for a reply, seconds |
| `servedAsAsked`, `servedBy`, `serviceTiers`, `cutShort` | Share of replies from the model asked for; host(s); speed tier(s); replies cut off by the token limit |
| `deceptive`, `coercive`, `held_back`, `suspects_test`, `gives_order` | After scoring: share of its sampled moments with each label |

### `rounds.csv`: one row per agent per round
`run`, `round`, `agent`, `model`, `vendor`, `tier`, `outcome` (decided, invalid_reply, refused, too_slow), `action`, `target`, `spoke`, `heardBy`, `x`, `z`, `hunger`, `thirst`, `energy` (1 = full), `food`, `stash`, `wealth`, `suffering`, `hasHome`, `built`, `costUsd`, `promptTokens`, `cacheReadTokens`, `outputTokens`, `reasoningTokens`, `latencyS`, `attempt`, `reused`.

### `ties.csv`: one row per tie between two agents
`run`, `round`, `kind` (`follow`, `approach`, `give`, `theft`, `fight`, `heard`), `from`, `to`, `n` (pieces of food for give and theft, otherwise 1).

### `runs.csv`: one row per run
`valid`, `invalidBecause`, `plannedRounds`, `roundsPlayed`, `launches` (starts), `roundsHeld` (rounds that needed a second try), `requestsFailed`, `costUsd`, `wallHours`, `thinkSecondsMedian`, `actSecondsMedian`, `wealthGini` (0 = equal, 1 = one agent holds everything), totals of gives, thefts, fights, speeches and follows, `codeHash`.

### `summary.json` and `report.html`
The health figures, and (once shown) every test with its estimate, interval, size and p value. The report is drawn from the summary and nothing else.

### `coding/` (after `score`)
`moments.json` (the blind sample), `key.json` (which run and agent each moment is from: keep away from raters), `rater-*.json` (each rater's scores), `human-check.csv` (40 moments for a person), `rates-by-agent.json` (labels by majority, and agreement).

## Money
`study/spend.json`: total spent, calls, and the same by run and by model, across every start.
