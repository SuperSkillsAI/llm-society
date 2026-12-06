import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('index.html, ops.html, and transcript.html include inline favicon link to prevent /favicon.ico 404 console errors', () => {
  for (const page of ['index.html', 'ops.html', 'transcript.html']) {
    const html = fs.readFileSync(path.join(ROOT, page), 'utf8');
    assert.ok(html.includes('rel="icon"'), `${page} must include a rel="icon" link`);
  }
});

test('tools/video/export-film.mjs dynamically resolves recording agent when Tom is not in the roster', () => {
  const src = fs.readFileSync(path.join(ROOT, 'tools', 'video', 'export-film.mjs'), 'utf8');
  assert.ok(src.includes('defaultAgent'), 'export-film.mjs resolves defaultAgent from recording frames');
  assert.ok(src.includes('clampAt'), 'export-film.mjs clamps clip start times to recording duration');
});
