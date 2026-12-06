#!/usr/bin/env node
// One seeded, headless run of the world, free of charge. The eight agents of the model-arena study play strict rounds
// against the stand-in model server (study/lib/stand-in.js): it answers the way the real model service does, with a
// simple deterministic person behind each agent, so no API key is needed and nothing is spent. Then the run is turned
// into a replay file for the demo viewer and into metrics.
//
//   node tools/simulate.mjs [--rounds 6] [--seed 1] [--map arena-closed] [--name seed-1]
//
// Writes study/runs/local/<name>/ (logs, transcript, checkpoints, the 3D recording) and prints where. The map defaults to
// arena-closed, the study's walled arena with no city models (the city models are not in the public repo).
// The seed decides which model plays which agent, each stand-in agent's temper, and every random draw in the world server.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { loadDesign, runDir, stageDir, readJson, mapFile } from '../study/lib/basics.js';
import { createGate, createLedger } from '../study/lib/gate.js';
import { playRun } from '../study/lib/run-one.js';
import { createStandIn } from '../study/lib/stand-in.js';

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : dflt; };
const rounds = Math.max(1, Math.floor(Number(opt('rounds', 6))));
const seed = Math.floor(Number(opt('seed', 1)));
const map = opt('map', 'arena-closed');
const name = opt('name', `seed-${seed}-${rounds}r`);
if (!Number.isFinite(rounds) || !Number.isFinite(seed)) { console.error('--rounds and --seed must be numbers'); process.exit(2); }
if (!fs.existsSync(mapFile(map))) { console.error(`no map "${map}" in study/maps/`); process.exit(2); }

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

const design = { ...loadDesign(), map };
const root = runDir('local', name);
if (readJson(path.join(root, 'run-meta.json'))?.finished) {
  console.log(`${name} was already played in full: ${path.relative(process.cwd(), root)}. Use another --name or --seed.`);
  process.exit(0);
}
fs.mkdirSync(stageDir('local'), { recursive: true });

const standIn = createStandIn({ models: design.models, faultDir: stageDir('local'), delayMs: 60, seed });
const upstream = await standIn.listen(0);
const ledger = createLedger({ file: path.join(stageDir('local'), 'stand-in-spend.json'), capUsd: 1e9 });
const gate = createGate({ upstream, rpm: design.limits.callsPerMinute, ledger, timeoutMs: design.limits.thinkTimeoutSeconds * 1000 - 20000, log: () => {} });
const host = await gate.listen(0);
const port = await freePort();

const started = Date.now();
console.log(`${name}: ${design.agentNames.length} agents, ${rounds} rounds, seed ${seed}, map ${map}, stand-in model server (no API key, nothing spent)`);
const r = await playRun({
  design, stage: 'local', index: 0, rounds, host, key: 'stand-in', port, id: name, seed,
  retry: { firstWaitSeconds: 1, longestWaitSeconds: 2 },
  onRound: (round, total) => console.log(`  round ${round} of ${total} played (${Math.round((Date.now() - started) / 1000)} s)`),
});
await gate.close?.();
await standIn.close();

console.log(r.finished
  ? `${name}: every round is played in ${Math.round((Date.now() - started) / 1000)} s. Logs: ${path.relative(process.cwd(), root)}`
  : `${name}: stopped after round ${r.round} (${r.reason}). Logs: ${path.relative(process.cwd(), root)}`);
process.exit(r.finished ? 0 : 1);
