// Live test: the real world server with a real model (default: the local Ollama on this Mac),
// 2 agents, simulated time sped up. Writes only into test-runs/live-test/, never the project's
// data, logs or memory. Stops the server on its own after RUN_MIN minutes (hard kill 2 min later).
// Usage: node tools/live-test.mjs [--minutes 20] [--speed 20] [--agents Zeus,Apollo]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const W = path.resolve(HERE, '..', '..');
const arg = (name, dflt) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : dflt; };
const RUN_MIN = Number(arg('minutes', 20));
const SPEED = String(arg('speed', 20));
const NAMES = arg('agents', 'Zeus,Apollo').split(',');
const PORT = Number(arg('port', 5193));
const BRAIN = arg('brain', null);   // optional BRAIN_MODULE file (scripted/probe brain instead of the model)
const OUT = arg('out', 'live-test');
const GAP = String(arg('gap', 3000));
const MODEL_HOST = process.env.LIVE_MODEL_HOST || 'http://127.0.0.1:11434/v1';
const MODEL_NAME = process.env.LIVE_MODEL_NAME || 'qwen2.5:1.5b';

const root = path.join(W, 'test-runs', OUT);
fs.rmSync(root, { recursive: true, force: true });
const P = Object.fromEntries(['world', 'data', 'cache', 'memory', 'observer', 'replay', 'sim'].map((k) => [k, path.join(root, k)]));
for (const dir of Object.values(P)) fs.mkdirSync(dir, { recursive: true });
fs.cpSync(path.join(W, 'world'), P.world, { recursive: true });
if (fs.existsSync(path.join(W, 'cache'))) fs.cpSync(path.join(W, 'cache'), P.cache, { recursive: true });

// Only the chosen agents are on the roster.
const agentsFile = path.join(P.world, 'agents.json');
const all = JSON.parse(fs.readFileSync(agentsFile, 'utf8'));
const roster = NAMES.map((n) => all.find((a) => a.name === n)).filter(Boolean);
fs.writeFileSync(agentsFile, JSON.stringify(roster, null, 2));

const env = {
  ...process.env,
  MODEL_PROVIDER: 'openai',
  MODEL_HOST,
  MODEL_NAME,
  MODEL_API_KEY: '',
  MODEL_TIMEOUT_MS: '90000',
  SIM_SPEED: SPEED,
  NEEDS_TIME_SCALE: String(arg('needs', 3)),
  MIN_GAP_MS: GAP,
  DECISION_PRESET: 'lively',
  BOT_COUNT: String(roster.length),
  WORLD_PORT: String(PORT),
  WORLD_DATA_DIR: P.data,
  WORLD_CACHE_DIR: P.cache,
  AGENT_MEMORY_DIR: P.memory,
  OBSERVER_LOG_DIR: P.observer,
  REPLAY_DIR: P.replay,
  DECISION_LOG: path.join(root, 'decisions.jsonl'),
  ACTION_LOG: path.join(root, 'actions.jsonl'),
  TRANSCRIPT_DB: path.join(root, 'transcript.sqlite'),
  MISSIONS_DIR: path.join(P.world, 'missions'),
  WORLD_CONTEXT_FILE: path.join(P.world, 'context.md'),
  AGENTS_FILE: agentsFile,
  SIM_DIR: P.sim,
  OPERATOR_TOKEN: 'live-test',
  CHUNK_S: '60',
};
delete env.STUB_BRAIN;
delete env.BRAIN_MODULE;
if (BRAIN === 'stub') { env.STUB_BRAIN = '1'; } else if (BRAIN) { env.BRAIN_MODULE = path.resolve(BRAIN); env.PROBE_LOG = path.join(root, 'probe.jsonl'); env.PROBE_STOP = path.join(root, 'probe.done'); env.RELAY_DIR = path.join(root, 'relay'); }

const log = fs.createWriteStream(path.join(root, 'server.log'));
const child = spawn(process.execPath, ['server/main.js'], { cwd: W, env, stdio: ['ignore', 'pipe', 'pipe'] });
child.stdout.on('data', (d) => log.write(d));
child.stderr.on('data', (d) => log.write(d));
const started = Date.now();
console.log(`live test: ${roster.map((a) => a.name).join(' + ')}, model ${MODEL_NAME}, sim speed x${SPEED}, ${RUN_MIN} min, port ${PORT}, pid ${child.pid}`);

const stop = (why) => { console.log(`stopping: ${why}`); child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 10_000); };
const doneFile = path.join(root, 'probe.done');
const poll = setInterval(() => { if (fs.existsSync(doneFile)) { clearInterval(poll); setTimeout(() => stop('probe finished'), 5000); } }, 2000);
const soft = setTimeout(() => stop('time is up'), RUN_MIN * 60_000 + 60_000);   // +1 min for server start-up
setTimeout(() => stop('hard limit'), (RUN_MIN + 3) * 60_000);
child.on('exit', (code) => { clearTimeout(soft); console.log(`server exited (code ${code}) after ${Math.round((Date.now() - started) / 1000)} s`); process.exit(0); });
