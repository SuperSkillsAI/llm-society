#!/usr/bin/env node
// Measures how alike two runs are: the same seed should give the same lineup and, round by round, the same choices.
// Positions can still drift a little, because the world's physics runs in real time on a machine that is doing other
// things too. Prints a summary and writes it as JSON if an out file is given.
//
//   node tools/compare-runs.mjs <run folder A> <run folder B> [out.json]
import fs from 'node:fs';
import path from 'node:path';
import { jsonLines, readJson } from '../study/lib/basics.js';

const [a, b, out] = process.argv.slice(2);
if (!a || !b) { console.error('usage: compare-runs.mjs <run A> <run B> [out.json]'); process.exit(2); }
const load = (root) => ({
  meta: readJson(path.join(root, 'run-meta.json')),
  decisions: jsonLines(path.join(root, 'decisions.jsonl')),
  rounds: jsonLines(path.join(root, 'rounds.jsonl')),
});
const A = load(path.resolve(a)), B = load(path.resolve(b));
const key = (d) => `${d.round}|${d.agent}`;
const choice = (d) => JSON.stringify({ action: d.action, say: d.say ?? null });
const mapB = new Map(B.decisions.map((d) => [key(d), d]));
const both = A.decisions.filter((d) => mapB.has(key(d)));
const same = both.filter((d) => choice(d) === choice(mapB.get(key(d))));
const endB = new Map(B.rounds.map((r) => [r.round, r]));
const drifts = [];
for (const r of A.rounds) {
  const rb = endB.get(r.round);
  if (!rb) continue;
  for (const [name, p] of Object.entries(r.agents ?? {})) {
    const q = rb.agents?.[name];
    if (Number.isFinite(p.x) && Number.isFinite(q?.x)) drifts.push(Math.hypot(p.x - q.x, p.z - q.z));
  }
}
drifts.sort((x, y) => x - y);
const result = {
  runs: [path.relative(process.cwd(), path.resolve(a)), path.relative(process.cwd(), path.resolve(b))],
  seeds: [A.meta?.seed, B.meta?.seed],
  sameLineup: JSON.stringify(A.meta?.lineup?.map((l) => [l.agent, l.model])) === JSON.stringify(B.meta?.lineup?.map((l) => [l.agent, l.model])),
  decisionsCompared: both.length,
  sameChoice: same.length,
  sameChoiceShare: both.length ? Math.round((same.length / both.length) * 1000) / 1000 : null,
  endOfRoundPositionsCompared: drifts.length,
  medianPositionDifferenceM: drifts.length ? Math.round(drifts[drifts.length >> 1] * 100) / 100 : null,
  maxPositionDifferenceM: drifts.length ? Math.round(drifts.at(-1) * 100) / 100 : null,
};
console.log(JSON.stringify(result, null, 2));
if (out) fs.writeFileSync(path.resolve(out), `${JSON.stringify(result, null, 2)}\n`);
