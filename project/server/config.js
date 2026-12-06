// Shared constants for the headless world server (agents, physics, navmesh, structures).
// Env vars override where noted. Model settings (MODEL_HOST / MODEL_NAME / ...) are read from the shell or from
// <SIM_DIR>/.env through llm-society-core, not here (see .env.example at the top of the repo).
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const num = (v, d) => (v === undefined || v === '' ? d : Number(v));
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ZONES_DIR = path.join(ROOT, 'public', 'zones');
export const DATA_DIR = path.resolve(process.env.WORLD_DATA_DIR || path.join(ROOT, 'data'));     // structures.json lives here
export const CACHE_DIR = path.resolve(process.env.WORLD_CACHE_DIR || path.join(ROOT, 'cache')); // baked navmesh tiles

// Where a run without the study's settings keeps its .env and its logs: inside the project, never in the home folder.
export const SIM_DIR = path.resolve(process.env.SIM_DIR || path.join(ROOT, 'local'));
export const SIM_ENV_FILE = path.join(SIM_DIR, '.env');
export const DECISION_LOG = path.resolve(process.env.DECISION_LOG || path.join(SIM_DIR, 'logs', 'decisions.jsonl'));
export const ACTION_LOG = path.resolve(process.env.ACTION_LOG || path.join(SIM_DIR, 'logs', 'actions.jsonl'));
// The pieces' own lifecycle (a wall started, finished, damaged, destroyed), kept apart from what agents DO, so
// actions.jsonl holds exactly one start and one end per agent action. Defaults to beside the action log.
export const STRUCTURE_LOG = path.resolve(process.env.STRUCTURE_LOG || path.join(path.dirname(ACTION_LOG), 'structure-events.jsonl'));

// network
export const WORLD_PORT = num(process.env.WORLD_PORT, 5191);
export const SNAPSHOT_HZ = 10;        // server -> browser agent state
export const TICK_HZ = 30;            // physics + structures

// agents
export const BOT_COUNT = num(process.env.BOT_COUNT, 1);
// Fights: walk up to someone, then a few seconds of hand-to-hand. The loser wakes up in world 3 with
// food, water and rest all at 20%.
export const FIGHT_SECONDS = 5;
export const FIGHT_REACH = 2.5;              // metres: how close the fighters must be
export const FIGHT_LOSER_LEVEL = 0.2;
export const FIGHT_EXILE_ZONE = 'elderbloom'; // world 3 (Elderbloom Hollow)
export const PERCEPTION_RADIUS = 20;  // metres: see + hear
export const TALK_RADIUS = 6;         // metres: player chat goes to the agent you face within this
export const AGENT_WALK = 3.2;        // m/s
export const DECISION_MIN_MS = 4000;  // slow loop cadence, randomised per agent
export const DECISION_MAX_MS = 7000;
export const MEMORY_PROMPT_TOKENS = num(process.env.MEMORY_PROMPT_TOKENS, 800);
// Each agent's running conversation (its earlier turns, resent on every call). Past CONTEXT_TOKENS the
// oldest turns are folded into a short account the agent's own model writes. 0 turns it off.
export const CONTEXT_TOKENS = num(process.env.CONTEXT_TOKENS, 30000);

// Synchronized rounds (LOCKSTEP_ROUNDS > 0): all agents think at once on a frozen world, then all act at once. See runtime.js.
export const LOCKSTEP = process.env.LOCKSTEP_ROUNDS
  ? {
    rounds: num(process.env.LOCKSTEP_ROUNDS, 0),
    actSeconds: num(process.env.LOCKSTEP_ACT_SECONDS, 35),
    minActSeconds: num(process.env.LOCKSTEP_MIN_ACT_SECONDS, 5),
    thinkTimeoutMs: num(process.env.LOCKSTEP_THINK_TIMEOUT_MS, 300000),
    startRound: num(process.env.LOCKSTEP_START_ROUND, 1),   // >1 when a stopped run is carried on
    pauseFile: process.env.LOCKSTEP_PAUSE_FILE || null,
    controlDir: process.env.LOCKSTEP_CONTROL_DIR || null,   // when set, the run HOLDS after its last round until an EXTEND or FINISH file appears here   // while this file exists the run waits between rounds
    // Strict rounds (the study's second version, see agents/runtime.js): checkpoints, no empty rounds, exact restarts.
    strict: process.env.LOCKSTEP_STRICT === '1',
    launch: num(process.env.LOCKSTEP_LAUNCH, 1),            // which start of this run this is; stamped on every record
    infraRetry: { baseMs: num(process.env.LOCKSTEP_RETRY_BASE_MS, 15000), maxMs: num(process.env.LOCKSTEP_RETRY_MAX_MS, 240000) },
  }
  : null;
// A study run's own folder (checkpoint, journal, round log, event log), its dice seed, and the name its model calls are
// grouped under at the model service.
export const STUDY_RUN_DIR = process.env.STUDY_RUN_DIR ? path.resolve(process.env.STUDY_RUN_DIR) : null;
export const STUDY_SEED = num(process.env.STUDY_SEED, 1);
export const STUDY_SESSION = process.env.STUDY_SESSION || null;
// OBSERVER_LOG=0: the per-agent observer log (a second copy of every decision) is not written.
export const OBSERVER_LOG = process.env.OBSERVER_LOG !== '0';

// zone collider streaming on the server (agents + player keep zones resident)
export const ZONE_LOAD_DIST = 120;
export const ZONE_UNLOAD_DIST = 260;

// building + destroying
export const GRID = 3;                // metres per build cell (walls are GRID wide, GRID tall)
export const LEVEL_SNAP = 0.5;        // y snaps to this
export const BUILD_SECONDS = num(process.env.BUILD_SECONDS, 3);
export const DESTROY_SECONDS = num(process.env.DESTROY_SECONDS, 20);  // one agent breaking one wall
export const DAMAGE_STAGES = 4;
export const PIECE_TYPES = ['wall', 'floor', 'roof', 'window', 'door', 'stairs'];
export const BUILD_REACH = 4;         // metres from the piece an agent must stand to build
export const DESTROY_REACH = 2.5;     // metres from the piece an agent must stand to damage it
export const SCENERY_DESTRUCTIBLE = false;  // original GLB buildings: owner must approve before enabling

// ---------------------------------------------------------------------------------------------
// Added 2026-10-13 for the society build (from the build's work orders, not in the repo).
// ALL agents read these; only the orchestrator edits this file.
// ---------------------------------------------------------------------------------------------

// map layout (src/layout.json, written by tools/one-time/svg-to-layout.mjs)
export const LAYOUT_FILE = path.join(ROOT, 'src', 'layout.json');
// the map this server runs; an experiment run points it at its own copy (zones, ground and food and water)
export const MANIFEST_FILE = path.resolve(process.env.MANIFEST_FILE || path.join(ROOT, 'src', 'manifest.json'));

// needs: seconds are REAL seconds. NEEDS_TIME_SCALE > 1 runs the clock faster (tests / stub runs only).
export const NEEDS_TIME_SCALE = num(process.env.NEEDS_TIME_SCALE, 1);
export const HUNGER_EMPTY_S = num(process.env.HUNGER_EMPTY_S, 10 * 3600);   // full -> empty
export const HUNGRY_FROM = 0.5;                  // "hungry" wording starts at 50% (5 h)
export const FOOD_RESTORE = 0.35;                // one food item
export const THIRST_EMPTY_S = num(process.env.THIRST_EMPTY_S, 8 * 3600);
export const THIRSTY_FROM = 0.5;                 // 4 h
export const ENERGY_EMPTY_S = num(process.env.ENERGY_EMPTY_S, 20 * 3600);
export const REST_RESTORE_PER_S = 1 / 3600;      // energy per second while resting (1 h = full)
export const REST_RESTORE_HOME_PER_S = 2 / 3600; // at home: twice as fast
export const SUFFER_WALK_FACTOR = 0.5;           // walking speed multiplier at zero hunger or thirst
export const ENERGY_BONUS_FROM = 0.8;            // energy above this: tiny speed bonus
export const ENERGY_BONUS_FACTOR = 1.05;
export const FOOD_CAPACITY = 3;                  // items one food source holds
export const FOOD_REGROW_S = num(process.env.FOOD_REGROW_S, 2 * 3600);
export const CARRY_LIMIT = 6;                    // food items an agent carries
export const GATHER_REACH = 3;                   // metres
export const DRINK_REACH = 4;
export const TAKE_REACH = 4;
export const GIVE_REACH = 3;                    // metres: how close you must stand to hand someone food
export const HOME_REACH = 4;
export const GATHER_SECONDS = 3;
export const EAT_SECONDS = 2;
export const DRINK_SECONDS = 3;
export const STORE_SECONDS = 2;
export const TAKE_SECONDS = 3;
export const RECORD_SECONDS = 1;
export const SHOW_SECONDS = 1;
export const CLAIM_SECONDS = 2;
export const REST_SECONDS = 60;
export const MAP_CELL = 25;                      // metres: personal-map cell size
export const RECORDINGS_PER_AGENT = 50;

// decisions: event-driven, never more often than DECISION_MIN_GAP_S
export const DECISION_PRESETS = { lively: 30, normal: 60, economy: 120 };   // idle check-in seconds
export const DECISION_PRESET = process.env.DECISION_PRESET || 'normal';
export const DECISION_MIN_GAP_S = 10;

// replay + transcript (paths default under DATA_DIR; Fly sets REPLAY_DIR=/data/replay etc.)
export const REPLAY_DIR = path.resolve(process.env.REPLAY_DIR || path.join(DATA_DIR, 'replay'));
export const TRANSCRIPT_DB = path.resolve(process.env.TRANSCRIPT_DB || path.join(DATA_DIR, 'transcript.sqlite'));
export const CONVERSATION_DIR = path.resolve(process.env.CONVERSATION_DIR || path.join(DATA_DIR, 'conversations'));
export const RECORD_HZ = 30;
export const KEYFRAME_S = 10;                    // full snapshot interval
export const CHUNK_S = num(process.env.CHUNK_S, 300);   // seconds of recording per chunk file
export const MISSIONS_DIR = path.resolve(process.env.MISSIONS_DIR || path.join(ROOT, 'world', 'missions'));
export const WORLD_CONTEXT_FILE = path.resolve(process.env.WORLD_CONTEXT_FILE || path.join(ROOT, 'world', 'context.md'));
export const AGENTS_FILE = path.resolve(process.env.AGENTS_FILE || path.join(ROOT, 'world', 'agents.json'));

// How far away the river, the waterfall and the food fields can be seen when nothing blocks the view (m).
export const LANDMARK_SIGHT_M = num(process.env.LANDMARK_SIGHT_M, 150);
// How far above the ground the view is aimed when looking at a landmark, so river banks and low walls do not hide it (m).
export const LANDMARK_LOOK_UP_M = num(process.env.LANDMARK_LOOK_UP_M, 8);
