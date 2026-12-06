// renameWithRetry: retries the Windows "file is busy" errors, gives up on anything else at once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renameWithRetry } from '../server/fsRetry.js';

const failing = (codes) => {
  let calls = 0;
  const fn = async () => { const code = codes[calls++]; if (code) { const e = new Error(code); e.code = code; throw e; } };
  fn.calls = () => calls;
  return fn;
};

test('a rename that is busy twice (EPERM, EBUSY) then succeeds is retried until it works', async () => {
  const rename = failing(['EPERM', 'EBUSY']);
  await renameWithRetry('a', 'b', { rename, firstDelayMs: 1 });
  assert.equal(rename.calls(), 3);
});

test('other errors are thrown at once, and a rename that stays busy gives up after the set number of tries', async () => {
  const missing = failing(['ENOENT']);
  await assert.rejects(renameWithRetry('a', 'b', { rename: missing, firstDelayMs: 1 }), /ENOENT/);
  assert.equal(missing.calls(), 1);
  const stuck = failing(Array(10).fill('EACCES'));
  await assert.rejects(renameWithRetry('a', 'b', { rename: stuck, firstDelayMs: 1, tries: 4 }), /EACCES/);
  assert.equal(stuck.calls(), 4);
});
