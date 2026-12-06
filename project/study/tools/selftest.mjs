#!/usr/bin/env node
// A free self-test of the two things that went wrong in the first version, through the real world server:
//   1. a run that is killed in the middle of a round carries on exactly where its last full round ended: no round is
//      played twice in the logs, no reply is asked for (or paid for) twice, nothing in any agent's memory is doubled;
//   2. an outage of the model service never produces an empty round: the round is held, the run halts cleanly, waits,
//      and carries on by itself when the service is back.
// Uses the stand-in model server only. Takes about six minutes. Usage: node study/tools/selftest.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { STUDY, stageDir, readJson, jsonLines, sleep } from '../lib/basics.js';
import { loadRun, runFacts } from '../lib/tables.js';

const root = path.join(stageDir('dry'), 'run-01');
const roundsDone = () => jsonLines(path.join(root, 'rounds.jsonl')).length;
const start = (extra = []) => {
  const child = spawn(process.execPath, [path.join(STUDY, 'study.mjs'), 'dry', '--runs', '1', ...extra], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  return { child, text: () => out, done: new Promise((r) => child.on('exit', (code) => r(code))) };
};
const waitFor = async (test, seconds, what) => { for (let i = 0; i < seconds * 2; i++) { if (test()) return; await sleep(500); } throw new Error(`timed out waiting for ${what}`); };
const problems = [];
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${what}`); if (!ok) problems.push(what); };

function inspect(rounds, label) {
  const run = loadRun(root);
  const facts = runFacts(run);
  check(facts.valid, `${label}: the run counts (${facts.invalidBecause || 'whole and consistent'})`);
  check(run.rounds.length === rounds && run.rounds.every((r, i) => r.round === i + 1), `${label}: the round log holds rounds 1 to ${rounds}, each once`);
  const keys = run.decisions.map((d) => `${d.round}|${d.agent}`);
  check(keys.length === rounds * 8 && new Set(keys).size === keys.length, `${label}: exactly one decision per agent per round (${keys.length} of ${rounds * 8})`);
  const started = run.actions.filter((a) => a.phase === 'started').map((a) => a.id);
  check(new Set(started).size === started.length, `${label}: every action id is used once`);
  for (const agent of run.meta.lineup.map((l) => l.agent).slice(0, 8)) {
    const turns = readJson(path.join(root, 'data', 'conversations', `${agent}.json`))?.turns?.length ?? 0;
    if (turns !== rounds) { check(false, `${label}: ${agent}'s own conversation holds ${turns} turns, expected ${rounds}`); return run; }
  }
  check(true, `${label}: every agent's own conversation holds exactly ${rounds} turns`);
  return run;
}

console.log('1. Kill a run in the middle of a round, then carry on');
let p = start(['--fresh', '--rounds', '5']);
await waitFor(() => /run-01: starting/.test(p.text()), 120, 'the fresh start');   // the old folder is wiped before this line
await waitFor(() => roundsDone() >= 2, 240, 'round 2');
await waitFor(() => jsonLines(path.join(root, 'decisions.jsonl')).some((d) => d.round === 3), 120, 'round 3 to be under way');
p.child.kill('SIGINT');
await p.done;
const cut = readJson(path.join(root, 'checkpoint.json')).round;
const leftover = jsonLines(path.join(root, 'decisions.jsonl')).filter((d) => d.round > cut).length;
console.log(`  killed with ${cut} full rounds saved and ${leftover} decisions of a half-played round on disk`);
check(cut >= 2 && cut < 5, 'the run was stopped part-way');
p = start(['--rounds', '5']);
const code1 = await p.done;
check(code1 === 0, 'the second start finishes the run');
check(new RegExp(`carrying on at round ${cut + 1}`).test(p.text()), `it carries on at round ${cut + 1}`);
const run1 = inspect(5, 'after the restart');
const next = run1.decisions.filter((d) => d.round === cut + 1);
check(leftover === 0 || next.every((d) => d.reused === true), `the replies of round ${cut + 1} that were already given are used again, not asked for twice (${next.filter((d) => d.reused).length} of 8 reused)`);
check(run1.decisions.filter((d) => d.round <= cut).every((d) => d.launch === 1) && run1.decisions.filter((d) => d.round > cut).every((d) => d.launch === 2), 'every record says which start wrote it');
check(run1.meta.launches.length === 2, 'the run record lists both starts');

console.log('\n2. The model service goes down in the middle of a run');
p = start(['--fresh', '--rounds', '4']);
await waitFor(() => /run-01: starting/.test(p.text()), 120, 'the fresh start');
await waitFor(() => roundsDone() >= 1, 240, 'round 1');
fs.writeFileSync(path.join(stageDir('dry'), 'OUTAGE'), 'down\n');
await waitFor(() => /Waiting for the model service to come back/.test(p.text()), 240, 'the run to halt and wait');
const heldAt = roundsDone();
check(/is on hold/.test(p.text()), 'the round was held and asked again before the run gave up');
await sleep(4000);
check(roundsDone() === heldAt, `no round is played while the service is down (still ${heldAt})`);
fs.rmSync(path.join(stageDir('dry'), 'OUTAGE'));
const code2 = await p.done;
check(code2 === 0, 'after the service is back the run finishes by itself');
const run2 = inspect(4, 'after the outage');
check(run2.failures.length > 0 && run2.failures.every((f) => f.kind === 'request_failed' && f.errorKind === 'server'), `the failed requests are on record as the service's trouble (${run2.failures.length}), not as any model's`);
check(run2.rounds.every((r) => Object.values(r.outcomes).every((o) => String(o).startsWith('decided'))), 'every agent decided in every round: no empty round');

console.log(problems.length ? `\n${problems.length} problem(s):\n  ${problems.join('\n  ')}` : '\nSelf-test passed.');
process.exit(problems.length ? 1 : 0);
