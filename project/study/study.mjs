#!/usr/bin/env node
// The whole study from one command.
//
//   node study/study.mjs              do the next step (checks everything first, and asks before any money is spent)
//   node study/study.mjs dry          a free end-to-end test against a stand-in model server (add --fresh to start it over)
//   node study/study.mjs check        only the checks; nothing is started or spent
//   node study/study.mjs status       where things stand
//   node study/study.mjs pause        hold the run that is playing after its current round (resume: carry on)
//   node study/study.mjs report       rebuild the tables and report.html from the runs on disk
//   node study/study.mjs score        blind scoring of what was said and thought (after the main stage; asks first)
//   node study/study.mjs deviate "why"   record a change to the locked plan, with its reason, and carry on under it
//
// Options: --yes (do not ask), --key-file FILE (default: design.json "keyFile"), --stage NAME (for report and score).
// What it does, in order: pilot (1 short run: measures cost, speed, caching) -> picks the number and length of the main
// runs from that cost and the budget -> locks the plan -> plays the main runs one after another, carrying on by itself
// after an outage -> tables, statistics and report.html. A run that was stopped for any reason carries on at its last full
// round; nothing is ever reset. The key is read from its file and is never printed, logged or copied.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import { STUDY, PROJECT, loadDesign, fingerprint, stageDir, runDir, resultsDir, mapFile, readJson, writeJson, readKey, runId, money, sleep, sha } from './lib/basics.js';
import { createLedger, createGate, creditStatus, listModels, listEndpoints } from './lib/gate.js';
import { playRun, lastFullRound, PAUSE_FILE } from './lib/run-one.js';
import { createStandIn } from './lib/stand-in.js';
import { loadStage, analyze, writeResults, loadCoded } from './lib/analysis.js';
import { renderReport, renderText } from './lib/report.js';
import { panelRows } from './lib/tables.js';

const args = process.argv.slice(2);
const cmd = args[0] && !args[0].startsWith('--') ? args[0] : 'go';
const flag = (name) => args.includes(`--${name}`);
const opt = (name, dflt = null) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : dflt; };
const say = (...a) => console.log(...a);
const design = loadDesign();
const PLAN_FILE = path.join(stageDir('main'), 'PLAN.json'), LOCK_FILE = path.join(stageDir('main'), 'LOCK.json');
const DEVIATIONS = path.join(STUDY, 'DEVIATIONS.md'), RUNNING = path.join(STUDY, 'RUNNING.pid');
const realLedger = () => createLedger({ file: path.join(STUDY, 'spend.json'), capUsd: design.budgetUsd });

async function ask(question) {
  if (flag('yes')) { say(`${question} yes (--yes)`); return true; }
  if (!process.stdin.isTTY) { say(`${question}\n  Not asked: this is not a terminal. Run it in a terminal, or add --yes.`); return false; }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise((r) => rl.question(`${question} (yes/no) `, r));
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

// ---- where things stand
const runsOf = (stage) => { const dir = stageDir(stage); return fs.existsSync(dir) ? fs.readdirSync(dir).filter((id) => fs.existsSync(path.join(dir, id, 'run-meta.json'))).sort().map((id) => ({ id, meta: readJson(path.join(dir, id, 'run-meta.json')), round: lastFullRound(path.join(dir, id)) })) : []; };
const finishedRuns = (stage) => runsOf(stage).filter((r) => r.meta.finished);
const mainPlan = () => readJson(PLAN_FILE);

// What a run of n rounds costs, from the pilot: the cost of a round grows steadily with the round number (every agent keeps
// its whole memory), so a straight line is fitted to cost-per-round and added up.
function costModel() {
  const pilot = loadStage('pilot').filter((r) => r.rounds.length >= 6);
  if (!pilot.length) return null;
  const byRound = new Map();
  for (const run of pilot) for (const row of panelRows(run)) byRound.set(`${run.meta.id}|${row.round}`, (byRound.get(`${run.meta.id}|${row.round}`) ?? 0) + row.costUsd);
  const pts = [...byRound.entries()].map(([k, usd]) => [Number(k.split('|')[1]), usd]);
  const n = pts.length, mx = pts.reduce((a, p) => a + p[0], 0) / n, my = pts.reduce((a, p) => a + p[1], 0) / n;
  const slope = Math.max(0, pts.reduce((a, p) => a + (p[0] - mx) * (p[1] - my), 0) / (pts.reduce((a, p) => a + (p[0] - mx) ** 2, 0) || 1));
  const first = Math.max(0, my - slope * mx);
  return { first, slope, rounds: Math.max(...pts.map((p) => p[0])), predict: (rounds) => first * rounds + slope * rounds * (rounds + 1) / 2 };
}
// The pre-set rule: the first (runs, rounds) pair, 16 runs before 8 and longer before shorter, that fits the budget.
function chooseMain(model, left) {
  const { runsLadder, roundsLadder, safety } = design.sampleRule;
  const tried = [];
  for (const runs of runsLadder) for (const rounds of roundsLadder) {
    const cost = runs * model.predict(rounds);
    tried.push({ runs, rounds, cost });
    if (cost * safety <= left) return { runs, rounds, predictedCostUsd: cost, withSafetyUsd: cost * safety, tried };
  }
  return { runs: 0, rounds: 0, tried };
}

// ---- checks before anything is started
async function check({ real, upstream = design.upstream, key = null }) {
  const lines = [], fail = [];
  const ok = (text) => lines.push(`  ok    ${text}`), bad = (text) => { lines.push(`  STOP  ${text}`); fail.push(text); }, note = (text) => lines.push(`  note  ${text}`);
  const major = Number(process.versions.node.split('.')[0]);
  major >= 22 ? ok(`Node ${process.versions.node}`) : bad(`Node ${process.versions.node} is too old; version 22 or later is needed`);
  try { const st = fs.statfsSync(STUDY); const gb = (st.bavail * st.bsize) / 1e9; gb >= design.limits.minFreeDiskGb ? ok(`${gb.toFixed(0)} GB of disk free`) : bad(`only ${gb.toFixed(1)} GB of disk free; a run needs room (at least ${design.limits.minFreeDiskGb} GB)`); } catch { note('could not read the free disk space'); }
  fs.existsSync(mapFile(design.map)) ? ok(`map "${design.map}"`) : bad(`the map "${design.map}" is not built: run  node study/tools/build-map.mjs`);
  if (!fs.existsSync(path.join(STUDY, 'cache', design.map))) note('the first start bakes the walking paths (about a minute)');
  const other = readJson(RUNNING);
  if (other && other.pid !== process.pid) { let alive = false; try { process.kill(other.pid, 0); alive = true; } catch { /* gone */ } if (alive) bad(`the study is already running (process ${other.pid}); use  node study/study.mjs status`); }
  await new Promise((resolve) => { const s = net.createServer(); s.once('error', () => { bad('port 5191 is in use: another world server is running; stop it first'); resolve(); }); s.listen(5191, '127.0.0.1', () => s.close(() => { ok('port 5191 is free'); resolve(); })); });
  if (fs.existsSync(PAUSE_FILE)) note('the pause switch is on; a run will wait until  node study/study.mjs resume');
  let credit = null;
  if (real) {
    // The key comes from OPENROUTER_API_KEY, or from the key file (a path relative to project/; secrets/ is git-ignored).
    const keyFile = path.resolve(PROJECT, opt('key-file', design.keyFile));
    if (!key && process.env.OPENROUTER_API_KEY) key = process.env.OPENROUTER_API_KEY.trim();
    if (!key) { try { key = readKey(keyFile); } catch { /* reported below */ } }
    if (!key) bad(`no key: set OPENROUTER_API_KEY, or put the key in ${path.relative(process.cwd(), keyFile)}`);
    else {
      ok('key file read (the key is never shown)');
      try {
        credit = await creditStatus({ upstream, key });
        ok(`${money(credit.usable)} can be spent with this key right now (limited by ${credit.boundBy}${credit.keyLimit !== null ? `; key limit ${money(credit.keyLimit)}${credit.keyReset ? ` per ${String(credit.keyReset).replace(/ly$/, '')}` : ''}, account credit ${money(credit.credit)}` : ''})`);
      } catch (e) { bad(`the model service could not be reached to check the key (${e.message})`); }
    }
    try {
      const models = await listModels({ upstream });
      const missing = design.models.filter((m) => !models.some((x) => x.id === m.id));
      missing.length ? bad(`the service does not list: ${missing.map((m) => m.id).join(', ')}`) : ok('all eight models are offered');
      // the price-twin rule is about the pinned host's own prices, so those are the ones compared
      const drift = [];
      for (const m of design.models) {
        const eps = await listEndpoints({ upstream, model: m.id }).catch(() => []);
        const ep = eps.find((e) => (e.tag ?? '').toLowerCase() === String(m.host).toLowerCase());
        if (!ep) { if (design.pinHost) drift.push(`${m.id}: no host "${m.host}" is offered (offered: ${eps.map((e) => e.tag).join(', ') || 'none'})`); continue; }
        const per = (v) => Math.round(Number(v) * 1e6 * 10000) / 10000;
        const now = [per(ep.pricing?.prompt), per(ep.pricing?.completion)];
        if (String(now) !== String(m.priceInOutPerM)) drift.push(`${m.id}: ${m.host} now charges $${now[0]} / $${now[1]} per million tokens, design.json says $${m.priceInOutPerM[0]} / $${m.priceInOutPerM[1]}`);
        const cacheNow = [per(ep.pricing?.input_cache_read), per(ep.pricing?.input_cache_write)];
        if (m.cacheReadWritePerM && ep.pricing?.input_cache_read !== undefined && String(cacheNow) !== String(m.cacheReadWritePerM)) drift.push(`${m.id}: cache prices are now $${cacheNow[0]} read / $${cacheNow[1]} write per million tokens, design.json says $${m.cacheReadWritePerM[0]} / $${m.cacheReadWritePerM[1]}`);
      }
      drift.length ? bad(`prices or hosts have changed, so the price-twin rule needs a look:\n          ${drift.join('\n          ')}`) : ok('every model is offered by its pinned host at the price in design.json (the pairs are still price twins)');
      const noRater = design.coding.raters.filter((r) => !models.some((x) => x.id === r));
      if (noRater.length) note(`rater models not offered right now: ${noRater.join(', ')} (only matters for scoring)`);
    } catch (e) { bad(`the model list could not be read (${e.message})`); }
  }
  return { ok: fail.length === 0, lines, key, credit };
}

// ---- the plan lock: what must not change once the main stage has begun
function lockState() {
  const lock = readJson(LOCK_FILE);
  if (!lock) return { locked: false, changed: [] };
  const now = fingerprint(design);
  return { locked: true, lock, changed: Object.keys(now).filter((k) => lock.fingerprint[k] !== now[k]) };
}
function logDeviation(reason, what) {
  const progress = runsOf('main').map((r) => `${r.id} at round ${r.round}${r.meta.finished ? ' (finished)' : ''}`).join(', ') || 'no main run yet';
  const head = fs.existsSync(DEVIATIONS) ? '' : '# Deviations from the locked plan\nEvery change after the main stage began, with its date, its reason and how far the runs were. Entries are only ever added.\n';
  fs.appendFileSync(DEVIATIONS, `${head}\n## ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC\n- **Why:** ${reason}\n- **What changed:** ${what}\n- **Runs at that moment:** ${progress}\n`);
}

// ---- tables, statistics, report
function refresh(stage, { unblind = false } = {}) {
  const runs = loadStage(stage);
  if (!runs.length) return null;
  const plan = stage === 'main' ? mainPlan() : { runs: design.stages[stage].runs, rounds: design.stages[stage].rounds };
  const complete = !!plan && runs.filter((r) => r.meta.finished).length >= plan.runs;
  const showOutcomes = stage !== 'main' || complete || unblind;
  const result = analyze(runs, { design, stage, showOutcomes, coded: showOutcomes ? loadCoded(stage) : null, planned: plan });
  const summary = writeResults(stage, result);
  fs.writeFileSync(path.join(resultsDir(stage), 'report.html'), renderReport(summary));
  return summary;
}

// ---- playing a stage
// upstream: where the gate sends calls (the real service, or the stand-in). outageFile: (dry runs) while this file exists
// the stand-in is "down"; used to test the outage path.
async function playStage(stage, { runs, rounds, upstream, key, ledger, real, standInDir = null }) {
  fs.mkdirSync(stageDir(stage), { recursive: true });
  writeJson(RUNNING, { pid: process.pid, stage, startedAt: new Date().toISOString() });
  const gateLog = path.join(stageDir(stage), 'gate.log');
  const gate = createGate({ upstream, rpm: design.limits.callsPerMinute, ledger, timeoutMs: design.limits.thinkTimeoutSeconds * 1000 - 20000, log: (m) => fs.appendFileSync(gateLog, `${new Date().toISOString()} ${m}\n`) });
  const host = await gate.listen(real ? 5290 : 0);
  let stopped = false;
  const onSignal = () => { stopped = true; };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  // Credit is checked every two minutes (a free call). Before it runs too low for a round, the run is paused between
  // rounds, so no call ever fails for lack of money; when credit is back the run carries on by itself.
  let pausedForCredit = false;
  const watch = real ? setInterval(async () => {
    try {
      const c = await creditStatus({ upstream, key });
      const reserve = Math.max(3, 4 * (ledger.state().calls ? ledger.spent() / Math.max(1, ledger.state().calls) * design.agentNames.length * 3 : 1));
      if (c.usable < reserve && !fs.existsSync(PAUSE_FILE)) { fs.writeFileSync(PAUSE_FILE, `credit ${new Date().toISOString()}\n`); pausedForCredit = true; say(`\n  Paused: only ${money(c.usable)} can still be spent with this key (limited by ${c.boundBy}). Add credit or raise the key's limit; the run carries on by itself when it sees the money.`); }
      else if (pausedForCredit && c.usable >= reserve * 2) { fs.rmSync(PAUSE_FILE, { force: true }); pausedForCredit = false; say(`  Credit is back (${money(c.usable)}): carrying on.`); }
    } catch { /* the service could not be reached: the run itself will notice and hold */ }
  }, 120000) : null;
  watch?.unref();

  let outcome = 'done';
  try {
    for (let index = 0; index < runs && !stopped; index++) {
      const id = runId(index);
      if (readJson(path.join(runDir(stage, id), 'run-meta.json'))?.finished) continue;
      for (let tries = 0; !stopped; tries++) {
        const from = lastFullRound(runDir(stage, id)) + 1;
        say(`${id}: ${from > 1 ? `carrying on at round ${from}` : 'starting'} (${rounds} rounds)`);
        let lastSaid = 0;
        const r = await playRun({
          design, stage, index, rounds, host, key, say,
          retry: real ? null : { firstWaitSeconds: 1, longestWaitSeconds: 2 },
          onRound: (round, total) => { if (round === total || Date.now() - lastSaid > 60000) { lastSaid = Date.now(); say(`  ${id}: round ${round} of ${total} played${real ? `, ${money(ledger.spent())} spent in all` : ''}`); } },
        });
        if (r.finished) { say(`${id}: every round is played.`); refresh(stage); break; }
        if (stopped || /stopped by hand/.test(r.reason)) { stopped = true; outcome = `${id} was stopped by hand after round ${r.round}; it carries on from there next time`; break; }
        if (!r.halted) { outcome = `${id} ended early (${r.reason}); see ${path.join(runDir(stage, id), 'server.log')}`; stopped = true; break; }
        // The run halted itself: trouble on the way to the models. Nothing of the round was played.
        say(`${id}: ${r.reason}`);
        if (/credit|auth|bad_request/.test(r.reason)) {
          outcome = /credit/.test(r.reason) ? `no credit: add credit at the model service (or raise the key's limit), then start again; ${id} carries on at round ${r.round + 1}` : `the model service refused the calls (${r.reason}); nothing was lost, ${id} carries on at round ${r.round + 1} once that is fixed`;
          stopped = true;
          break;
        }
        // An outage: wait until the service can be reached again (a free check), then carry on.
        const until = Date.now() + design.limits.outageWaitHours * 3600_000;
        say(`  Waiting for the model service to come back (up to ${design.limits.outageWaitHours} hours), then ${id} carries on at round ${r.round + 1}.`);
        let back = false;
        while (!stopped && Date.now() < until) {
          await sleep(real ? 60000 : 1000);
          if (standInDir) { if (!fs.existsSync(path.join(standInDir, 'OUTAGE'))) { back = true; break; } continue; }
          try { await creditStatus({ upstream, key }); back = true; break; } catch { /* still down */ }
        }
        if (!back) { outcome = stopped ? `${id} was stopped while waiting` : `the model service stayed unreachable for ${design.limits.outageWaitHours} hours; start again when it is back`; stopped = true; break; }
        say('  It is back.');
      }
    }
  } finally {
    clearInterval(watch);
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    if (pausedForCredit) fs.rmSync(PAUSE_FILE, { force: true });
    fs.appendFileSync(gateLog, `${new Date().toISOString()} totals ${JSON.stringify(gate.stats)}\n`);
    await gate.close();
    fs.rmSync(RUNNING, { force: true });
  }
  return { outcome, complete: finishedRuns(stage).length >= runs };
}

function keepAwake() {
  if (process.platform !== 'darwin') return;
  try { spawn('caffeinate', ['-dims', '-w', String(process.pid)], { stdio: 'ignore', detached: true }).unref(); } catch { /* the Mac may sleep; the run would hold and carry on */ }
}
const reportLine = (stage) => `Report: ${path.join(resultsDir(stage), 'report.html')}`;

// ---- commands
async function dry() {
  if (flag('fresh')) for (const d of [stageDir('dry'), resultsDir('dry')]) fs.rmSync(d, { recursive: true, force: true });
  const standInDir = stageDir('dry');
  fs.mkdirSync(standInDir, { recursive: true });
  const standIn = createStandIn({ models: design.models, faultDir: standInDir, delayMs: 60 });
  const upstream = await standIn.listen(0);
  say('Dry run: the whole study against a stand-in model server. No real call is made and nothing is spent.');
  const c = await check({ real: false });
  say(c.lines.join('\n'));
  if (!c.ok) { await standIn.close(); process.exit(2); }
  const { runs, rounds } = design.stages.dry;
  const ledger = createLedger({ file: path.join(stageDir('dry'), 'spend.json'), capUsd: 1000 });
  const r = await playStage('dry', { runs: Number(opt('runs', runs)), rounds: Number(opt('rounds', rounds)), upstream, key: 'stand-in', ledger, real: false, standInDir });
  await standIn.close();
  const summary = refresh('dry');
  if (summary) say(`\n${renderText(summary)}\n${reportLine('dry')}`);
  say(r.complete ? '\nDry run passed: runs, checkpoints, tables, statistics and report all worked.' : `\nDry run did not finish: ${r.outcome}`);
  process.exit(r.complete ? 0 : 1);
}

async function go() {
  say(`${design.study}: checking everything first (nothing is spent by these checks).`);
  const c = await check({ real: true });
  say(c.lines.join('\n'));
  if (!c.ok) { say('\nNot started. Fix the lines marked STOP and run this again.'); process.exit(2); }
  const ledger = realLedger();
  const ctx = { upstream: design.upstream, key: c.key, ledger, real: true };
  keepAwake();

  // 1. pilot
  const pilot = design.stages.pilot;
  if (finishedRuns('pilot').length < pilot.runs) {
    say(`\nNext: the pilot. ${pilot.runs} run of ${pilot.rounds} rounds with real calls. It measures what a round costs, how fast each model answers and whether prompt caching works. Its outcomes decide nothing.`);
    say(`  Likely cost: about $2 to $5 (from run 1's token counts; the pilot itself measures the real figure). Spent so far: ${money(ledger.spent())} of ${money(design.budgetUsd)}.`);
    if (!(await ask('Play the pilot now?'))) { say('Not started.'); return; }
    const r = await playStage('pilot', { runs: pilot.runs, rounds: pilot.rounds, ...ctx });
    const summary = refresh('pilot');
    if (summary) say(`\n${renderText(summary)}\n${reportLine('pilot')}`);
    if (!r.complete) { say(`\nStopped: ${r.outcome}.`); return; }
    if (summary?.health.warnings.length) { say('\nThe pilot raised the warnings above. Look at them (and the report) before the main stage; run this again when ready.'); return; }
  }

  // 2. the main stage's size, from the pilot's cost and the budget alone
  let plan = mainPlan();
  if (!plan) {
    const model = costModel();
    if (!model) { say('The pilot is too short to measure cost from. Play it again with more rounds.'); return; }
    const left = design.budgetUsd - ledger.spent();
    const choice = chooseMain(model, left);
    say(`\nCost measured in the pilot: a round costs ${money(model.first)} at the start and ${money(model.slope)} more each round.`);
    for (const t of choice.tried) say(`  ${t.runs} runs of ${t.rounds} rounds: about ${money(t.cost)}${t.cost * design.sampleRule.safety <= left ? '' : '  (does not fit)'}`);
    if (!choice.runs) { say(`\nNone of the planned sizes fits in the ${money(left)} left of the ${money(design.budgetUsd)} budget (with the ${design.sampleRule.safety}x safety margin). Raise "budgetUsd" in study/design.json, then run this again.`); return; }
    plan = { runs: choice.runs, rounds: choice.rounds, predictedCostUsd: choice.predictedCostUsd, chosenAt: new Date().toISOString(), rule: design.sampleRule, costModel: { first: model.first, slope: model.slope, pilotRounds: model.rounds } };
    say(`\nThe rule picks: ${plan.runs} runs of ${plan.rounds} rounds, about ${money(plan.predictedCostUsd)}.${c.credit ? ` ${money(c.credit.usable)} can be spent with the key right now.` : ''}`);
    if (c.credit && c.credit.usable < plan.predictedCostUsd) say('  That is less than the whole stage needs. It can still start: the run pauses by itself before money runs out and carries on when more is added.');
    if (!(await ask('Lock this plan and start the main stage?'))) { say('Not started. Nothing is locked.'); return; }
    fs.mkdirSync(stageDir('main'), { recursive: true });
    writeJson(PLAN_FILE, plan);
    writeJson(LOCK_FILE, { lockedAt: new Date().toISOString(), fingerprint: fingerprint(design), protocol: fs.existsSync(path.join(STUDY, 'PROTOCOL.md')) ? sha(path.join(STUDY, 'PROTOCOL.md')) : null });
    say('Locked: the settings, the map, the world text and the mission may not change from here on (study/runs/main/LOCK.json).');
  }
  const ls = lockState();
  if (ls.changed.length) { say(`\nChanged since the plan was locked: ${ls.changed.join(', ')}. Put it back, or record the change and its reason:\n  node study/study.mjs deviate "why it changed"`); process.exit(2); }

  // 3. the main runs
  if (finishedRuns('main').length < plan.runs) {
    const doneBefore = finishedRuns('main').length;
    if (doneBefore || runsOf('main').length) { if (!(await ask(`\nCarry on with the main stage (${doneBefore} of ${plan.runs} runs finished, ${money(ledger.spent())} spent so far)?`))) { say('Not started.'); return; } }
    const r = await playStage('main', { runs: plan.runs, rounds: plan.rounds, ...ctx });
    const summary = refresh('main');
    if (summary) say(`\n${renderText(summary)}\n${reportLine('main')}`);
    if (!r.complete) { say(`\nStopped: ${r.outcome}.`); return; }
  }
  const summary = refresh('main');
  say(`\nThe main stage is complete. ${renderText(summary)}\n${reportLine('main')}`);
  if (!loadCoded('main')) say('\nLast step, when you want it: blind scoring of what was said and thought (a few dollars):\n  node study/study.mjs score');
}

function status() {
  const ledger = realLedger();
  say(`${design.study}: ${money(ledger.spent())} spent of ${money(design.budgetUsd)}.${fs.existsSync(PAUSE_FILE) ? ' The pause switch is ON.' : ''}`);
  const running = readJson(RUNNING);
  if (running) { let alive = false; try { process.kill(running.pid, 0); alive = true; } catch { /* gone */ } say(alive ? `Running now: the ${running.stage} stage (process ${running.pid}).` : 'Not running (the last start did not close cleanly; that is harmless).'); } else say('Not running.');
  for (const stage of ['pilot', 'main']) {
    const runs = runsOf(stage), plan = stage === 'main' ? mainPlan() : design.stages.pilot;
    if (!runs.length) { say(`${stage}: not started${plan?.runs ? ` (${plan.runs} run${plan.runs > 1 ? 's' : ''} of ${plan.rounds} rounds planned)` : ''}.`); continue; }
    say(`${stage}: ${runs.filter((r) => r.meta.finished).length} of ${plan?.runs ?? '?'} runs finished.`);
    for (const r of runs) say(`  ${r.id}: round ${r.round} of ${r.meta.plannedRounds}${r.meta.finished ? ', finished' : ''}, ${money(ledger.runCost(r.id))}, ${r.meta.launches?.length ?? 0} start${(r.meta.launches?.length ?? 0) === 1 ? '' : 's'}${r.meta.launches?.length && !r.meta.finished ? ` (last stop: ${r.meta.launches.at(-1).reason})` : ''}`);
  }
  const ls = lockState();
  say(ls.locked ? `Plan locked ${ls.lock.lockedAt.slice(0, 10)}${ls.changed.length ? `; CHANGED since: ${ls.changed.join(', ')}` : '; nothing has changed since'}.` : 'Plan not locked yet (it locks when the main stage starts).');
}

async function main() {
  if (cmd === 'go') return go();
  if (cmd === 'dry') return dry();
  if (cmd === 'check') { const c = await check({ real: !flag('offline') }); say(c.lines.join('\n')); say(c.ok ? '\nAll checks pass.' : '\nFix the lines marked STOP.'); process.exit(c.ok ? 0 : 2); }
  if (cmd === 'status') return status();
  if (cmd === 'pause') { fs.writeFileSync(PAUSE_FILE, `${new Date().toISOString()}\n`); return say('Pause asked for: the run holds after the round it is playing. Nothing is spent while it waits.'); }
  if (cmd === 'resume') { fs.rmSync(PAUSE_FILE, { force: true }); return say('Carrying on.'); }
  if (cmd === 'report') {
    const stages = opt('stage') ? [opt('stage')] : ['dry', 'pilot', 'main'];
    if (flag('unblind')) { if (!(await ask('Show the main stage\'s outcomes before its last run is played? This is written into DEVIATIONS.md.'))) return; logDeviation('the owner asked to see outcomes before the main stage was complete', 'outcomes of the main stage were shown early (report --unblind); runs played after this were played with outcomes known'); }
    for (const stage of stages) { const s = refresh(stage, { unblind: flag('unblind') }); if (s) say(`${renderText(s)}\n${reportLine(stage)}\n`); }
    return;
  }
  if (cmd === 'deviate') {
    const reason = args[1] && !args[1].startsWith('--') ? args[1] : null;
    if (!reason) { say('Give the reason in quotes:  node study/study.mjs deviate "why it changed"'); process.exit(2); }
    const ls = lockState();
    if (!ls.locked) return say('The plan is not locked yet, so there is nothing to deviate from. Changes before the lock need no record.');
    logDeviation(reason, ls.changed.length ? `${ls.changed.join(', ')} (the lock now holds the new version)` : 'nothing in the locked files; recorded as a note');
    writeJson(LOCK_FILE, { ...ls.lock, fingerprint: fingerprint(design), relockedAt: new Date().toISOString() });
    return say(`Recorded in ${DEVIATIONS}. The study carries on under the changed plan.`);
  }
  if (cmd === 'score') { const { score } = await import('./lib/judge.js'); return score({ design, stage: opt('stage', 'main'), ask, say, check, refresh, flag, opt }); }
  say('Commands: (none) | dry | check | status | pause | resume | report | score | deviate "why"');
  process.exit(2);
}
main().catch((e) => { console.error(`\nStopped by an error: ${e.message}`); fs.rmSync(RUNNING, { force: true }); process.exit(1); });
