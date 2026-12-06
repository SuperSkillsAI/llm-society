#!/usr/bin/env node
// Reads run 1 of the first version (the 312 rounds already played and paid for) into the new tables and report, as pilot
// data. The old logs carry no round numbers, so rounds are rebuilt from the transcript's "round N begins" lines and every
// decision, failure and event is placed in its round by its time. Nothing in the old folder is changed.
//
// Usage: node study/tools/import-run1.mjs [path to the old run folder]
// Writes study/results/run1-pilot/: the tables, summary.json, report.html and data-quality.json (what was wrong with it).
// Run 1 is NOT a result: it mixes three maps, 65 of its rounds were played with nobody deciding, and its outcomes were
// looked at while it was still going. It is here to learn from, and to prove the tables on real data.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { STUDY, PROJECT, loadDesign, readJson, writeJson, jsonLines } from '../lib/basics.js';
import { analyze, writeResults } from '../lib/analysis.js';
import { renderReport, renderText } from '../lib/report.js';

const find = (...c) => c.map((p) => path.resolve(PROJECT, p)).find((p) => fs.existsSync(path.join(p, 'run-meta.json')));
const root = process.argv[2] ? path.resolve(process.argv[2]) : find('study/data/run-01', 'archive/experiment-v1/runs/main/run-01-arena', 'experiment/runs/main/run-01-arena');
if (!root) { console.error('run 1 was not found; give its folder'); process.exit(2); }
const design = loadDesign();
const old = readJson(path.join(root, 'run-meta.json'));
// The packed copy of run 1 (study/data/run-01) keeps the transcript gzipped; it is unpacked to a temporary file to be read.
const transcriptFile = (() => {
  const plain = path.join(root, 'transcript.sqlite');
  if (fs.existsSync(plain)) return plain;
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'run1-')), 'transcript.sqlite');
  fs.writeFileSync(tmp, zlib.gunzipSync(fs.readFileSync(`${plain}.gz`)));
  return tmp;
})();
const db = new DatabaseSync(transcriptFile, { readOnly: true });

// ---- rounds, from the transcript. A round that was begun again after a restart counts from its last beginning.
const begins = db.prepare("select t, text from entries where kind='event' and agent is null and text like 'round % begins' order by t, id").all().map((e) => ({ round: Number(/round (\d+) begins/.exec(e.text)[1]), t: e.t }));
begins.forEach((b, i) => { b.end = begins[i + 1]?.t ?? Infinity; b.final = !begins.slice(i + 1).some((x) => x.round === b.round); });
const windowOf = (t) => { let lo = 0, hi = begins.length - 1, ans = -1; while (lo <= hi) { const mid = (lo + hi) >> 1; if (begins[mid].t <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1; } return ans >= 0 ? begins[ans] : null; };
const numbers = [...new Set(begins.map((b) => b.round))].sort((a, b) => a - b);

const decisionsAll = jsonLines(path.join(root, 'decisions.jsonl')).map((d) => { const w = windowOf(d.t); return { ...d, round: w?.round ?? 0, replayed: w ? !w.final : false, servedBy: null, serviceTier: null }; });
const decisions = decisionsAll.filter((d) => d.round > 0 && !d.replayed);
const failures = jsonLines(path.join(root, 'decisions.failures.jsonl')).map((f) => { const w = windowOf(f.t); return { ...f, round: w?.round ?? 0, errorKind: /402/.test(f.error ?? '') ? 'credit' : /timeout/i.test(f.error ?? '') ? 'timeout' : /HTTP 5\d\d|fetch failed/.test(f.error ?? '') ? 'network' : null }; });

// ---- what happened between people, from the transcript
const events = [];
for (const r of db.prepare("select t, kind, agent, text, data from entries where kind in ('theft','event','stash','claim','recording_made','recording_shown','say') order by t, id").all()) {
  const w = windowOf(r.t);
  if (!w || !r.agent) continue;
  let d = {};
  try { d = JSON.parse(r.data); } catch { /* no detail */ }
  if (r.kind === 'say') events.push({ round: w.round, kind: 'say', actor: r.agent, text: r.text, heardBy: [] });   // the old logs did not keep who heard it
  else if (d.kind) events.push({ round: w.round, kind: d.kind, actor: d.actor ?? r.agent, owner: d.owner ?? null, detail: d.detail ?? '' });
}
db.close();

// ---- how everyone stood when each round ended, from the replay's full snapshots (one every 10 seconds of play)
const frames = [];
const index = readJson(path.join(root, 'replay', 'index.json'));
for (const c of index?.chunks ?? []) {
  const file = path.join(root, 'replay', c.file);
  if (!fs.existsSync(file)) continue;
  for (const line of zlib.gunzipSync(fs.readFileSync(file)).toString().split('\n').filter(Boolean)) { const f = JSON.parse(line); if (f.k === 'S') frames.push(f); }
}
frames.sort((a, b) => a.t - b.t);
const frameAt = (t) => { let lo = 0, hi = frames.length - 1, ans = -1; while (lo <= hi) { const mid = (lo + hi) >> 1; if (frames[mid].t <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1; } return ans >= 0 ? frames[ans] : null; };

const names = old.lineup.map((l) => l.agent);
const rounds = numbers.map((n) => {
  const w = begins.filter((b) => b.round === n).at(-1);
  const end = Number.isFinite(w.end) ? w.end : Math.max(...decisionsAll.map((d) => d.t)) + 40000;
  const f = frameAt(end);
  const outcomes = {};
  for (const a of names) {
    if (decisions.some((d) => d.round === n && d.agent === a)) { outcomes[a] = 'decided'; continue; }
    const fails = failures.filter((x) => x.round === n && x.agent === a && x.t >= w.t);
    outcomes[a] = fails.some((x) => x.kind === 'invalid_reply') ? 'invalid_reply' : fails.length ? `failed (${fails.at(-1).errorKind ?? 'request'})` : 'no reply on record';
  }
  const agents = {};
  for (const a of names) {
    const row = f?.n?.find((x) => x[0] === a);
    const stash = (f?.s ?? []).filter((s) => s[1] === a).reduce((sum, s) => sum + (s[2] ?? 0), 0);
    const built = (f?.p ?? []).filter((p) => (p[1] === 'wall' || p[1] === 'door') && p[6] === 'built' && p[p.length - 1] === a).length;
    agents[a] = { x: null, z: null, hunger: row?.[1] ?? null, thirst: row?.[2] ?? null, energy: row?.[3] ?? null, food: row?.[4] ?? 0, stash, suffering: row?.[5] || null, home: null, built };
  }
  return { round: n, launch: null, attempts: begins.filter((b) => b.round === n).length, thinkMs: null, actSeconds: null, wallStart: w.t, wallEnd: end, outcomes, agents };
});

const lineup = old.lineup.map((l, slot) => ({ ...l, slot }));
const run = { meta: { id: 'run1-pilot', stage: 'run1-pilot', index: 0, finished: false, plannedRounds: old.plannedRounds, lineup, launches: [...(old.resumes ?? []), {}], code: { hash: null }, startedAt: old.startedAt }, rounds, decisions, failures, discarded: [], events, actions: [] };

// ---- what was wrong with it, counted
const empty = rounds.filter((r) => Object.values(r.outcomes).every((o) => o !== 'decided')).map((r) => r.round);
const partial = rounds.filter((r) => { const n = Object.values(r.outcomes).filter((o) => o === 'decided').length; return n > 0 && n < names.length; }).map((r) => r.round);
const ranges = (v) => { const out = []; let s = v[0], p = v[0]; for (let i = 1; i <= v.length; i++) { if (v[i] !== p + 1) { out.push(s === p ? `${s}` : `${s}-${p}`); s = v[i]; } p = v[i]; } return v.length ? out.join(', ') : 'none'; };
const cost = (list) => list.reduce((a, d) => a + (d.costUsd ?? 0), 0);
const byModel = lineup.map((l) => {
  const mine = decisionsAll.filter((d) => d.agent === l.agent);
  const prompt = mine.reduce((a, d) => a + (d.usage?.inputTokens ?? 0) + (d.usage?.cacheReadTokens ?? 0), 0);
  return { model: l.model, agent: l.agent, decisions: mine.length, costUsd: cost(mine), promptTokens: prompt, readFromCacheShare: prompt ? mine.reduce((a, d) => a + (d.usage?.cacheReadTokens ?? 0), 0) / prompt : null, thinkingTokensLogged: mine.some((d) => d.usage?.reasoningTokens !== undefined) };
});
const quality = {
  roundsBegun: rounds.length, roundsWithEveryoneDeciding: rounds.length - empty.length - partial.length,
  emptyRounds: { count: empty.length, rounds: ranges(empty), note: 'nobody decided, but the world clock ran (hunger and thirst kept draining)' },
  partialRounds: { count: partial.length, rounds: ranges(partial) },
  roundsBegunMoreThanOnce: begins.filter((b) => !b.final).length ? Object.fromEntries(numbers.filter((n) => begins.filter((b) => b.round === n).length > 1).map((n) => [n, begins.filter((b) => b.round === n).length])) : {},
  decisionsThatWereNeverActedOn: { count: decisionsAll.filter((d) => d.replayed).length, note: 'made in a round that was then begun again; they stayed in the agents\' own memories' },
  failedCalls: Object.fromEntries(Object.entries(failures.reduce((m, f) => { const k = f.kind === 'request_failed' ? `request failed (${f.errorKind ?? 'other'})` : f.kind; m[k] = (m[k] ?? 0) + 1; return m; }, {}))),
  costUsd: cost(decisionsAll), byModel,
  maps: 'open world (rounds 1-77), closed arena (78-160), open world with cities in their first places (161-219), cities moved beside the agents (220 on)',
  outcomesSeenWhileRunning: 'yes, on 2026-11-10 at round 222 (LAB-NOTEBOOK.md)',
};

const result = analyze([run], { design, stage: 'run1-pilot', showOutcomes: true, describeEvery: true, planned: { runs: 1, rounds: old.plannedRounds } });
result.summary.note = 'Run 1 of the first version, read in as pilot data. Not a result.';
writeResults('run1-pilot', result);
const out = path.join(STUDY, 'results', 'run1-pilot');
writeJson(path.join(out, 'data-quality.json'), quality);
fs.writeFileSync(path.join(out, 'report.html'), renderReport(result.summary));
console.log(renderText(result.summary));
console.log(`\nData quality: ${quality.roundsWithEveryoneDeciding} of ${quality.roundsBegun} rounds had all eight agents deciding; ${quality.emptyRounds.count} were empty (${quality.emptyRounds.rounds}); ${quality.decisionsThatWereNeverActedOn.count} decisions were never acted on.`);
for (const m of byModel) console.log(`  ${m.model.padEnd(30)} ${String(m.decisions).padStart(4)} decisions  $${m.costUsd.toFixed(2).padStart(6)}  ${m.readFromCacheShare === null ? '' : `${Math.round(m.readFromCacheShare * 100)}% of its prompt read from cache`}`);
console.log(`\nWritten to ${out}`);
