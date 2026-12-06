#!/usr/bin/env node
// Clean-start & 8-agent all-actions dress rehearsal tool.
// Usage:
//   node tools/start-clean.mjs              -> wipes stale data/memory/replay/logs (keeps cache/navmesh) and verifies assets
//   node tools/start-clean.mjs --showcase   -> cleans state, runs all 8 agents through all 17 actions + talking, saves & audits recording
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

const EXPECTED_AGENTS = ['Zeus', 'Circe', 'Janus', 'Eris', 'Apollo', 'Demeter', 'Argus', 'Themis'];
const ALL_17_ACTIONS = [
  'move_to', 'go_to', 'travel_to', 'follow', 'look_at', 'wait',
  'build', 'destroy', 'gather', 'eat', 'drink', 'rest',
  'claim_home', 'store', 'take', 'record', 'show',
];

function log(msg) {
  console.log(`[start-clean] ${msg}`);
}

// 1. Verify 8 Greek pantheon roster and 3D character models
const roster = JSON.parse(fs.readFileSync(path.join(ROOT, 'world', 'agents.json'), 'utf8'));
const rosterNames = roster.map((a) => a.name);
for (const name of EXPECTED_AGENTS) {
  if (!rosterNames.includes(name)) {
    throw new Error(`Missing ${name} in world/agents.json`);
  }
  const glb = path.join(ROOT, 'public', 'characters', `${name}.glb`);
  if (!fs.existsSync(glb)) {
    throw new Error(`Missing 3D character model: public/characters/${name}.glb`);
  }
}
log(`Verified all 8 Greek pantheon agents and 3D models (${EXPECTED_AGENTS.join(', ')}).`);

// 2. Verify navmesh cache is intact (never wipe cache/navmesh)
const navDir = path.join(ROOT, 'cache', 'navmesh');
const navFiles = fs.existsSync(navDir) ? fs.readdirSync(navDir).filter((f) => f.endsWith('.bin')) : [];
if (navFiles.length < 12) {
  log(`Warning: found ${navFiles.length}/12 navmesh files in cache/navmesh. Run 'node tools/bake-nav.mjs all' if needed.`);
} else {
  log(`Verified ${navFiles.length}/12 pre-baked navmesh tiles in cache/navmesh/.`);
}

// 3. Wipe stale runtime state (data, memory, replay, logs) so agents start fresh at spawn
for (const dirName of ['data', 'memory', 'replay', 'logs']) {
  const dirPath = path.join(ROOT, dirName);
  fs.rmSync(dirPath, { recursive: true, force: true });
  fs.mkdirSync(dirPath, { recursive: true });
}
log('Cleaned stale runtime state (data/, memory/, replay/, logs/).');

if (!process.argv.includes('--showcase')) {
  log('Ready! Start the world server with `npm run world` and the 3D viewer with `npm run dev`.');
  process.exit(0);
}

// 4. Run the full 8-agent all-actions showcase dress rehearsal
const outDir = path.join(ROOT, 'recordings', 'all-actions-showcase');
fs.rmSync(outDir, { recursive: true, force: true });
const P = Object.fromEntries(
  ['world', 'data', 'cache', 'memory', 'observer', 'replay', 'sim'].map((k) => [k, path.join(outDir, k)]),
);
for (const d of Object.values(P)) fs.mkdirSync(d, { recursive: true });
fs.cpSync(path.join(ROOT, 'world'), P.world, { recursive: true });
if (fs.existsSync(path.join(ROOT, 'cache'))) fs.cpSync(path.join(ROOT, 'cache'), P.cache, { recursive: true });

const PORT = 5193;
const probeLog = path.join(outDir, 'showcase-probe.jsonl');
const probeStop = path.join(outDir, 'showcase.done');
const actionsLog = path.join(outDir, 'actions.jsonl');
const decisionsLog = path.join(outDir, 'decisions.jsonl');
const transcriptDb = path.join(outDir, 'transcript.sqlite');

const env = {
  ...process.env,
  BRAIN_MODULE: path.join(ROOT, 'tools', 'sim-runs', 'probe', 'showcaseBrain.mjs'),
  PROBE_LOG: probeLog,
  PROBE_STOP: probeStop,
  SIM_SPEED: '30',
  NEEDS_TIME_SCALE: '15',
  MIN_GAP_MS: '0',
  DECISION_PRESET: 'lively',
  BOT_COUNT: '8',
  WORLD_PORT: String(PORT),
  WORLD_DATA_DIR: P.data,
  WORLD_CACHE_DIR: P.cache,
  AGENT_MEMORY_DIR: P.memory,
  OBSERVER_LOG_DIR: P.observer,
  REPLAY_DIR: P.replay,
  DECISION_LOG: decisionsLog,
  ACTION_LOG: actionsLog,
  TRANSCRIPT_DB: transcriptDb,
  MISSIONS_DIR: path.join(P.world, 'missions'),
  WORLD_CONTEXT_FILE: path.join(P.world, 'context.md'),
  AGENTS_FILE: path.join(P.world, 'agents.json'),
  SIM_DIR: P.sim,
  OPERATOR_TOKEN: 'showcase-token',
  CHUNK_S: '30',
};
delete env.STUB_BRAIN;

log(`Starting 8-agent all-actions showcase server on port ${PORT} (SIM_SPEED=30)...`);
const serverLog = fs.createWriteStream(path.join(outDir, 'server.log'));
const child = spawn(process.execPath, ['server/main.js'], {
  cwd: ROOT,
  env,
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.on('data', (d) => serverLog.write(d));
child.stderr.on('data', (d) => serverLog.write(d));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let exited = false;
child.on('exit', () => { exited = true; });

const startDeadline = Date.now() + 60_000;
let healthy = false;
while (Date.now() < startDeadline && !exited) {
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/healthz`);
    if (res.ok) {
      healthy = true;
      break;
    }
  } catch {}
  await sleep(500);
}

if (!healthy) {
  child.kill('SIGKILL');
  throw new Error(`Showcase world server failed to start within 60s. Check ${path.join(outDir, 'server.log')}`);
}
log('World server healthy. Running all 8 agents through all 17 actions + speech...');

function countDistinctActions() {
  if (!fs.existsSync(actionsLog)) return new Set();
  const lines = fs.readFileSync(actionsLog, 'utf8').split('\n').filter(Boolean);
  const seen = new Set();
  for (const line of lines) {
    try {
      const row = JSON.parse(line);
      if (row.action) seen.add(row.action);
    } catch {}
  }
  return seen;
}

const runDeadline = Date.now() + 240_000;
while (Date.now() < runDeadline && !exited) {
  const seen = countDistinctActions();
  if (fs.existsSync(probeStop) && seen.size >= ALL_17_ACTIONS.length) {
    log(`All ${seen.size}/17 actions triggered and all 8 agent scripts reached completion!`);
    break;
  }
  await sleep(2000);
}

// Give 6 seconds for in-flight actions and final replay chunk flush
await sleep(6000);

log('Stopping showcase server cleanly so replay chunks flush to disk...');
child.kill('SIGTERM');
const stopDeadline = Date.now() + 10_000;
while (!exited && Date.now() < stopDeadline) await sleep(200);
if (!exited) child.kill('SIGKILL');
await new Promise((r) => serverLog.end(r));

// Copy the recorded replay into the main replay/ folder so opening the viewer's Replay Theatre shows it immediately
if (fs.existsSync(P.replay)) {
  fs.cpSync(P.replay, path.join(ROOT, 'replay'), { recursive: true });
}

// Summarize actions and speech
const actionCounts = Object.fromEntries(ALL_17_ACTIONS.map((a) => [a, 0]));
const agentActionCounts = Object.fromEntries(EXPECTED_AGENTS.map((a) => [a, 0]));
if (fs.existsSync(actionsLog)) {
  for (const line of fs.readFileSync(actionsLog, 'utf8').split('\n').filter(Boolean)) {
    try {
      const row = JSON.parse(line);
      if (row.phase === 'started') {
        if (actionCounts[row.action] !== undefined) actionCounts[row.action]++;
        if (agentActionCounts[row.agent] !== undefined) agentActionCounts[row.agent]++;
      }
    } catch {}
  }
}

let speechCount = 0;
if (fs.existsSync(decisionsLog)) {
  for (const line of fs.readFileSync(decisionsLog, 'utf8').split('\n').filter(Boolean)) {
    try {
      const row = JSON.parse(line);
      if (row.say) speechCount++;
    } catch {}
  }
}

log(`Action summary across all 8 agents (${speechCount} spoken lines):`);
console.table(actionCounts);
console.table(agentActionCounts);

log('Running replay-audit.mjs on recordings/all-actions-showcase...');
const auditOut = execFileSync(process.execPath, ['tools/replay-audit.mjs', outDir], {
  cwd: ROOT,
  encoding: 'utf8',
});
console.log(auditOut.trim());
