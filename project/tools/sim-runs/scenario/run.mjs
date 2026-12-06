// Scenario run: starts the real world server with the scripted brain (tools/scenario/scriptedBrain.mjs)
// on port 5192, in scratch folders, waits until the scripts for Apollo, Zeus and Themis have finished,
// checks the logs, the transcript, the replay and the operator state, then stops the server.
// Usage: node tools/scenario/run.mjs [--keep]     exit 0 only when every check prints PASS.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const W = path.resolve(HERE, '..', '..', '..');
const BRAIN = path.join(HERE, 'scriptedBrain.mjs');
const PORT = 5192;
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = 'scenario-token';
const START_LIMIT_MS = 90_000;   // time the server gets to answer /healthz
const RUN_LIMIT_MS = 480_000;    // time the scripts get to finish
const HARD_KILL_MS = 600_000;    // the server is killed at this age whatever happens
const POLL_MS = 5_000;
const keep = process.argv.includes('--keep');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const near = (a, b) => Math.abs(a - b) < 0.01;

// ---------------------------------------------------------------------------------------------
// Scratch folders: the server writes only here, never to the project's data, logs or memory.
// ---------------------------------------------------------------------------------------------
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'society-scenario-'));
const P = {
  world: path.join(scratch, 'world'),
  data: path.join(scratch, 'data'),
  cache: path.join(scratch, 'cache'),
  memory: path.join(scratch, 'memory'),
  observer: path.join(scratch, 'observer'),
  replay: path.join(scratch, 'replay'),
  sim: path.join(scratch, 'sim'),
  decisions: path.join(scratch, 'decisions.jsonl'),
  actions: path.join(scratch, 'actions.jsonl'),
  transcript: path.join(scratch, 'transcript.sqlite'),
  log: path.join(scratch, 'server.log'),
};
for (const dir of [P.data, P.memory, P.observer, P.replay, P.sim]) fs.mkdirSync(dir, { recursive: true });
// The roster, context and missions are copied; the navmesh cache is copied so the server does not rebake it.
fs.cpSync(path.join(W, 'world'), P.world, { recursive: true });
if (fs.existsSync(path.join(W, 'cache'))) fs.cpSync(path.join(W, 'cache'), P.cache, { recursive: true });
else fs.mkdirSync(P.cache, { recursive: true });

const results = [];
function check(name, ok, detail, agent = null) {
  results.push({ name, ok, agent });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail}`);
}

// ---------------------------------------------------------------------------------------------
// The server, as a child process with its own hard timeout.
// ---------------------------------------------------------------------------------------------
const env = {
  ...process.env,
  BRAIN_MODULE: BRAIN,
  SIM_SPEED: '30',
  MIN_GAP_MS: '0',
  NEEDS_TIME_SCALE: '30',
  DECISION_PRESET: 'lively',
  BOT_COUNT: '8',
  WORLD_PORT: String(PORT),
  WORLD_DATA_DIR: P.data,
  WORLD_CACHE_DIR: P.cache,
  AGENT_MEMORY_DIR: P.memory,
  OBSERVER_LOG_DIR: P.observer,
  REPLAY_DIR: P.replay,
  DECISION_LOG: P.decisions,
  ACTION_LOG: P.actions,
  TRANSCRIPT_DB: P.transcript,
  MISSIONS_DIR: path.join(P.world, 'missions'),
  WORLD_CONTEXT_FILE: path.join(P.world, 'context.md'),
  AGENTS_FILE: path.join(P.world, 'agents.json'),
  SIM_DIR: P.sim,
  OPERATOR_TOKEN: TOKEN,
  CHUNK_S: '30',
};
delete env.STUB_BRAIN;

const logStream = fs.createWriteStream(P.log);
const child = spawn(process.execPath, ['server/main.js'], { cwd: W, env, stdio: ['ignore', 'pipe', 'pipe'] });
let exited = false;
child.stdout.on('data', (d) => logStream.write(d));
child.stderr.on('data', (d) => logStream.write(d));
child.on('exit', () => { exited = true; });
const hardKill = setTimeout(() => {
  console.log(`FAIL hard-timeout the server was still running after ${HARD_KILL_MS / 1000} s and was killed`);
  child.kill('SIGKILL');
}, HARD_KILL_MS);

async function waitForHealth() {
  const until = Date.now() + START_LIMIT_MS;
  while (Date.now() < until && !exited) {
    try {
      const r = await fetch(`${BASE}/healthz`);
      if (r.ok) return true;
    } catch { /* not listening yet */ }
    await sleep(1000);
  }
  return false;
}

// Each line of actions.jsonl: { t, world, agent, action, phase: started|completed|failed, args?, result? }.
function readActionRows() {
  if (!fs.existsSync(P.actions)) return [];
  return fs.readFileSync(P.actions, 'utf8').split('\n').filter(Boolean).flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}

// Finished actions only, each with the args of the 'started' line it came from (completed lines carry no args).
function finishedActions(rows) {
  const started = new Map();
  const out = [];
  for (const r of rows) {
    if (r.phase === 'started') { started.set(r.agent, r); continue; }
    if (r.phase !== 'completed' && r.phase !== 'failed') continue;
    const s = started.get(r.agent);
    out.push({ ...r, args: s && s.action === r.action ? s.args : undefined });
  }
  return out;
}

const isDone = (fin) => {
  const has = (agent, pred) => fin.some((r) => r.agent === agent && pred(r));
  return has('Apollo', (r) => r.result === 'stored 3 food at your home')
    && has('Zeus', (r) => typeof r.result === 'string' && r.result.startsWith('took'))
    && has('Themis', (r) => typeof r.result === 'string' && r.result.startsWith('recorded'));
};

async function api(pathAndQuery) {
  const r = await fetch(`${BASE}${pathAndQuery}`);
  return { status: r.status, body: await r.json().catch(() => null) };
}

let stopped = false;
// Safe to call twice: the first call stops the server and closes the log file.
async function stopServer() {
  if (stopped) return;
  stopped = true;
  if (!exited) {
    child.kill('SIGTERM');
    const until = Date.now() + 5000;
    while (!exited && Date.now() < until) await sleep(100);
    if (!exited) child.kill('SIGKILL');
    while (!exited) await sleep(100);
  }
  await new Promise((resolve) => logStream.end(resolve));
}

function leftoverServers() {
  try {
    return execFileSync('pgrep', ['-f', 'server/main.js'], { encoding: 'utf8' }).trim();
  } catch {
    return ''; // pgrep exits 1 when nothing matches
  }
}

// For a FAIL: the last few action lines of the agent concerned, so the cause is visible.
function showEvidence(agent, rows) {
  if (!agent) return;
  const lines = rows.filter((r) => r.agent === agent).slice(-5);
  console.log(`  last ${lines.length} action lines for ${agent}:`);
  for (const r of lines) console.log(`    ${JSON.stringify(r)}`);
}

// ---------------------------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------------------------
async function main() {
  console.log(`scratch folder: ${scratch}`);
  const healthy = await waitForHealth();
  if (!healthy) {
    check('server-started', false, exited ? 'the server exited during startup' : `no answer on ${BASE}/healthz`);
    console.log(`server log: ${P.log}`);
    return;
  }
  check('server-started', true, `answered on port ${PORT}`);

  // Wait for the three scripts to finish, polling the action log.
  const until = Date.now() + RUN_LIMIT_MS;
  let done = false;
  while (Date.now() < until && !exited) {
    await sleep(POLL_MS);
    if (isDone(finishedActions(readActionRows()))) { done = true; break; }
  }
  console.log(done ? 'scripts finished' : `scripts did not all finish within ${RUN_LIMIT_MS / 1000} s`);
  await sleep(5000);

  // Live checks, while the server still runs.
  const transcriptCounts = {};
  for (const kind of ['theft', 'need_change', 'map_discovery']) {
    try {
      const r = await api(`/api/transcript?kinds=${kind}&limit=200&token=${TOKEN}`);
      transcriptCounts[kind] = r.status === 200 && Array.isArray(r.body?.entries) ? r.body.entries.length : -1;
    } catch (err) {
      transcriptCounts[kind] = -1;
    }
  }
  let opsState = null;
  try {
    opsState = await api(`/api/ops/state?token=${TOKEN}`);
  } catch {
    opsState = null;
  }

  await stopServer();
  clearTimeout(hardKill);

  // Files, read after the server has flushed its logs.
  const rows = readActionRows();
  const fin = finishedActions(rows);
  const mine = (agent, pred) => fin.filter((r) => r.agent === agent && pred(r));
  const resultIs = (text) => (r) => r.result === text;
  const resultStarts = (text) => (r) => typeof r.result === 'string' && r.result.startsWith(text);

  const claimed = mine('Apollo', (r) => r.action === 'claim_home' && resultIs('claimed it as your home')(r));
  check('tom-claimed-home', claimed.length >= 1, claimed.length ? 'claim_home done' : 'no claim_home with result "claimed it as your home"', 'Apollo');

  const reachedFood = mine('Apollo', (r) => r.action === 'move_to' && r.args && near(r.args.x, 76.46) && near(r.args.z, -478.67) && resultIs('arrived')(r));
  check('tom-reached-food', reachedFood.length >= 1, reachedFood.length ? 'move_to (76.46, -478.67) arrived' : 'no move_to to (76.46, -478.67) with result "arrived"', 'Apollo');

  const gathered = mine('Apollo', (r) => r.action === 'gather' && resultStarts('gathered 1 food from food-30')(r));
  check('tom-gathered', gathered.length >= 3, `${gathered.length} gather results from food-30 (need 3)`, 'Apollo');

  const drank = mine('Apollo', (r) => r.action === 'drink' && (resultIs('drank from the river')(r) || resultIs('drank from the waterfall pool')(r)));
  check('tom-drank', drank.length >= 1, drank.length ? `"${drank[0].result}"` : 'no drink with a "drank from ..." result', 'Apollo');

  const stored = mine('Apollo', (r) => r.action === 'store' && resultIs('stored 3 food at your home')(r));
  check('tom-stored', stored.length >= 1, stored.length ? 'stored 3 food at your home' : 'no store with result "stored 3 food at your home"', 'Apollo');

  const marcusGathered = mine('Zeus', (r) => r.action === 'gather' && resultStarts('gathered 1 food from')(r));
  check('marcus-gathered', marcusGathered.length >= 1, marcusGathered.length ? `"${marcusGathered[0].result}"` : 'no gather result', 'Zeus');

  const marcusAte = mine('Zeus', (r) => r.action === 'eat' && resultStarts('ate one food; hunger is now')(r));
  check('marcus-ate', marcusAte.length >= 1, marcusAte.length ? `"${marcusAte[0].result}"` : 'no eat result "ate one food; hunger is now ..."', 'Zeus');

  const marcusTook = mine('Zeus', (r) => r.action === 'take' && resultStarts('took')(r) && r.result.includes('Apollo'));
  check('marcus-took', marcusTook.length >= 1, marcusTook.length ? `"${marcusTook[0].result}"` : 'no take result starting "took" and naming Apollo', 'Zeus');

  const hannahRecorded = mine('Themis', (r) => r.action === 'record' && resultStarts('recorded rec-')(r));
  check('hannah-recorded', hannahRecorded.length >= 1, hannahRecorded.length ? `"${hannahRecorded[0].result}"` : 'no record result "recorded rec-..."', 'Themis');

  const t = transcriptCounts;
  const transcriptOk = t.theft >= 1 && t.need_change >= 1 && t.map_discovery >= 1;
  check('transcript', transcriptOk, `theft=${t.theft} need_change=${t.need_change} map_discovery=${t.map_discovery} (need >=1 each; -1 = query failed)`);

  let replayOk = false;
  let replayDetail = 'no replay index.json';
  const indexPath = path.join(P.replay, 'index.json');
  if (fs.existsSync(indexPath)) {
    try {
      const idx = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
      const chunks = Array.isArray(idx.chunks) ? idx.chunks : [];
      if (chunks.length >= 2) {
        const first = zlib.gunzipSync(fs.readFileSync(path.join(P.replay, chunks[0].file))).toString('utf8').split('\n')[0];
        const header = JSON.parse(first);
        replayOk = header.type === 'header';
        replayDetail = `${chunks.length} chunks, first chunk header ${replayOk ? 'ok' : 'missing'}`;
      } else {
        replayDetail = `${chunks.length} chunks (need 2)`;
      }
    } catch (err) {
      replayDetail = `replay index or first chunk unreadable: ${err.message}`;
    }
  }
  check('replay', replayOk, replayDetail);

  const log = fs.existsSync(P.log) ? fs.readFileSync(P.log, 'utf8') : '';
  const forbidden = ['decide failed', 'Invalid agentId', 'tick error'];
  const hits = forbidden.filter((text) => log.includes(text));
  const firstHit = hits.length ? log.split('\n').find((line) => hits.some((h) => line.includes(h))) : '';
  check('server-log-clean', hits.length === 0, hits.length ? `found "${hits.join('", "')}": ${firstHit.slice(0, 200)}` : 'no decide failed, Invalid agentId or tick error');

  const tomHome = opsState?.body?.agents?.find((a) => a.name === 'Apollo')?.home ?? null;
  const opsOk = opsState?.status === 200 && tomHome !== null;
  check('foods-regrow-state', opsOk, `ops/state status ${opsState?.status ?? 'none'}, Apollo home ${tomHome ? tomHome.id : 'null'}`, null);

  const leftover = leftoverServers();
  check('no-leftover-server', leftover === '', leftover === '' ? 'pgrep -f server/main.js prints nothing' : `pgrep found: ${leftover}`);

  // A FAIL shows its evidence: the last action lines of the agent concerned.
  for (const r of results) {
    if (!r.ok) {
      if (r.agent) showEvidence(r.agent, rows);
      else console.log(`  see ${P.log} for the server output`);
    }
  }
}

let runnerError = null;
try {
  await main();
} catch (err) {
  runnerError = err;
  console.log(`FAIL runner ${err.stack || err.message}`);
} finally {
  clearTimeout(hardKill);
  try { await stopServer(); } catch { /* best effort: the server may already be gone */ }
  if (!keep) fs.rmSync(scratch, { recursive: true, force: true });
  else console.log(`kept scratch folder: ${scratch}`);
}

const allPass = !runnerError && results.length > 0 && results.every((r) => r.ok);
console.log(allPass ? `ALL PASS (${results.length} checks)` : `NOT ALL PASS (${results.filter((r) => !r.ok).length} failing)`);
process.exitCode = allPass ? 0 : 1;
