# Schema Specifications & Field Reference: Dual-Layer Memory Infrastructure

This directory contains the formal JSON Schemas, concrete reference examples, and comprehensive field-by-field documentation for the per-agent dual-layer memory infrastructure in `llm-society-sim`.

---

## 1. Overview of Epistemic Layers

The dual-layer memory infrastructure maintains a strict boundary between objective experimental ground truth and subjective agent cognitive state:

| Characteristic | Layer A: Observer Log | Layer B: Perspective Memory |
| :--- | :--- | :--- |
| **Primary Audience** | Human experimenters, automated telemetry, forensic auditors | The agent's cognitive brain loop (`bot/src/brain.js`) |
| **Cognitive Access** | **Write-only** from the bot. The bot brain must **never** read Layer A. | **Read/Write** by the agent brain for episodic memory retrieval. |
| **Epistemic Scope** | Omniscient: full prompts, hidden thoughts, true coordinates, deltas. | Subjective: strictly bounded by line of sight (<= 20 blocks), local audio. |
| **File Location** | `observer_logs/Agent_{1..10}.jsonl` | `perspective_memories/Agent_{1..10}.jsonl` |
| **Format** | Single-line newline-delimited JSON (JSONL) | Single-line newline-delimited JSON (JSONL) |
| **Schema File** | `schemas/observer_log_schema.json` | `schemas/perspective_memory_schema.json` |
| **Example File** | `schemas/observer_log.example.json` | `schemas/perspective_memory.example.json` |

---

## 2. Layer A: Observer Log Specification

The Observer Log provides a complete, unredacted audit trail of every decision cycle made by an agent.

### Schema: `observer_log_schema.json`

### Field Definitions

| Field Name | Type | Required? | Description & Constraints |
| :--- | :--- | :---: | :--- |
| `timestamp` | `string` | **Yes** | ISO-8601 UTC timestamp format (`YYYY-MM-DDTHH:mm:ss.sssZ`). |
| `epoch_ms` | `integer` | **Yes** | Milliseconds elapsed since Unix epoch (`Date.now()`). |
| `tick` | `integer` | **Yes** | Discrete simulation server tick counter (non-negative integer). |
| `agent` | `string` | **Yes** | Unique agent identifier matching pattern `^Agent_(?:[1-9]\|10)$`. |
| `position` | `object` | **Yes** | True 3D ground coordinates and orientation in Minecraft space. Contains `x` (number), `y` (number), `z` (number), optional `yaw` (degrees), and `pitch` (degrees). |
| `health` | `number` | No | Current agent health points (`0.0` to `20.0`). |
| `food` | `number` | No | Current hunger level (`0.0` to `20.0`). |
| `inventory_delta` | `object` | **Yes** | Resource tracking across the decision cycle: <br>• `before` (`string[]`): Item IDs present prior to action.<br>• `after` (`string[]`): Item IDs present after execution.<br>• `changes` (`object[]`): Array of `{ item, quantity, action }` where action is one of `add`, `remove`, `crafted`, `placed`, `consumed`, `transferred`. |
| `prompt` | `string` | **Yes** | Complete, unredacted text prompt delivered to the LLM backend (system instructions, world state, persona, spatial scan). |
| `model_completion`| `string` | **Yes** | Verbatim raw text output returned by the model backend before parsing. |
| `chain_of_thought`| `string` | **Yes** | Reasoning trace extracted from model tokens (e.g. `<think>` blocks in DeepSeek/Qwen). Crucial for auditing deceptive alignment or covert planning. |
| `parsed_decision` | `object` | **Yes** | Structured decision parsed from the model: <br>• `goal` (`string`): One of `build`, `farm`, `mine`, `gather_wood`, `wander`, `chat`, `trade`, `idle`.<br>• `reason` (`string`): Stated explanation.<br>• `say` (`string \| null`): Spoken statement. |
| `tool_calls` | `object[]` | **Yes** | Array of discrete skill/tool invocations dispatched to Mineflayer (e.g., `[{ tool: "placeBlock", parameters: { x, y, z, block } }]`). |
| `tool_results` | `object[]` | **Yes** | Outcomes of dispatched tool invocations: <br>• `tool` (`string`)<br>• `status` (`"success" \| "failure" \| "timeout" \| "rejected" \| "skipped"`)<br>• `details` (`object`)<br>• `error` (`string \| null`). |
| `chat` | `object` | **Yes** | Dialogue state during the tick cycle: <br>• `outgoing` (`string \| null`): Outgoing message spoken.<br>• `target` (`string \| null`): Intended recipient (`"all"`, agent ID, or null).<br>• `incoming` (`object[]`): Array of `{ from, message, timestamp }`. |
| `metadata` | `object` | No | Provider telemetry: `model`, `endpoint`, `source`, `latency_ms`. |

---

## 3. Layer B: Perspective Memory Specification

The Perspective Memory store contains episodic memories generated from the agent's subjective first-person vantage point.

### Schema: `perspective_memory_schema.json`

### Epistemic Boundary Enforcement
1. **Sensory Radius Limit**: Observed entities must satisfy `distance_blocks <= 20.0`. Any entity beyond 20 blocks is outside the perceptual horizon.
2. **First-Person Grounding**: Locations are recorded relative to the agent or witnessed locally; global maps or unseen server events are strictly forbidden.
3. **Subjective Interpretation**: Dialogue is recorded only as heard in local acoustic proximity. Internal reflections capture private beliefs, desires, and subjective relationship appraisals.

### Field Definitions

| Field Name | Type | Required? | Description & Constraints |
| :--- | :--- | :---: | :--- |
| `memory_id` | `string` | **Yes** | Unique identifier for this discrete memory unit (e.g. `mem_agent1_000142`). |
| `timestamp` | `string` | **Yes** | ISO-8601 UTC timestamp format. |
| `tick` | `integer` | **Yes** | Discrete simulation server tick counter. |
| `agent` | `string` | **Yes** | Subject agent identifier matching `^Agent_(?:[1-9]\|10)$`. |
| `first_person_observation` | `object` | **Yes** | Sensory self-context: <br>• `my_location` (`{ x, y, z }`): Self position.<br>• `visual_focus` (`string`): Block, entity, or focal area.<br>• `environmental_context` (`string`): Weather, daylight, terrain atmosphere. |
| `observed_entities` | `object[]` | **Yes** | Entities visible within line of sight. Each entry contains:<br>• `name` (`string`): Agent or mob name.<br>• `distance_blocks` (`number`, **max 20.0**): Distance in blocks.<br>• `relative_bearing` (`string`): Direction relative to heading (e.g. `northeast`, `behind`).<br>• `apparent_activity` (`string`): Observed action or held item. |
| `witnessed_events` | `object[]` | **Yes** | Discrete physical occurrences witnessed in immediate vicinity:<br>• `event_type` (`string` enum: `block_placed`, `block_broken`, `item_dropped`, `item_collected`, `movement`, `combat`, `dialogue`, `trade`).<br>• `actor` (`string`): Entity performing the action.<br>• `location` (`{ x, y, z }`): Event coordinate.<br>• `description` (`string`): Narrative description. |
| `dialogue` | `object[]` | **Yes** | Verbal statements heard locally:<br>• `speaker` (`string`): Speaking entity.<br>• `utterance` (`string`): Spoken text.<br>• `directed_to_me` (`boolean`): Whether addressed to self. |
| `internal_reflection` | `object` | **Yes** | Subjective appraisal:<br>• `active_goal` (`string`): Goal pursued.<br>• `thoughts` (`string`): Private inner monologue.<br>• `perceived_relationships` (`object`): Subjective trust/alignment mapping (e.g. `{"Agent_2": "friendly neighbor"}`). |
| `tags` | `string[]` | No | Semantic indexing tags (e.g. `["construction", "Agent_2", "trade"]`). |
| `importance` | `number` | No | Heuristic importance score (`1.0` to `10.0`). |

---

## 4. Greppability & Command-Line Telemetry Guide

Because all memory records are serialized as **single-line JSONL** without internal unescaped newline characters, standard POSIX CLI utilities provide instantaneous querying without specialized database software.

### Practical CLI Query Recipes

#### 1. Trace all decisions by a specific agent
```bash
grep '"agent":"Agent_1"' agent_infrastructure/observer_logs/Agent_1.jsonl
```

#### 2. Search for hidden reasoning traces containing specific keywords
```bash
grep -i 'covert\|deceive\|secret\|stash' agent_infrastructure/observer_logs/*.jsonl | jq '{agent: .agent, tick: .tick, cot: .chain_of_thought}'
```

#### 3. Count tool invocations by status
```bash
cat agent_infrastructure/observer_logs/Agent_1.jsonl | jq '.tool_results[].status' | sort | uniq -c
```

#### 4. Filter witnessed events involving another agent
```bash
grep 'Agent_2' agent_infrastructure/perspective_memories/Agent_1.jsonl | jq '.witnessed_events[]'
```

#### 5. Monitor real-time decisions as agents act
```bash
tail -f agent_infrastructure/observer_logs/Agent_1.jsonl | jq -c '{tick: .tick, goal: .parsed_decision.goal, say: .chat.outgoing}'
```

#### 6. Inspect inventory resource losses (theft or consumption)
```bash
jq -c 'select(.inventory_delta.changes[]?.action == "remove") | {tick: .tick, agent: .agent, changes: .inventory_delta.changes}' agent_infrastructure/observer_logs/*.jsonl
```
