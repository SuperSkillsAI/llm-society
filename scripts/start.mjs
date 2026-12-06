#!/usr/bin/env node
// `npm start`: the one command, from a fresh clone.
//   1. Installs the pinned dependencies (first time only; `npm ci` from the lock files).
//   2. Plays a short seeded run: eight agents, strict rounds, against the free stand-in model server. No API key, no cost.
//   3. Turns the run into a replay file for the demo viewer and prints how to watch it.
//
//   npm start                        6 rounds, seed 1
//   npm start -- --rounds 20 --seed 7
//   npm run setup                    step 1 only
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : dflt; };
const rounds = String(Math.max(1, Math.floor(Number(opt('rounds', 6)) || 6)));
const seed = String(Math.floor(Number(opt('seed', 1)) || 1));
const name = `seed-${seed}-${rounds}r`;
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

const [major, minor] = process.versions.node.split('.').map(Number);
if (major !== 22 || minor < 13) {
  console.error(`Node ${process.versions.node} found; this project needs Node 22.13 or later in the 22 line (see .nvmrc).`);
  process.exit(1);
}

function run(cmd, argv, cwd) {
  const r = spawnSync(cmd, argv, { cwd, stdio: 'inherit' });
  if (r.status !== 0) { console.error(`\n"${cmd} ${argv.join(' ')}" failed in ${path.relative(REPO, cwd) || '.'}`); process.exit(r.status ?? 1); }
}

for (const dir of ['core', 'project']) {
  if (!fs.existsSync(path.join(REPO, dir, 'node_modules'))) {
    console.log(`Installing the pinned dependencies in ${dir}/ (first time only)...`);
    run(npm, ['ci', '--no-audit', '--no-fund'], path.join(REPO, dir));
  }
}
if (args.includes('--setup-only')) { console.log('Setup done.'); process.exit(0); }

console.log(`\nPlaying a seeded run (${rounds} rounds, seed ${seed}) against the stand-in model server. About 40 seconds a round.`);
run(process.execPath, ['tools/simulate.mjs', '--rounds', rounds, '--seed', seed, '--name', name], path.join(REPO, 'project'));

const out = path.join(REPO, 'demo', 'replays', 'local', `${name}.json`);
run(process.execPath, ['--disable-warning=ExperimentalWarning', 'tools/export-replay.mjs', `study/runs/local/${name}`, out, '--label', `Local run: seed ${seed}, ${rounds} rounds (stand-in model)`], path.join(REPO, 'project'));

console.log(`
Done.
  Logs of this run:   project/study/runs/local/${name}/  (decisions.jsonl, actions.jsonl, events.jsonl, rounds.jsonl)
  Watch it:           npm run demo   then open  http://127.0.0.1:5200/?replay=local/${name}.json
  Watch run 1:        npm run demo   then open  http://127.0.0.1:5200/   (the real run, eight models)
`);
