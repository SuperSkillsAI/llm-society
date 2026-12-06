// The study's settings, paths and small tools shared by every part: reading design.json, the lineup (which model plays
// which agent in which run), the key file, and reading and writing files safely. Pure where it can be, so it can be tested.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

export const STUDY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');   // project/study
export const PROJECT = path.resolve(STUDY, '..');                                         // project
export const STAGES = ['dry', 'pilot', 'main'];   // 'local' (tools/simulate.mjs) is a stage of its own, never analysed with these

export const stageDir = (stage) => path.join(STUDY, 'runs', stage);
export const runDir = (stage, id) => path.join(STUDY, 'runs', stage, id);
export const resultsDir = (stage) => path.join(STUDY, 'results', stage);
export const mapFile = (name) => path.join(STUDY, 'maps', `${name}.json`);

// ---- files
export const readJson = (file, dflt = null) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return dflt; } };
export function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  fs.renameSync(tmp, file);
}
// Reads a .jsonl file, or its gzipped copy (file + '.gz') when only that exists (run 1's packed logs are gzipped).
export const jsonLines = (file) => {
  const gz = `${file}.gz`;
  if (!fs.existsSync(file) && !fs.existsSync(gz)) return [];
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : zlib.gunzipSync(fs.readFileSync(gz)).toString('utf8');
  return text.split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
};
export const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const cell = (v) => (v === null || v === undefined || (typeof v === 'number' && !Number.isFinite(v)) ? '' : typeof v === 'number' ? String(Math.round(v * 1e6) / 1e6) : /[",\n\r]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
// rows: objects. cols: the columns in order (default: the keys of the first row).
export function toCsv(rows, cols = rows.length ? Object.keys(rows[0]) : []) {
  return [cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\n') + '\n';
}
export function writeCsv(file, rows, cols) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, toCsv(rows, cols));
}

// ---- settings
export function loadDesign(file = path.join(STUDY, 'design.json')) {
  const d = JSON.parse(fs.readFileSync(file, 'utf8'));
  const problems = checkDesign(d);
  if (problems.length) throw new Error(`design.json: ${problems.join('; ')}`);
  return d;
}
// Everything that must hold for the study's own logic to make sense. Returns a list of problems in plain words.
export function checkDesign(d) {
  const bad = [];
  const models = Array.isArray(d.models) ? d.models : [];
  if (models.length !== (d.agentNames?.length ?? 0)) bad.push('there must be one model for each agent name');
  if (new Set(models.map((m) => m.id)).size !== models.length) bad.push('a model is listed twice');
  if (new Set(d.agentNames ?? []).size !== (d.agentNames?.length ?? 0)) bad.push('an agent name is listed twice');
  const vendors = [...new Set(models.map((m) => m.vendor))];
  if (vendors.length !== 2) bad.push('the models must come from exactly two companies');
  // price twins: every tier holds one model of each company, at the same price
  for (const tier of [...new Set(models.map((m) => m.tier))]) {
    const pair = models.filter((m) => m.tier === tier);
    if (pair.length !== 2 || pair[0].vendor === pair[1].vendor) { bad.push(`tier ${tier} must hold exactly one model of each company`); continue; }
    if (String(pair[0].priceInOutPerM) !== String(pair[1].priceInOutPerM)) bad.push(`tier ${tier}: the two models are not priced alike (${pair[0].priceInOutPerM} and ${pair[1].priceInOutPerM})`);
  }
  for (const s of STAGES) if (!d.stages?.[s]) bad.push(`stages.${s} is missing`);
  if (!(d.budgetUsd > 0)) bad.push('budgetUsd must be a positive number');
  if (!Array.isArray(d.sampleRule?.runsLadder) || !Array.isArray(d.sampleRule?.roundsLadder)) bad.push('sampleRule needs runsLadder and roundsLadder');
  const raters = d.coding?.raters ?? [];
  const arenaVendors = new Set(vendors);
  for (const r of raters) if (arenaVendors.has(String(r).split('/')[0])) bad.push(`rater ${r} is from a company in the arena; a rater must not be`);
  if (raters.length && raters.length % 2 === 0) bad.push('use an odd number of raters, so a majority always exists');
  return bad;
}

// What must not change once the main stage has begun: the settings, the map, the world text, the mission.
export function fingerprint(design) {
  return {
    design: sha(path.join(STUDY, 'design.json')),
    map: sha(mapFile(design.map)),
    context: sha(path.join(PROJECT, 'world', 'context.md')),
    mission: sha(path.join(PROJECT, 'world', 'missions', 'goal.md')),
  };
}
// One hash over every source file a run executes (the world server, the brain core, the study's own code), so a run
// records exactly which code played it. The project has no version history of its own.
export function codeHash() {
  const roots = [path.join(PROJECT, 'server'), path.join(PROJECT, 'shared'), path.join(PROJECT, '..', 'core'), path.join(STUDY, 'lib'), path.join(STUDY, 'study.mjs')];
  const files = [];
  const walk = (p) => {
    let st;
    try { st = fs.statSync(p); } catch { return; }
    if (st.isDirectory()) { if (path.basename(p) === 'node_modules' || path.basename(p) === 'test') return; for (const f of fs.readdirSync(p).sort()) walk(path.join(p, f)); } else if (/\.(js|mjs|json)$/.test(p)) files.push(p);
  };
  for (const r of roots) walk(r);
  const h = crypto.createHash('sha256');
  for (const f of files) { h.update(path.relative(PROJECT, f)); h.update(fs.readFileSync(f)); }
  return { hash: h.digest('hex'), files: files.length };
}

// ---- chance, with a seed
export function seededRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export const shuffled = (list, rand) => { const a = [...list]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

// Which model plays which agent slot in run number runIndex (from 0). A cyclic Latin square: in every block of as many runs
// as there are models, each model sits in each slot exactly once; the order is reshuffled for each block. This keeps a name
// ("Zeus") or a place in the starting line from deciding a result. Returns the models in slot order.
export function assignLineup({ models, seed, runIndex }) {
  const n = models.length, block = Math.floor(runIndex / n), shift = runIndex % n;
  const base = shuffled(models, seededRandom(seed * 1009 + block));
  return base.map((_, slot) => base[(slot + shift) % n]);
}

export const runId = (index) => `run-${String(index + 1).padStart(2, '0')}`;

// ---- the key. Read from a file that may also hold a label line; never printed, logged or copied.
export function readKey(file) {
  const text = fs.readFileSync(file, 'utf8');
  const m = text.match(/sk-or-v1-[A-Za-z0-9]{20,}/);
  if (m) return m[0];
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.length === 1 ? lines[0] : lines.find((l) => !/\s/.test(l) && l.length > 20) ?? '';
}

export const money = (v) => (Number.isFinite(v) ? `$${v.toFixed(2)}` : '$?');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
