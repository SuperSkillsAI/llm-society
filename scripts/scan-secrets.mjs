#!/usr/bin/env node
// Looks for API keys and other secrets in every file the repo would publish (gzipped logs unpacked) and in every
// version of every file in the whole git history. Exits 1 if it finds one.
// Matches are reported by file and kind only; the secret itself is never printed.
//
//   node scripts/scan-secrets.mjs
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PATTERNS = [
  ['OpenRouter key', /sk-or-v1-[A-Za-z0-9]{40,}/g],
  ['Anthropic key', /sk-ant-[A-Za-z0-9_-]{30,}/g],
  ['OpenAI key', /sk-(proj-)?[A-Za-z0-9_-]{40,}/g],
  ['NVIDIA key', /nvapi-[A-Za-z0-9_-]{30,}/g],
  ['Google key', /AIza[0-9A-Za-z_-]{35}/g],
  ['GitHub token', /gh[pousr]_[A-Za-z0-9]{36,}/g],
  ['Hugging Face token', /hf_[A-Za-z0-9]{30,}/g],
  ['Slack token', /xox[baprs]-[A-Za-z0-9-]{20,}/g],
  ['AWS key id', /AKIA[0-9A-Z]{16}/g],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/g],
  ['bearer token', /Bearer\s+[A-Za-z0-9._-]{30,}/g],
  ['JSON web token', /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g],
];
// Obviously fake values used by the tests, allowed by exact value.
const ALLOWED = new Set(['sk-or-v1-0123456789abcdef0123456789abcdef', 'sk-or-v1-abcdefghijklmnopqrstuvwxyz0123456789', 'Bearer not-the-token-at-all-000000000']);

const findings = [];
function scan(label, text) {
  for (const [kind, re] of PATTERNS) for (const m of text.matchAll(re)) if (!ALLOWED.has(m[0])) findings.push(`${label}: ${kind}`);
}

// 1. The working tree: in a git repo, every file git would publish (tracked, or new and not ignored); otherwise every
// file. Ignored files (node_modules, run outputs, .env files, deploy tokens) never leave this machine through git.
let files = 0;
const isRepo = fs.existsSync(path.join(REPO, '.git'));
const list = isRepo
  ? execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: REPO, encoding: 'utf8', maxBuffer: 1 << 28 }).split('\0').filter(Boolean).map((f) => path.join(REPO, f))
  : (function walk(dir) { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => !['node_modules', '.git'].includes(e.name)).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)])); })(REPO);
for (const p of list) {
  if (!fs.existsSync(p) || !fs.statSync(p).isFile()) continue;
  let buf = fs.readFileSync(p);
  if (p.endsWith('.gz')) { try { buf = zlib.gunzipSync(buf); } catch { /* not gzip after all */ } }
  files++;
  scan(path.relative(REPO, p), buf.toString('latin1'));
}

// 2. The whole git history: every blob ever committed.
let blobs = 0;
if (fs.existsSync(path.join(REPO, '.git'))) {
  const list = execFileSync('git', ['rev-list', '--all', '--objects'], { cwd: REPO, encoding: 'utf8', maxBuffer: 1 << 30 }).trim().split('\n').filter(Boolean);
  for (const line of list) {
    const [sha, ...rest] = line.split(' ');
    if (execFileSync('git', ['cat-file', '-t', sha], { cwd: REPO, encoding: 'utf8' }).trim() !== 'blob') continue;
    let buf = execFileSync('git', ['cat-file', 'blob', sha], { cwd: REPO, maxBuffer: 1 << 30 });
    if (rest.join(' ').endsWith('.gz')) { try { buf = zlib.gunzipSync(buf); } catch { /* keep as is */ } }
    blobs++;
    scan(`history ${sha.slice(0, 10)} ${rest.join(' ')}`, buf.toString('latin1'));
  }
}

const unique = [...new Set(findings)];
console.log(`secrets scan: ${files} files in the working tree, ${blobs} blobs in the git history`);
if (unique.length) { console.error(unique.map((f) => `  FOUND ${f}`).join('\n')); process.exit(1); }
console.log('secrets scan: clean (no key, token or private key found)');
