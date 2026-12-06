// Every transcript kind the server writes must be on the transcript's allowlist, or the write is dropped
// ("unknown transcript kind") and the entry is lost from the record.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { KINDS } from '../server/transcript/db.js';
import { KINDS as VIEW_KINDS } from '../src/transcript/model.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function files(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? files(path.join(dir, d.name)) : d.name.endsWith('.js') ? [path.join(dir, d.name)] : []));
}

test('every kind the server writes is allowed by the transcript store, and the page knows them all', () => {
  const written = new Set();
  for (const f of files(path.join(ROOT, 'server'))) {
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(/writeTranscript\(\{\s*kind:\s*'([a-z_]+)'/g)) written.add(m[1]);
    for (const m of src.matchAll(/\bnote\('([a-z_]+)'/g)) written.add(m[1]);
    const kindFor = src.match(/function kindFor\([^)]*\) \{([\s\S]*?)\n\}/);
    if (kindFor) for (const m of kindFor[1].matchAll(/return '([a-z_]+)';/g)) written.add(m[1]);
  }
  assert.ok(written.size >= 15, `found ${written.size} kinds`);
  for (const k of written) assert.ok(KINDS.includes(k), `server writes "${k}" but the transcript does not allow it`);
  assert.deepEqual([...KINDS].sort(), [...VIEW_KINDS].sort(), 'the transcript page lists the same kinds as the store');
});
