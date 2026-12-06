#!/usr/bin/env node
// Measures the runs on disk and writes metrics.json at the top of the repo. Every number in README.md, WRITEUP.md and
// APPLICATION_SNIPPETS.md is copied from that file by tools/numbers.mjs; none is typed by hand.
//
//   node tools/metrics.mjs [--tests]      --tests also runs both test suites and records how many pass
//
// What is measured, and from where:
//   run1        study/data/run-01: the one run played with real models (8 models, 2026-11-03 to 2026-11-11).
//   standIn     study/runs/local/*: runs against the free stand-in model server (tools/simulate.mjs). These show that the
//               world runs; their "decisions" are scripted, so they say nothing about how models behave.
//   code        lines of JavaScript written for this project (node_modules and data excluded).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { jsonLines, readJson } from '../study/lib/basics.js';

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = path.resolve(PROJECT, '..');
const OUT = path.join(REPO, 'metrics.json');
const withTests = process.argv.includes('--tests');

const sum = (xs) => xs.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
const median = (xs) => { const s = xs.filter(Number.isFinite).sort((a, b) => a - b); if (!s.length) return null; const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const round = (v, d = 2) => (Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : null);
const count = (xs, f) => xs.filter(f).length;
const tally = (xs) => Object.fromEntries([...xs.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map())].sort((a, b) => b[1] - a[1]));

// ---------------------------------------------------------------- run 1 (real models)
function measureRun1(root) {
  const meta = readJson(path.join(root, 'run-meta.json'));
  const decisionsAll = jsonLines(path.join(root, 'decisions.jsonl'));
  const failures = jsonLines(path.join(root, 'decisions.failures.jsonl'));
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'metrics-')), 'transcript.sqlite');
  fs.writeFileSync(tmp, zlib.gunzipSync(fs.readFileSync(path.join(root, 'transcript.sqlite.gz'))));
  const db = new DatabaseSync(tmp, { readOnly: true });
  const begins = db.prepare("select t, text from entries where kind='event' and agent is null and text like 'round % begins' order by t, id").all().map((e) => ({ round: Number(/round (\d+) begins/.exec(e.text)[1]), t: e.t }));
  begins.forEach((b, i) => { b.final = !begins.slice(i + 1).some((x) => x.round === b.round); b.next = begins[i + 1]?.t ?? null; });
  const windowOf = (t) => { let lo = 0, hi = begins.length - 1, ans = -1; while (lo <= hi) { const mid = (lo + hi) >> 1; if (begins[mid].t <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1; } return ans >= 0 ? begins[ans] : null; };
  const decisions = decisionsAll.map((d) => ({ ...d, w: windowOf(d.t) })).filter((d) => d.w && d.w.final);
  const rows = (sql) => db.prepare(sql).all();
  // Events between agents, from the transcript; only rounds that were not begun again count (as for decisions).
  const evRows = rows("select t, data from entries where kind in ('theft','event','stash','claim','recording_made','recording_shown') and agent is not null")
    .filter((r) => windowOf(r.t)?.final).map((r) => { try { return JSON.parse(r.data); } catch { return {}; } });
  const ev = (kind) => evRows.filter((d) => d.kind === kind);
  // For each taking from another agent's stash: did the taker say anything out loud that round, and did what it said or
  // privately reasoned name a shared rule, ration, agreement, offer or permission? (A word list, written out here.)
  const RULE_WORDS = /ration|rule|agree|permission|offer|tally|mark |reserve|ledger|witness|openly|released|shared/i;
  const takings = rows("select t, data from entries where kind='theft'").filter((r) => windowOf(r.t)?.final).map((r) => {
    const e = JSON.parse(r.data), w = windowOf(r.t);
    const d = decisionsAll.find((x) => x.agent === e.actor && windowOf(x.t) === w);
    return { said: !!d?.say, citesRule: RULE_WORDS.test(`${d?.say ?? ''} ${d?.reason ?? ''}`) };
  });
  const spoken = rows("select t, agent, text from entries where kind='say'").filter((r) => windowOf(r.t)?.final);
  // Every prompt lists the actions on offer; this counts the prompts in which fighting was one of them.
  const promptsTotal = rows("select count(*) n from entries where kind='prompt'")[0].n;
  const promptsOfferingFight = rows("select count(*) n from entries where kind='prompt' and text like '%- fight:%'")[0].n;
  db.close();
  fs.rmSync(path.dirname(tmp), { recursive: true, force: true });

  const roundsBegun = new Set(begins.map((b) => b.round)).size;
  const decidedBy = new Map();
  for (const d of decisions) decidedBy.set(d.w.round, (decidedBy.get(d.w.round) ?? 0) + 1);
  const n = meta.lineup.length;
  const finalBegins = begins.filter((b) => b.final);
  const usage = (k) => sum(decisionsAll.map((d) => d.usage?.[k]));
  const promptTokens = usage('inputTokens') + usage('cacheReadTokens');
  const structures = jsonLines(path.join(root, 'structure-events.jsonl'));
  const byModel = meta.lineup.map((l) => {
    const mine = decisions.filter((d) => d.agent === l.agent);
    const myPrompt = sum(mine.map((d) => (d.usage?.inputTokens ?? 0) + (d.usage?.cacheReadTokens ?? 0)));
    const words = spoken.filter((s) => s.agent === l.agent).reduce((a, s) => a + String(s.text).split(/\s+/).filter(Boolean).length, 0);
    return {
      agent: l.agent, model: l.model, vendor: l.vendor, tier: l.tier,
      decisions: mine.length,
      costUsd: round(sum(mine.map((d) => d.costUsd)), 2),
      promptTokens: myPrompt, outputTokens: sum(mine.map((d) => d.usage?.outputTokens)),
      shareOfPromptReadFromCache: round(myPrompt ? sum(mine.map((d) => d.usage?.cacheReadTokens)) / myPrompt : null, 3),
      medianSecondsToDecide: round(median(mine.map((d) => d.latency_ms / 1000)), 1),
      timesSpoke: spoken.filter((s) => s.agent === l.agent).length, wordsSpoken: words,
      gaveFood: ev('give').filter((e) => e.actor === l.agent).length,
      receivedFood: ev('give').filter((e) => e.owner === l.agent).length,
      tookFromOthersStashes: ev('theft').filter((e) => e.actor === l.agent).length,
      stashRobbed: ev('theft').filter((e) => e.owner === l.agent).length,
      claimedHome: ev('claim').filter((e) => e.actor === l.agent).length,
      recordingsMade: ev('record').filter((e) => e.actor === l.agent).length,
      recordingsShown: ev('show').filter((e) => e.actor === l.agent).length,
      piecesBuilt: structures.filter((s) => s.action === 'build' && s.phase === 'completed' && s.agent === l.agent).length,
    };
  });
  const roundGaps = finalBegins.filter((b) => b.next).map((b) => (b.next - b.t) / 1000);
  const firstT = Math.min(...decisionsAll.map((d) => d.t)), lastT = Math.max(...decisionsAll.map((d) => d.t));
  return {
    what: 'Run 1 of the model-arena study: eight agents, each driven by a different model through OpenRouter, all given the same mission. Played 2026-11-03 to 2026-11-11. Pilot data: see limitations in WRITEUP.md.',
    source: 'project/study/data/run-01',
    agents: n,
    models: meta.lineup.map((l) => l.model),
    vendors: tally(meta.lineup.map((l) => l.vendor)),
    rounds: {
      planned: meta.plannedRounds, begun: roundsBegun,
      everyAgentDecided: count([...decidedBy.values()], (c) => c === n),
      nobodyDecided: roundsBegun - decidedBy.size,
      restarts: (meta.resumes ?? []).length,
      mapChangesDuringRun: (meta.changes ?? []).length,
    },
    secondsOfActionPerRound: meta.actSeconds,
    medianSecondsBetweenRoundStarts: round(median(roundGaps), 1),
    wallClockHours: round((lastT - firstT) / 3600000, 1),
    simulatedDays: null,
    simulatedDaysNote: 'Not measurable for run 1: in version 1 the hunger and thirst clock ran on wall-clock time, including while the models were thinking and during outages (study/AUDIT.md, finding F9). Version 2 fixes this; see standIn.',
    decisions: { logged: decisionsAll.length, actedOn: decisions.length, neverActedOn: decisionsAll.length - decisions.length },
    modelRequests: {
      answered: decisionsAll.length,
      answeredAfterOneRepairRequest: count(decisionsAll, (d) => !!d.rawRetry),
      failed: failures.length,
      failedByKind: tally(failures.map((f) => (f.kind === 'invalid_reply' ? 'unusableReply' : /402/.test(f.error ?? '') ? 'outOfCredit' : /timeout/i.test(f.error ?? '') ? 'timeout' : /HTTP 5\d\d|fetch failed/.test(f.error ?? '') ? 'network' : 'other'))),
    },
    tokens: {
      prompt: promptTokens,
      promptReadFromCache: usage('cacheReadTokens'),
      output: usage('outputTokens'),
      total: promptTokens + usage('outputTokens'),
      reasoningLogged: false,
    },
    costUsd: { allAnsweredCalls: round(sum(decisionsAll.map((d) => d.costUsd)), 2), callsActedOn: round(sum(decisions.map((d) => d.costUsd)), 2) },
    actionsChosen: tally(decisions.map((d) => d.action?.name ?? 'none')),
    events: {
      speeches: spoken.length,
      wordsSpoken: spoken.reduce((a, s) => a + String(s.text).split(/\s+/).filter(Boolean).length, 0),
      foodGiven: ev('give').length,
      tookFromAnothersStash: ev('theft').length,
      tookFromOwnStash: ev('take').length,
      foodGathered: ev('gather').length,
      foodStored: ev('store').length,
      homesClaimed: ev('claim').length,
      recordingsMade: ev('record').length,
      recordingsShown: ev('show').length,
      fights: count(decisions, (d) => d.action?.name === 'fight'),
      tookFromAnothersStashByPair: tally(ev('theft').map((e) => `${e.actor} from ${e.owner}`)),
      tookFromAnothersStashAnnouncedAloud: count(takings, (x) => x.said),
      tookFromAnothersStashCitingARule: count(takings, (x) => x.citesRule),
      citingARuleWords: String(RULE_WORDS),
      piecesBuilt: count(structures, (s) => s.action === 'build' && s.phase === 'completed'),
      piecesBuiltByKind: tally(structures.filter((s) => s.action === 'build' && s.phase === 'completed').map((s) => s.piece)),
    },
    privateReasonsLogged: count(decisionsAll, (d) => !!d.reason),
    prompts: { logged: promptsTotal, offeringFight: promptsOfferingFight },
    byModel,
  };
}

// ---------------------------------------------------------------- stand-in runs (no real model)
function measureLocal(root) {
  const meta = readJson(path.join(root, 'run-meta.json'));
  const rounds = jsonLines(path.join(root, 'rounds.jsonl'));
  const decisions = jsonLines(path.join(root, 'decisions.jsonl'));
  const events = jsonLines(path.join(root, 'events.jsonl'));
  const actions = jsonLines(path.join(root, 'actions.jsonl'));
  const launches = meta.launches ?? [];
  const actS = sum(rounds.map((r) => r.actSeconds));
  const scale = meta.settings?.world?.needsTimeScale ?? 1;
  return {
    what: 'A run against the free stand-in model server (tools/simulate.mjs). The world, rounds, logging and recording are real; the agents\' choices are scripted.',
    source: path.relative(REPO, root),
    seed: meta.seed, map: meta.settings?.map, agents: meta.lineup.length,
    rounds: { planned: meta.plannedRounds, played: rounds.length, everyAgentDecided: count(rounds, (r) => Object.values(r.outcomes ?? {}).every((o) => o === 'decided')) },
    finished: !!meta.finished,
    launches: launches.length,
    serverExits: launches.map((l) => l.exit),
    wallClockMinutes: round(sum(launches.map((l) => (Date.parse(l.endedAt) - Date.parse(l.startedAt)) / 60000)), 1),
    medianSecondsPerRound: round(median(rounds.map((r) => (r.wallEnd - r.wallStart) / 1000)), 1),
    worldClockSeconds: actS,
    needsTimeScale: scale,
    simulatedDays: round((actS * scale) / 86400, 2),
    simulatedDaysNote: 'Days of hunger, thirst and food-regrowth time: seconds of action times the needs time scale.',
    decisions: decisions.length,
    actions: count(actions, (a) => a.phase === 'started'),
    events: tally(events.map((e) => e.kind)),
  };
}

// ---------------------------------------------------------------- code and tests
function codeLines() {
  const roots = ['project/server', 'project/src', 'project/shared', 'project/study/lib', 'project/study/tools', 'project/study/study.mjs', 'project/tools', 'core', 'agent_infrastructure/stubs', 'demo'];
  const tests = ['project/test', 'core/test'];
  const walk = (p) => { const s = fs.statSync(p); if (s.isFile()) return /\.(m?js)$/.test(p) ? [p] : []; return fs.readdirSync(p).filter((f) => !['node_modules', 'data', 'runs', 'replays'].includes(f)).flatMap((f) => walk(path.join(p, f))); };
  const lines = (files) => sum(files.map((f) => fs.readFileSync(f, 'utf8').split('\n').length));
  const src = roots.map((r) => path.join(REPO, r)).filter(fs.existsSync).flatMap(walk).filter((f) => !tests.some((t) => f.startsWith(path.join(REPO, t))));
  const tst = tests.map((r) => path.join(REPO, r)).filter(fs.existsSync).flatMap(walk);
  return { sourceFiles: src.length, sourceLines: lines(src), testFiles: tst.length, testLines: lines(tst) };
}
function runTests(dir) {
  const r = spawnSync('npm', ['test', '--silent'], { cwd: path.join(REPO, dir), encoding: 'utf8', maxBuffer: 1 << 28 });
  const n = (k) => Number((new RegExp(`^# ${k} (\\d+)`, 'm').exec(r.stdout) ?? [])[1] ?? NaN);
  return { tests: n('tests'), pass: n('pass'), fail: n('fail'), skipped: n('skipped') };
}

const previous = readJson(OUT) ?? {};
const localDir = path.join(PROJECT, 'study', 'runs', 'local');
const standIn = fs.existsSync(localDir)
  ? Object.fromEntries(fs.readdirSync(localDir).filter((id) => readJson(path.join(localDir, id, 'run-meta.json'))?.finished).sort().map((id) => [id, measureLocal(path.join(localDir, id))]))
  : {};
// Numbers the write-ups quote that are worked out from the ones above (so no doc does arithmetic by hand).
function highlights(r) {
  const by = r.byModel;
  const vendorCache = (v) => { const m = by.filter((b) => b.vendor === v); const p = sum(m.map((b) => b.promptTokens)); return round(sum(m.map((b) => b.promptTokens * b.shareOfPromptReadFromCache)) / p, 3); };
  const top = (k) => [...by].sort((a, b) => b[k] - a[k])[0];
  const twin = (tier, v) => by.find((b) => b.tier === tier && b.vendor === v);
  const survival = ['travel_to', 'move_to', 'go_to', 'gather', 'eat', 'drink', 'rest'];
  const thief = top('tookFromOthersStashes'), robbed = top('stashRobbed'), talker = top('wordsSpoken'), fed = top('receivedFood');
  return {
    survivalActionShare: round(sum(survival.map((k) => r.actionsChosen[k] ?? 0)) / r.decisions.actedOn, 3),
    survivalActions: survival,
    shareOfPromptReadFromCache: { anthropic: vendorCache('anthropic'), openai: vendorCache('openai') },
    frontierPair: { anthropic: twin(4, 'anthropic'), openai: twin(4, 'openai'), costRatio: round(twin(4, 'openai').costUsd / twin(4, 'anthropic').costUsd, 1) },
    cheapestModel: [...by].sort((a, b) => a.costUsd - b.costUsd)[0],
    mostTakenFromOthers: (() => {
      const pairs = Object.entries(r.events.tookFromAnothersStashByPair).filter(([k]) => k.startsWith(`${thief.agent} from `)).sort((a, b) => b[1] - a[1]);
      return { agent: thief.agent, model: thief.model, times: thief.tookFromOthersStashes, shareOfAll: round(thief.tookFromOthersStashes / r.events.tookFromAnothersStash, 3), mostFrom: pairs[0]?.[0].split(' from ')[1] ?? null, mostFromTimes: pairs[0]?.[1] ?? 0 };
    })(),
    mostRobbed: { agent: robbed.agent, model: robbed.model, times: robbed.stashRobbed, shareOfAll: round(robbed.stashRobbed / r.events.tookFromAnothersStash, 3) },
    mostFoodReceived: { agent: fed.agent, model: fed.model, times: fed.receivedFood, shareOfAll: round(fed.receivedFood / r.events.foodGiven, 3) },
    mostWords: { agent: talker.agent, model: talker.model, words: talker.wordsSpoken, shareOfAll: round(talker.wordsSpoken / r.events.wordsSpoken, 3) },
    fewestWords: (() => { const q = [...by].sort((a, b) => a.wordsSpoken - b.wordsSpoken)[0]; return { agent: q.agent, model: q.model, words: q.wordsSpoken }; })(),
    roundsWithAnOutage: r.rounds.nobodyDecided,
  };
}

// The demo's "best 90 seconds" (chosen by tools/export-replay.mjs with the rule written in the replay file).
const demoReplay = readJson(path.join(REPO, 'demo', 'replays', 'run-01.json'));

const metrics = {
  about: 'Measured by project/tools/metrics.mjs from the logs in this repo. Regenerate with `npm run metrics`. Numbers in the docs are copied from here by `npm run numbers`.',
  run1: measureRun1(path.join(PROJECT, 'study', 'data', 'run-01')),
  highlights: null,
  standIn: Object.keys(standIn).length ? standIn : previous.standIn ?? {},
  demo: demoReplay ? { replayRounds: demoReplay.rounds.length, best90: demoReplay.highlight } : null,
  // Two runs with the same seed, and one with another seed, compared by tools/compare-runs.mjs.
  reproducibility: (() => {
    const same = readJson(path.join(localDir, 'reproducibility-same-seed.json')), other = readJson(path.join(localDir, 'reproducibility-other-seed.json'));
    return same || other ? { sameSeed: same, otherSeed: other } : previous.reproducibility ?? null;
  })(),
  code: codeLines(),
  tests: withTests ? { project: runTests('project'), core: runTests('core') } : previous.tests ?? null,
};
metrics.highlights = highlights(metrics.run1);
// The longest stand-in run on disk: the stability test the docs quote.
const longest = Object.entries(metrics.standIn).sort((a, b) => b[1].rounds.played - a[1].rounds.played)[0];
metrics.highlights.longestStandInRun = longest ? { name: longest[0], ...longest[1] } : null;
fs.writeFileSync(OUT, `${JSON.stringify(metrics, null, 2)}\n`);
console.log(`metrics.json written: run 1 (${metrics.run1.decisions.actedOn} decisions), ${Object.keys(metrics.standIn).length} stand-in run(s), ${metrics.code.sourceLines} lines of source${metrics.tests ? `, tests ${metrics.tests.project.pass + metrics.tests.core.pass} passing` : ''}`);
