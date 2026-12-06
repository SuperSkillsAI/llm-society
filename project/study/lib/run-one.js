// Plays one run: starts the world server with the eight agents on the frozen map, in strict rounds, and waits until every
// round is played, the run halts itself (trouble on the way to the models) or someone stops it. Everything the run used is
// frozen into its own folder first, and run-meta.json records it, so the run can be reproduced and checked.
// A run that was played before simply carries on after its last full round: the server restores that round's checkpoint.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { STUDY, PROJECT, runDir, mapFile, readJson, writeJson, sha, assignLineup, runId, codeHash } from './basics.js';

const STAGE_SALT = { dry: 1, pilot: 2, main: 3, local: 4 };
export const PAUSE_FILE = path.join(STUDY, 'PAUSE');

export const lastFullRound = (root) => readJson(path.join(root, 'checkpoint.json'))?.round ?? 0;

// Sets the run folder up (first time only) and returns { root, meta, launch }.
// id and seed may be given (tools/simulate.mjs names its runs and takes the seed from the command line).
export function prepareRun({ design, stage, index, rounds, id: givenId = null, seed: givenSeed = null }) {
  const id = givenId ?? runId(index), root = runDir(stage, id), metaFile = path.join(root, 'run-meta.json');
  const prior = readJson(metaFile);
  if (prior) return { id, root, metaFile, meta: prior, launch: (prior.launches?.length ?? 0) + 1 };
  for (const d of ['world', 'data', 'memory', 'replay']) fs.mkdirSync(path.join(root, d), { recursive: true });
  fs.cpSync(path.join(PROJECT, 'world'), path.join(root, 'world'), { recursive: true });
  // Which model plays which agent in this run (a Latin square over the runs of a stage).
  const models = assignLineup({ models: design.models, seed: (stage === 'local' && givenSeed !== null ? givenSeed : design.seed) + STAGE_SALT[stage], runIndex: index });
  const lineup = design.agentNames.map((agent, slot) => ({ agent, slot, model: models[slot].id, vendor: models[slot].vendor, tier: models[slot].tier, host: design.pinHost ? models[slot].host ?? null : null }));
  fs.writeFileSync(path.join(root, 'world', 'agents.json'), JSON.stringify(lineup.map((l) => ({
    name: l.agent, group: 'arena', mission: 'missions/goal.md', model: l.model, effort: design.modelEffort, ...(l.host ? { providerOrder: [l.host] } : {}),
  })), null, 2));
  fs.copyFileSync(mapFile(design.map), path.join(root, 'map.json'));
  const code = codeHash();
  const meta = {
    id, stage, index, study: design.study, startedAt: new Date().toISOString(), plannedRounds: rounds,
    settings: { modelEffort: design.modelEffort, maxOutputTokens: design.maxOutputTokens, pinHost: !!design.pinHost, serviceTier: design.serviceTier ?? null, claudeCacheLifetime: design.claudeCacheLifetime ?? '5m', world: design.world, thinkTimeoutSeconds: design.limits.thinkTimeoutSeconds, map: design.map },
    seed: givenSeed ?? design.seed + STAGE_SALT[stage] * 100003 + index * 7919,
    lineup,
    files: { map: sha(path.join(root, 'map.json')), ...Object.fromEntries(['agents.json', 'context.md', 'missions/goal.md'].map((f) => [f, sha(path.join(root, 'world', f))])) },
    code, node: process.version, platform: `${os.platform()} ${os.release()}`,
    launches: [], finished: false,
  };
  writeJson(metaFile, meta);
  return { id, root, metaFile, meta, launch: 1 };
}

// host: where the model calls go (the gate, or a stand-in). key: the API key (never written anywhere).
// Resolves { id, finished, halted, reason, round } when the server has exited.
export function playRun({ design, stage, index, rounds, host, key, port = 5191, say = console.log, onRound = () => {}, retry = null, id: givenId = null, seed = null }) {
  const { id, root, metaFile, meta, launch } = prepareRun({ design, stage, index, rounds, id: givenId, seed });
  if (meta.finished) return Promise.resolve({ id, finished: true, halted: false, reason: 'already played', round: meta.plannedRounds });
  const total = meta.plannedRounds;
  const from = lastFullRound(root) + 1;
  const thinkMs = design.limits.thinkTimeoutSeconds * 1000;
  const env = {
    ...process.env,
    MANIFEST_FILE: path.join(root, 'map.json'),
    MODEL_PROVIDER: 'openai', MODEL_HOST: `${host}/run/${id}`, MODEL_OPENROUTER: '1', MODEL_NAME: design.models[0].id, MODEL_API_KEY: key,
    MODEL_MAX_CONCURRENCY: String(design.agentNames.length), MODEL_EFFORT: String(design.modelEffort), MODEL_MAX_TOKENS: String(design.maxOutputTokens),
    MODEL_TIMEOUT_MS: String(thinkMs - 15000),   // a call always ends before its round's time limit
    MODEL_SERVICE_TIER: design.serviceTier ?? '', MODEL_CACHE_TTL: design.claudeCacheLifetime ?? '',
    LOCKSTEP_ROUNDS: String(total), LOCKSTEP_START_ROUND: '1', LOCKSTEP_STRICT: '1', LOCKSTEP_LAUNCH: String(launch),
    LOCKSTEP_ACT_SECONDS: String(design.world.actSeconds), LOCKSTEP_MIN_ACT_SECONDS: String(design.world.minActSeconds),
    LOCKSTEP_THINK_TIMEOUT_MS: String(thinkMs), LOCKSTEP_PAUSE_FILE: PAUSE_FILE,
    LOCKSTEP_RETRY_BASE_MS: String((retry?.firstWaitSeconds ?? design.retry.firstWaitSeconds) * 1000), LOCKSTEP_RETRY_MAX_MS: String((retry?.longestWaitSeconds ?? design.retry.longestWaitSeconds) * 1000),
    STUDY_RUN_DIR: root, STUDY_SEED: String(meta.seed), STUDY_SESSION: `${design.study}/${stage}/${id}`, OBSERVER_LOG: '0',
    CONTEXT_TOKENS: String(design.world.memoryTokens), NEEDS_TIME_SCALE: String(design.world.needsTimeScale),
    BOT_COUNT: String(design.agentNames.length), WORLD_PORT: String(port),
    OPERATOR_TOKEN: crypto.randomBytes(16).toString('hex'),   // nobody steers a study run from the operator page
    SPEND_LIMIT_USD_PER_DAY: String(design.budgetUsd * 100),  // the gate holds the study's limit; the world's own must not cut in
    WORLD_DATA_DIR: path.join(root, 'data'), WORLD_CACHE_DIR: path.join(STUDY, 'cache', design.map), AGENT_MEMORY_DIR: path.join(root, 'memory'),
    OBSERVER_LOG_DIR: path.join(root, 'observer'), REPLAY_DIR: path.join(root, 'replay'), SIM_DIR: path.join(root, 'sim'),
    DECISION_LOG: path.join(root, 'decisions.jsonl'), ACTION_LOG: path.join(root, 'actions.jsonl'), STRUCTURE_LOG: path.join(root, 'structure-events.jsonl'),
    TRANSCRIPT_DB: path.join(root, 'transcript.sqlite'),
    MISSIONS_DIR: path.join(root, 'world', 'missions'), WORLD_CONTEXT_FILE: path.join(root, 'world', 'context.md'), AGENTS_FILE: path.join(root, 'world', 'agents.json'),
  };
  for (const k of ['STUB_BRAIN', 'BRAIN_MODULE', 'ANTHROPIC_API_KEY', 'START_PAUSED', 'LOCKSTEP_CONTROL_DIR', 'MODEL_NVIDIA']) delete env[k];
  for (const k of ['MODEL_SERVICE_TIER', 'MODEL_CACHE_TTL']) if (!env[k]) delete env[k];
  fs.mkdirSync(env.WORLD_CACHE_DIR, { recursive: true });
  fs.mkdirSync(env.SIM_DIR, { recursive: true });

  return new Promise((resolve) => {
    const startedAt = new Date().toISOString();
    const logFile = fs.createWriteStream(path.join(root, 'server.log'), { flags: 'a' });
    logFile.write(`\n===== launch ${launch} at ${startedAt}, from round ${from} of ${total} =====\n`);
    const child = spawn(process.execPath, ['server/main.js'], { cwd: PROJECT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let round = from - 1, done = false, haltReason = null, stopReason = null, buffer = '';
    const stop = (why) => { if (stopReason) return; stopReason = why; child.kill('SIGINT'); setTimeout(() => child.kill('SIGKILL'), 45000).unref(); };
    child.stdout.on('data', (d) => {
      logFile.write(d);
      buffer += d.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        const r = /ROUND_DONE (\d+)/.exec(line);
        if (r) { round = Number(r[1]); onRound(round, total); }
        const h = /LOCKSTEP_HALT round \d+: (.*)$/.exec(line);
        if (h) haltReason = h[1];
        const hold = /round (\d+): could not reach the model for (.*); the world stays frozen and they are asked again in (\d+) s/.exec(line);
        if (hold) say(`  ${id}: round ${hold[1]} is on hold (${hold[2]}); asking again in ${hold[3]} s`);
        if (/PAUSED before round/.test(line)) say(`  ${id}: paused (${line.replace(/^.*PAUSED/, 'PAUSED').trim()})`);
        if (/RESUMED at round/.test(line)) say(`  ${id}: carrying on`);
        if (!done && line.includes('LOCKSTEP_DONE')) { done = true; stop('every round is played'); }
      }
    });
    child.stderr.on('data', (d) => logFile.write(d));
    const onSignal = () => stop('stopped by hand');
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    // A run that is still going after this many hours of unpaused time is cut off (it can be carried on).
    let activeMs = 0;
    const wall = setInterval(() => {
      if (fs.existsSync(PAUSE_FILE)) return;
      activeMs += 5000;
      if (activeMs >= design.limits.wallHoursPerRun * 3600_000) stop('the time limit for one run was reached');
    }, 5000);
    child.on('exit', (code, signal) => {
      clearInterval(wall);
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      logFile.end();
      const full = lastFullRound(root);
      const finished = done && full >= total;
      const reason = finished ? 'every round is played' : haltReason ? `halted: ${haltReason}` : stopReason ?? `the server stopped by itself (exit ${code ?? signal})`;
      const now = readJson(metaFile) ?? meta;
      now.launches = [...(now.launches ?? []), { launch, startedAt, endedAt: new Date().toISOString(), fromRound: from, lastFullRound: full, exit: code ?? signal, reason }];
      now.finished = finished;
      if (finished) now.endedAt = new Date().toISOString();
      writeJson(metaFile, now);
      resolve({ id, finished, halted: !!haltReason, reason, round: full, exit: code ?? signal });
    });
  });
}
