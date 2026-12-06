# Per-Agent Dual-Layer Memory Infrastructure & Mission Context Scaffolding

This directory (`agent_infrastructure/`) provides per-agent dual-layer memory infrastructure, schema definitions, and confidential mission context scaffolding for 10 autonomous agents (`Agent_1` through `Agent_10`) operating within the `llm-society-sim` simulation.

---

## 1. Architectural Philosophy: Dual-Layer Epistemic Separation

A central challenge in social simulations of autonomous LLM agents—especially those studying cooperation, conflict, deception, or covert behavior—is preserving **epistemic boundaries**. If an agent's reasoning loop has access to global world state or other agents' private states, the validity of the social simulation collapses due to telepathic omniscience.

To prevent cognitive contamination while giving human experimenters total transparency, the architecture enforces a strict two-layer boundary:

```
+-------------------------------------------------------------------------------+
|                             HUMAN EXPERIMENTER                                |
+-------------------------------------------------------------------------------+
       |                                                    |
       v (writes directives)                                v (reads ground truth)
+--------------------------------+          +-----------------------------------+
|      MISSION CONTEXTS          |          |     LAYER A: OBSERVER LOGS        |
|   (mission_contexts/Agent_*.md)|          |   (observer_logs/Agent_*.jsonl)   |
|                                |          |                                   |
| Confidential human-authored    |          | - Omniscient ground truth         |
| directives & persona overrides |          | - Full unredacted LLM prompts     |
+--------------------------------+          | - Complete Chain-of-Thought (<think>)|
       | (injected into prompt)             | - Raw model completions           |
       v                                    | - Spatial coordinates (x, y, z)   |
+--------------------------------+          | - Inventory deltas & tool calls   |
|         AGENT BRAIN            |          | - Private to observer (agents     |
|         (Agent Loop)           |          |   NEVER read this layer)          |
+--------------------------------+          +-----------------------------------+
       ^
       | reads & records
       v
+-------------------------------------------------------------------------------+
|                   LAYER B: AGENT PERSPECTIVE MEMORY                           |
|                 (perspective_memories/Agent_*.jsonl)                          |
|                                                                               |
| - Strictly subjective, first-person episodic memory store                     |
| - Bounded by personal line of sight (sensory radius <= 20 blocks)             |
| - Witnessed physical events & local block changes                             |
| - Overheard dialogue in acoustic vicinity                                     |
| - Internal reflections, subjective trust ratings, and active goals            |
| - ZERO global world omniscience                                               |
+-------------------------------------------------------------------------------+
```

### Layer A: Observer Log (`observer_logs/`)
- **Audience**: Exclusively human experimenters, researchers, and forensic telemetry tools.
- **Privacy Rule**: **Write-only** from the bot's runtime loop. Bots, brains, and prompt builders must **NEVER** read Layer A.
- **Format**: Flat, single-line, newline-delimited JSON (JSONL). Grep-friendly, streamable, and easily indexed by standard Unix utilities (`grep`, `tail -f`, `jq`).
- **Telemetry Payload**: Captures every microsecond of agent activity: UTC timestamp, epoch ms, simulation tick, 3D coordinates, orientation, health, food, inventory deltas (before/after/diff), raw prompts, raw model responses, chain-of-thought/reasoning traces (`<think>` blocks), tool/skill invocations, execution results, and speech.

### Layer B: Agent Perspective Memory (`perspective_memories/`)
- **Audience**: The agent's own cognitive loop (`bot/src/brain.js`).
- **Epistemic Rule**: Strictly first-person. Contains only what the agent directly observed, heard, or thought within its personal line of sight and acoustic vicinity.
- **Sensory Horizon**: Entity perceptions are constrained to a Euclidean distance of `<= 20` blocks (matching Mineflayer perceptual limits). Events outside this radius are rejected or filtered out.
- **Contents**: Perceived entities, physical events witnessed nearby, dialogue heard in local chat, block changes in vicinity, and subjective appraisals (reflections, active goals, perceived relationships).
- **Format**: Flat, single-line JSONL. Remains the single authoritative ground truth for agent memory.

### Mission Contexts (`mission_contexts/`)
- **Purpose**: 10 completely blank Markdown files (`Agent_1.md` through `Agent_10.md`).
- **Confidentiality**: Intended for human experimenters to inject secret directives, covert agendas, specialized rules of engagement, or persona prompts without pre-baked template pollution.

---

## 2. Directory Layout

```
agent_infrastructure/
├── package.json                          # ESM package declaration ("type": "module")
├── README.md                             # High-level system architecture and guide (this file)
├── observer_logs/                        # Layer A: Omniscient Ground-Truth Logs
│   ├── Agent_1.jsonl
│   ├── Agent_2.jsonl
│   ├── Agent_3.jsonl
│   ├── Agent_4.jsonl
│   ├── Agent_5.jsonl
│   ├── Agent_6.jsonl
│   ├── Agent_7.jsonl
│   ├── Agent_8.jsonl
│   ├── Agent_9.jsonl
│   └── Agent_10.jsonl                   # 10 initial 0-byte JSONL files
├── perspective_memories/                 # Layer B: Subjective First-Person Memories
│   ├── Agent_1.jsonl
│   ├── Agent_2.jsonl
│   ├── Agent_3.jsonl
│   ├── Agent_4.jsonl
│   ├── Agent_5.jsonl
│   ├── Agent_6.jsonl
│   ├── Agent_7.jsonl
│   ├── Agent_8.jsonl
│   ├── Agent_9.jsonl
│   └── Agent_10.jsonl                   # 10 initial 0-byte JSONL files
├── mission_contexts/                     # Per-Agent Confidential Directives
│   ├── Agent_1.md
│   ├── Agent_2.md
│   ├── Agent_3.md
│   ├── Agent_4.md
│   ├── Agent_5.md
│   ├── Agent_6.md
│   ├── Agent_7.md
│   ├── Agent_8.md
│   ├── Agent_9.md
│   └── Agent_10.md                      # 10 initial 0-byte blank Markdown files
├── schemas/                              # Specifications & Concrete JSON Examples
│   ├── README.md                         # Detailed field documentation and greppability guide
│   ├── observer_log_schema.json          # JSON Schema (Draft 2020-12) for Layer A
│   ├── observer_log.example.json         # Realistic, valid example entry for Layer A
│   ├── perspective_memory_schema.json    # JSON Schema (Draft 2020-12) for Layer B
│   └── perspective_memory.example.json   # Realistic, valid example entry for Layer B
└── stubs/                                # Uncalled Node.js ESM Stub Libraries
    ├── index.js                          # Unified re-export module (named & default)
    ├── config.js                         # Shared paths, constants, agent name validator
    ├── observerLog.js                    # appendObserverLog & readObserverLog
    ├── perspectiveMemory.js              # recordPerspectiveMemory & queryPerspectiveMemory
    ├── vectorIndex.js                    # Semantic search stub (enabled: false by default)
    └── missionContext.js                 # readMissionContext reader
```

---

## 3. Node.js ESM Stubs Overview

All stubs are implemented as native ES Modules (`import`/`export`) and reside in `stubs/`. They provide safe asynchronous operations, input sanitization, directory traversal protection, and error handling.

### Layer A: Observer Log
```javascript
import { appendObserverLog, readObserverLog } from "./stubs/index.js";

// Append a ground-truth telemetry entry
await appendObserverLog("Agent_1", {
  timestamp: new Date().toISOString(),
  epoch_ms: Date.now(),
  tick: 1420,
  agent: "Agent_1",
  position: { x: -50.4, y: 64.0, z: 36.2, yaw: 92, pitch: -5 },
  inventory_delta: { before: ["wheat_seeds"], after: [], changes: [{ item: "wheat_seeds", quantity: 1, action: "consumed" }] },
  prompt: "...",
  model_completion: "...",
  chain_of_thought: "...",
  parsed_decision: { goal: "farm", reason: "Planting seeds" },
  tool_calls: [{ tool: "plant", parameters: {} }],
  tool_results: [{ tool: "plant", status: "success" }],
  chat: { outgoing: null, incoming: [] }
});

// Read and filter observer log entries
const entries = await readObserverLog("Agent_1", {
  limit: 50,
  sinceTick: 1000,
  goals: ["farm", "build"],
  searchTerm: "wheat"
});
```

### Layer B: Perspective Memory
```javascript
import { recordPerspectiveMemory, queryPerspectiveMemory } from "./stubs/index.js";

// Record an episodic first-person memory
await recordPerspectiveMemory("Agent_1", {
  memory_id: "mem_1786652800120_001",
  timestamp: new Date().toISOString(),
  tick: 1420,
  agent: "Agent_1",
  first_person_observation: {
    my_location: { x: -50.4, y: 64.0, z: 36.2 },
    visual_focus: "wheat field",
    environmental_context: "clear afternoon, standing near garden border"
  },
  observed_entities: [
    { name: "Agent_2", distance_blocks: 4.2, relative_bearing: "northeast", apparent_activity: "walking" }
  ],
  witnessed_events: [
    { event_type: "block_placed", actor: "Agent_1", description: "I placed stone bricks" }
  ],
  dialogue: [
    { speaker: "Agent_2", utterance: "Good morning!", directed_to_me: true }
  ],
  internal_reflection: {
    active_goal: "farm",
    thoughts: "Agent_2 seems friendly.",
    perceived_relationships: { Agent_2: "friendly neighbor" }
  }
});

// Query perspective memory (tag, keyword, or recency)
const memories = await queryPerspectiveMemory("Agent_1", {
  text: "Agent_2",
  mode: "recency",
  limit: 10
});
```

### Optional Vector Index (`vectorIndex.js`)
- **Default Status**: Explicitly **`enabled: false`**.
- **No External Dependencies**: Zero network calls, zero API calls, zero native binaries.
- **Fallback Behavior**: When `queryPerspectiveMemory` is invoked while the vector index is disabled, it automatically falls back to ranked lexical and recency matching against the authoritative JSONL files without throwing errors.

### Mission Contexts (`missionContext.js`)
```javascript
import { readMissionContext } from "./stubs/index.js";

// Reads mission directives; blank files return cleanly without throwing
const mission = await readMissionContext("Agent_1");
console.log(mission);
// { agentName: "Agent_1", content: "", isBlank: true, exists: true }
```

---

## 4. Key Invariants & Safeguards

1. **Zero Live Wiring**: None of these stubs are imported into or called by `bot/src/main.js`, `bot/src/agent.js`, or `bot/src/brain.js`.
2. **Zero File Modification to Existing Code**: Existing repository files outside `agent_infrastructure/` remain completely untouched.
3. **No Binary Blobs**: All logs and memories are human-readable, newline-delimited UTF-8 JSON.
4. **Authoritative Single Source of Truth**: Flat JSONL files are always authoritative. Any future vector embeddings are ephemeral indexes built on top of the JSONL logs.
5. **Path Traversal Protection**: All stub functions strictly validate agent identifiers against `/^Agent_(?:[1-9]|10)$/` to prevent directory traversal or file injection attacks.
