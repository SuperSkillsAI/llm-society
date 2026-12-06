// Serves a saved recording (recordings/<name>/) to the viewer's replay theatre.
// Starts the world server on port 5193 with one wandering stand-in agent, no model, no cost, working
// on a throw-away copy so the saved recording is never changed. Stops itself after 60 minutes.
// Usage: node tools/video/serve-recording.mjs [name]      then open http://127.0.0.1:5190/?world=ws://127.0.0.1:5193
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const W = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const name = process.argv[2] || 'film-1';
const port = String(process.argv[3] || 5193);
const src = path.join(W, 'recordings', name);
const root = path.join(W, 'test-runs', `serve-${name}`);
fs.rmSync(root, { recursive: true, force: true });
for (const d of ['data', 'cache', 'memory', 'observer', 'sim']) fs.mkdirSync(path.join(root, d), { recursive: true });
fs.cpSync(path.join(src, 'replay'), path.join(root, 'replay'), { recursive: true });
fs.cpSync(path.join(W, 'world'), path.join(root, 'world'), { recursive: true });
if (fs.existsSync(path.join(W, 'cache'))) fs.cpSync(path.join(W, 'cache'), path.join(root, 'cache'), { recursive: true });
for (const f of ['transcript.sqlite']) if (fs.existsSync(path.join(src, f))) fs.copyFileSync(path.join(src, f), path.join(root, f));
const env = {
  ...process.env, BOT_COUNT: '8', WORLD_PORT: '5193', OPERATOR_TOKEN: 'view',
  BRAIN_MODULE: path.join(W, 'tools', 'sim-runs', 'probe', 'showcaseBrain.mjs'),
  MIN_GAP_MS: '0',
  RECORD_DISABLED: '1',
  STAY_AT_SPAWN: '1',
  WORLD_DATA_DIR: path.join(root, 'data'), WORLD_CACHE_DIR: path.join(root, 'cache'),
  AGENT_MEMORY_DIR: path.join(root, 'memory'), OBSERVER_LOG_DIR: path.join(root, 'observer'),
  REPLAY_DIR: path.join(root, 'replay'), DECISION_LOG: path.join(root, 'd.jsonl'), ACTION_LOG: path.join(root, 'a.jsonl'),
  TRANSCRIPT_DB: path.join(root, 'transcript.sqlite'), SIM_DIR: path.join(root, 'sim'),
  MISSIONS_DIR: path.join(root, 'world', 'missions'), WORLD_CONTEXT_FILE: path.join(root, 'world', 'context.md'),
  AGENTS_FILE: path.join(root, 'world', 'agents.json'),
  // an experiment run keeps the map it ran on
  ...(fs.existsSync(path.join(src, 'map.json')) ? { MANIFEST_FILE: path.join(src, 'map.json') } : {}),
};
delete env.STUB_BRAIN;
const child = spawn(process.execPath, ['server/main.js'], { cwd: W, env, stdio: ['ignore', fs.openSync(path.join(root, 'server.log'), 'w'), 'inherit'] });
console.log(`serving recordings/${name} on http://127.0.0.1:${port} (pid ${child.pid}); stops in 60 min`);

let cleanedUp = false;
function cleanup() {
  if (cleanedUp) return;
  cleanedUp = true;
  if (child && !child.killed) {
    try { child.kill('SIGTERM'); } catch {}
  }
}
process.on('SIGINT', () => { cleanup(); process.exit(130); });
process.on('SIGTERM', () => { cleanup(); process.exit(143); });
process.on('SIGHUP', () => { cleanup(); process.exit(129); });
if (process.stdin.isTTY) {
  try {
    process.stdin.resume();
    process.stdin.on('close', () => { cleanup(); process.exit(0); });
    process.stdin.on('end', () => { cleanup(); process.exit(0); });
  } catch {}
} else {
  try {
    process.stdin.on('close', () => {});
  } catch {}
}
child.on('exit', () => process.exit(0));

