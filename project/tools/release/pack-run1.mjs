#!/usr/bin/env node
// Packs run 1's logs (the one run played with real model calls, 2026-11-03 to 2026-11-11) into the repo, so every number
// in the docs can be checked against them. Large files are gzipped. Two kinds of text are scrubbed and nothing else is
// changed: absolute paths on the owner's machine, and the name of the owner's OpenRouter workspace (it appears in a
// credit error message). MANIFEST.json lists every file with its SHA-256, before and after packing, and every scrub.
//
// Usage: node tools/release/pack-run1.mjs <run-01-arena folder> [out folder, default study/data/run-01]
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const src = process.argv[2] && path.resolve(process.argv[2]);
const out = path.resolve(process.argv[3] || path.join(PROJECT, 'study', 'data', 'run-01'));
if (!src || !fs.existsSync(path.join(src, 'run-meta.json'))) { console.error('usage: pack-run1.mjs <run-01-arena folder> [out]'); process.exit(2); }

const SCRUBS = [
  { what: 'absolute path on the owner machine', re: /\/Users\/[^/\s"']+\/[^\s"']*?\/project\//g, to: '<project>/' },
  { what: 'absolute path on the owner machine', re: /\/Users\/[^/\s"']+\//g, to: '<home>/' },
  { what: 'OpenRouter workspace name', re: /openrouter\.ai\/workspaces\/[A-Za-z0-9_-]+/g, to: 'openrouter.ai/workspaces/<workspace>' },
];
const scrub = (text, counts) => SCRUBS.reduce((t, s) => t.replace(s.re, () => { counts[s.what] = (counts[s.what] ?? 0) + 1; return s.to; }), text);
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

const TEXT = [
  'run-meta.json', 'resume.json', 'map.json', 'map.closed-rounds-78-160.json', 'map.open-original-positions-rounds-161-219.json',
  'world/agents.json', 'world/context.md', 'world/missions/goal.md', 'structure-events.jsonl', 'server.log',
  'data/structures.json', 'data/positions.json', 'data/needs-state.json', 'data/wallsections.json',
];
const GZIP = ['decisions.jsonl', 'decisions.failures.jsonl', 'actions.jsonl'];

fs.rmSync(out, { recursive: true, force: true });
const manifest = { about: 'Run 1 of the model-arena study, as logged. Packed by tools/release/pack-run1.mjs.', packedAt: new Date().toISOString(), files: [], scrubs: {} };

for (const rel of [...TEXT, ...GZIP]) {
  const from = path.join(src, rel);
  if (!fs.existsSync(from)) continue;
  const raw = fs.readFileSync(from);
  const counts = {};
  const clean = Buffer.from(scrub(raw.toString('utf8'), counts));
  const gz = GZIP.includes(rel);
  const to = path.join(out, gz ? `${rel}.gz` : rel);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(to, gz ? zlib.gzipSync(clean, { level: 9 }) : clean);
  manifest.files.push({ file: path.relative(out, to), sourceSha256: sha(raw), contentSha256: sha(clean), gzipped: gz, scrubbed: counts });
  for (const [k, v] of Object.entries(counts)) manifest.scrubs[k] = (manifest.scrubs[k] ?? 0) + v;
}

// The transcript database: copied, scrubbed in place with SQL, compacted, gzipped.
{
  const from = path.join(src, 'transcript.sqlite');
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pack-run1-')), 'transcript.sqlite');
  const db0 = new DatabaseSync(from, { readOnly: true });
  db0.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
  db0.close();
  const db = new DatabaseSync(tmp);
  const counts = {};
  const cols = db.prepare("select name from pragma_table_info('entries')").all().map((r) => r.name).filter((c) => ['text', 'data'].includes(c));
  const rows = db.prepare(`select id, ${cols.join(', ')} from entries`).all();
  const upd = db.prepare(`update entries set ${cols.map((c) => `${c} = ?`).join(', ')} where id = ?`);
  db.exec('BEGIN');
  for (const r of rows) {
    const before = cols.map((c) => r[c]);
    const after = before.map((v) => (typeof v === 'string' ? scrub(v, counts) : v));
    if (after.some((v, i) => v !== before[i])) upd.run(...after, r.id);
  }
  db.exec('COMMIT');
  db.exec('VACUUM');
  db.close();
  const raw = fs.readFileSync(from), clean = fs.readFileSync(tmp);
  fs.writeFileSync(path.join(out, 'transcript.sqlite.gz'), zlib.gzipSync(clean, { level: 9 }));
  manifest.files.push({ file: 'transcript.sqlite.gz', sourceSha256: sha(raw), contentSha256: sha(clean), gzipped: true, scrubbed: counts });
  for (const [k, v] of Object.entries(counts)) manifest.scrubs[k] = (manifest.scrubs[k] ?? 0) + v;
  fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
}

// The replay (gzipped chunks of world snapshots; positions, needs and stashes only, no text): copied as it is.
{
  const dir = path.join(src, 'replay');
  if (fs.existsSync(dir)) {
    fs.mkdirSync(path.join(out, 'replay'), { recursive: true });
    for (const f of fs.readdirSync(dir).filter((f) => !f.startsWith('.'))) {
      const raw = fs.readFileSync(path.join(dir, f));
      fs.writeFileSync(path.join(out, 'replay', f), raw);
      manifest.files.push({ file: `replay/${f}`, sourceSha256: sha(raw), contentSha256: sha(raw), gzipped: f.endsWith('.gz'), scrubbed: {} });
    }
  }
}

manifest.files.sort((a, b) => a.file.localeCompare(b.file));
fs.writeFileSync(path.join(out, 'MANIFEST.json'), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`packed ${manifest.files.length} files into ${path.relative(process.cwd(), out) || out}; scrubs: ${JSON.stringify(manifest.scrubs)}`);
