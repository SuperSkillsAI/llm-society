#!/usr/bin/env node
// Copies numbers from metrics.json into the docs, so no number in them is typed by hand.
//
// In a doc, a number is written as a marker around its text:   <!--n:run1.decisions.actedOn:int-->1,945<!--/n-->
// The part after "n:" is a path into metrics.json and a format. This script rewrites the text between the markers.
// GitHub hides the markers, so readers only see the number.
//
//   node tools/numbers.mjs            rewrite README.md, WRITEUP.md, APPLICATION_SNIPPETS.md, VIDEO_SCRIPT.md, demo text
//   node tools/numbers.mjs --check    change nothing; fail if any number differs from metrics.json or a path is missing,
//                                     and list digits in the prose that are not inside a marker (to review by eye)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DOCS = ['README.md', 'WRITEUP.md', 'APPLICATION_SNIPPETS.md', 'VIDEO_SCRIPT.md', 'demo/index.html'];
const check = process.argv.includes('--check');
const metrics = JSON.parse(fs.readFileSync(path.join(REPO, 'metrics.json'), 'utf8'));

const get = (p) => p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), metrics);
const grouped = (v, d = 0) => v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const modelName = (id) => {
  const bare = String(id).split('/').pop();
  let m = /^claude-([a-z]+)-([\d.]+)$/.exec(bare);
  if (m) return `Claude ${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}`;
  m = /^gpt-([\d.]+)-([a-z]+)$/.exec(bare);
  if (m) return `GPT-${m[1]} ${m[2][0].toUpperCase()}${m[2].slice(1)}`;
  return bare;
};
const FORMATS = {
  int: (v) => grouped(Math.round(v)),
  dec1: (v) => grouped(v, 1),
  usd: (v) => `$${grouped(v, 2)}`,
  usd0: (v) => `$${grouped(Math.round(v))}`,
  pct: (v) => `${Math.round(v * 100)}%`,
  pct1: (v) => `${grouped(v * 100, 1)}%`,
  x: (v) => `${grouped(v, 1)}×`,
  millions: (v) => `${grouped(v / 1e6, 1)} million`,
  model: (v) => modelName(v),
  text: (v) => String(v),
};
const MARK = /<!--n:([\w.-]+):(\w+)-->([\s\S]*?)<!--\/n-->/g;

let problems = 0, changed = 0;
for (const rel of DOCS) {
  const file = path.join(REPO, rel);
  if (!fs.existsSync(file)) continue;
  const before = fs.readFileSync(file, 'utf8');
  const after = before.replace(MARK, (all, p, fmt, text) => {
    const v = get(p);
    if (v === undefined || v === null) { console.error(`${rel}: ${p} is not in metrics.json`); problems++; return all; }
    if (!FORMATS[fmt]) { console.error(`${rel}: unknown format "${fmt}" for ${p}`); problems++; return all; }
    const want = FORMATS[fmt](v);
    if (want !== text) { if (check) { console.error(`${rel}: ${p} reads "${text}" but metrics.json gives "${want}"`); problems++; } else changed++; }
    return `<!--n:${p}:${fmt}-->${want}<!--/n-->`;
  });
  if (!check && after !== before) fs.writeFileSync(file, after);
  if (check) {
    // Digits left in the prose outside markers, code, links and dates: listed for a human to look at, not an error.
    const prose = after.replace(MARK, '').replace(/```[\s\S]*?```/g, '').replace(/`[^`]*`/g, '').replace(/\]\([^)]*\)/g, ']').replace(/<[^>]+>/g, '').replace(/\b20\d\d-\d\d-\d\d\b/g, '');
    prose.split('\n').forEach((line, i) => { if (/\d/.test(line) && !/^\s*\|?\s*-+/.test(line)) console.log(`  note ${rel}: unmarked digits: ${line.trim().slice(0, 140)}`); });
  }
}
if (check) {
  console.log(problems ? `numbers: ${problems} problem(s)` : 'numbers: every marked number matches metrics.json');
  process.exit(problems ? 1 : 0);
}
console.log(`numbers: ${changed} value(s) updated from metrics.json`);
