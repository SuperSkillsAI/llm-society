#!/usr/bin/env node
// Turns a run's logs into one replay file for the static demo viewer (demo/). Everything in the file is copied from the
// logs; nothing is invented. Per round and per agent: where it stood when it decided, how hungry and thirsty it was, what
// it chose to do, what it said out loud and the reason it gave privately. Per round: what happened between agents
// (gifts, thefts, stashes, claims, recordings). The map is drawn from the run's own map files (no 3D models).
//
//   node tools/export-replay.mjs <run folder> <out.json> [--label "..."]
//
// Works on runs of the current version (decisions carry their round) and on run 1 of version 1 (study/data/run-01),
// whose rounds are rebuilt from the transcript's "round N begins" lines exactly as study/tools/import-run1.mjs does.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { jsonLines, readJson } from '../study/lib/basics.js';

const args = process.argv.slice(2);
const opt = (name, dflt = null) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : dflt; };
const [srcArg, outArg] = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')));
if (!srcArg || !outArg) { console.error('usage: export-replay.mjs <run folder> <out.json> [--label "..."]'); process.exit(2); }
const root = path.resolve(srcArg), out = path.resolve(outArg);
const meta = readJson(path.join(root, 'run-meta.json'));
if (!meta) { console.error(`no run-meta.json in ${root}`); process.exit(2); }

const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
const r3 = (v) => (Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null);
const names = meta.lineup.map((l) => l.agent);

// ---- the map(s), reduced to what a top-down drawing needs
function drawable(map) {
  const L = map.layout ?? {};
  const pts = (list) => (list ?? []).map(([x, z]) => [r2(x), r2(z)]);
  return {
    walkable: L.worldBounds ?? L.bounds ?? null,
    zones: (map.zones ?? []).map((z) => ({ name: z.name, rect: z.rect.map(r2) })),
    ponds: (L.ponds ?? []).map((p) => ({ name: p.name, polygon: pts(p.polygon) })),
    food: (L.food?.sources ?? []).map((f) => [r2(f.x), r2(f.z)]),
    blocks: (L.blocks ?? []).map((b) => [r2(b.x), r2(b.z), b.w, b.d, b.rot ?? 0]),
    lines: { redWall: pts(L.redWall?.centerline), westEdge: pts(L.westEdge?.polyline), track: pts(L.track?.outline) },
  };
}
// Which map each round was played on. Run 1 changed maps at rounds 78, 161 and 220 (run-meta.json "changes").
let maps;
if (fs.existsSync(path.join(root, 'map.closed-rounds-78-160.json'))) {
  const open = readJson(path.join(root, 'map.open-original-positions-rounds-161-219.json'));
  maps = [
    { fromRound: 1, toRound: 77, note: 'open world', ...drawable(open) },
    { fromRound: 78, toRound: 160, note: 'closed arena (cities removed)', ...drawable(readJson(path.join(root, 'map.closed-rounds-78-160.json'))) },
    { fromRound: 161, toRound: 219, note: 'open world again', ...drawable(open) },
    { fromRound: 220, toRound: null, note: 'cities moved next to the food', ...drawable(readJson(path.join(root, 'map.json'))) },
  ];
} else {
  maps = [{ fromRound: 1, toRound: null, note: meta.settings?.map ?? '', ...drawable(readJson(path.join(root, 'map.json'))) }];
}

// ---- decisions, failures and events, each placed in its round
let decisions, events, roundList, roundEnds = new Map(), rebuilt = false;
const allDecisions = jsonLines(path.join(root, 'decisions.jsonl'));
if (allDecisions.length && allDecisions.every((d) => Number.isInteger(d.round))) {
  // Current version: every record carries its round; a round played again after a restart keeps its last launch.
  const lastLaunch = new Map();
  for (const d of allDecisions) lastLaunch.set(d.round, Math.max(lastLaunch.get(d.round) ?? 0, d.launch ?? 1));
  decisions = allDecisions.filter((d) => (d.launch ?? 1) === lastLaunch.get(d.round) && !d.reused);
  events = jsonLines(path.join(root, 'events.jsonl')).filter((e) => e.kind !== 'say');
  for (const r of jsonLines(path.join(root, 'rounds.jsonl'))) roundEnds.set(r.round, r);
  roundList = [...new Set([...decisions.map((d) => d.round), ...roundEnds.keys()])].sort((a, b) => a - b);
} else {
  // Run 1: no round numbers in the logs. Rounds come from the transcript, as in study/tools/import-run1.mjs.
  rebuilt = true;
  const plain = path.join(root, 'transcript.sqlite');
  const file = fs.existsSync(plain) ? plain : (() => {
    const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'replay-')), 'transcript.sqlite');
    fs.writeFileSync(tmp, zlib.gunzipSync(fs.readFileSync(`${plain}.gz`)));
    return tmp;
  })();
  const db = new DatabaseSync(file, { readOnly: true });
  const begins = db.prepare("select t, text from entries where kind='event' and agent is null and text like 'round % begins' order by t, id").all().map((e) => ({ round: Number(/round (\d+) begins/.exec(e.text)[1]), t: e.t }));
  begins.forEach((b, i) => { b.final = !begins.slice(i + 1).some((x) => x.round === b.round); });
  const windowOf = (t) => { let lo = 0, hi = begins.length - 1, ans = -1; while (lo <= hi) { const mid = (lo + hi) >> 1; if (begins[mid].t <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1; } return ans >= 0 ? begins[ans] : null; };
  decisions = allDecisions.map((d) => { const w = windowOf(d.t); return { ...d, round: w?.round ?? 0, replayed: w ? !w.final : false }; }).filter((d) => d.round > 0 && !d.replayed);
  events = [];
  for (const row of db.prepare("select t, kind, agent, data from entries where kind in ('theft','event','stash','claim','recording_made','recording_shown') and agent is not null order by t, id").all()) {
    const w = windowOf(row.t);
    if (!w || !w.final) continue;
    let d = {};
    try { d = JSON.parse(row.data); } catch { continue; }
    if (d.kind) events.push({ round: w.round, kind: d.kind, actor: d.actor ?? row.agent, owner: d.owner ?? null, detail: d.detail ?? '' });
  }
  db.close();
  roundList = [...new Set(begins.map((b) => b.round))].sort((a, b) => a - b);
}

// ---- one entry per round
const byRound = new Map();
for (const d of decisions) { if (!byRound.has(d.round)) byRound.set(d.round, new Map()); byRound.get(d.round).set(d.agent, d); }
const evByRound = new Map();
for (const e of events) { if (!evByRound.has(e.round)) evByRound.set(e.round, []); evByRound.get(e.round).push(e); }
const last = new Map();
const rounds = roundList.map((n) => {
  const ds = byRound.get(n) ?? new Map();
  const end = roundEnds.get(n);
  const agents = {};
  for (const name of names) {
    const d = ds.get(name);
    const self = d?.contextSnapshot?.self;
    const prev = last.get(name);
    const entry = d && self?.feet ? {
      x: r2(self.feet.x), z: r2(self.feet.z),
      hunger: r3(self.needs?.hunger), thirst: r3(self.needs?.thirst), food: self.needs?.food ?? 0,
      act: d.action?.name ?? null,
      target: d.action?.args?.who ?? d.action?.args?.zone ?? d.action?.args?.target_id ?? d.action?.args?.stash_id ?? null,
      say: d.say || null,
      reason: d.reason || null,
    } : prev ? { x: prev.ex ?? prev.x, z: prev.ez ?? prev.z, hunger: prev.hunger, thirst: prev.thirst, food: prev.food, act: null, target: null, say: null, reason: null, noDecision: true } : null;
    if (entry && end?.agents?.[name] && Number.isFinite(end.agents[name].x)) { entry.ex = r2(end.agents[name].x); entry.ez = r2(end.agents[name].z); }
    if (entry) last.set(name, entry);
    agents[name] = entry;
  }
  return {
    r: n,
    decided: ds.size,
    agents,
    events: (evByRound.get(n) ?? []).map((e) => ({ kind: e.kind, actor: e.actor, other: e.owner ?? null, detail: e.detail ?? null })),
  };
});

// The "best 90 seconds": the stretch of rounds with the most going on between agents, for the viewer's B key. The viewer
// plays one round every SECONDS_PER_ROUND seconds, so 90 seconds is WINDOW rounds. Each round scores
//   3 per theft + 2 per gift of food + 2 per recording shown + 1 per home claimed + 1 per recording made + 0.5 per speech.
// The stretch stays on one map (run 1 changed maps three times) and holds no round where nobody decided (an outage).
// Ties go to the earliest stretch.
const SECONDS_PER_ROUND = 2.5, WINDOW = Math.round(90 / SECONDS_PER_ROUND);
const WEIGHTS = { theft: 3, give: 2, show: 2, claim: 1, record: 1 };
const scoreOf = (rd) => (rd.decided ? rd.events.reduce((a, e) => a + (WEIGHTS[e.kind] ?? 0), 0) + 0.5 * Object.values(rd.agents).filter((a) => a?.say).length : 0);
const scores = rounds.map(scoreOf);
let best = { from: 0, score: -1 };
const mapOf = (n) => maps.findIndex((m) => n >= m.fromRound && (m.toRound === null || n <= m.toRound));
for (let i = 0; i + WINDOW <= Math.max(rounds.length, WINDOW); i++) {
  const win = rounds.slice(i, i + WINDOW);
  if (win.some((rd) => mapOf(rd.r) !== mapOf(win[0].r) || !rd.decided)) continue;
  const s = scores.slice(i, i + WINDOW).reduce((a, b) => a + b, 0);
  if (s > best.score) best = { from: i, score: s };
}
const span = rounds.slice(best.from, best.from + WINDOW);
const highlight = span.length ? {
  fromRound: span[0].r, toRound: span.at(-1).r, rounds: span.length, seconds: span.length * SECONDS_PER_ROUND, score: best.score,
  counts: Object.fromEntries(['theft', 'give', 'show', 'claim', 'record'].map((k) => [k, span.reduce((a, rd) => a + rd.events.filter((e) => e.kind === k).length, 0)])),
  speeches: span.reduce((a, rd) => a + Object.values(rd.agents).filter((x) => x?.say).length, 0),
  rule: `the ${WINDOW} rounds in a row with the highest score: 3 per theft, 2 per gift, 2 per recording shown, 1 per home claimed, 1 per recording made, 0.5 per speech`,
} : null;

const replay = {
  format: 'llm-society-replay',
  playback: { secondsPerRound: SECONDS_PER_ROUND },
  highlight,
  version: 1,
  about: 'Made by project/tools/export-replay.mjs from the run logs named in "source". Positions are where each agent stood when it decided (and, for current-version runs, where it stood when the round ended). Between those points the viewer draws a straight line.',
  source: path.relative(path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..'), root),
  label: opt('label', meta.id),
  run: {
    id: meta.id, startedAt: meta.startedAt, endedAt: meta.endedAt ?? null, plannedRounds: meta.plannedRounds,
    actSeconds: meta.actSeconds ?? meta.settings?.world?.actSeconds ?? null,
    models: meta.stage === 'local' || meta.stage === 'dry' ? 'stand-in (scripted, no real model)' : 'real models via OpenRouter',
    seed: meta.seed ?? null, roundsRebuiltFromTranscript: rebuilt,
  },
  agents: meta.lineup.map((l) => ({ name: l.agent, model: l.model, vendor: l.vendor, tier: l.tier })),
  maps,
  rounds,
};
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(replay));
const kb = Math.round(fs.statSync(out).size / 1024);
console.log(`${replay.label}: ${rounds.length} rounds, ${decisions.length} decisions, ${events.length} events -> ${path.relative(process.cwd(), out)} (${kb} KB)`);
