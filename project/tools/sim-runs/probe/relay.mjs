// The outside player's side of the relay brain.
//   node tools/probe/relay.mjs next   -> waits (up to 4 min) for the next turn and prints its prompt and reply-file path
// Prints "NO MORE TURNS" when nothing new arrives (the world has stopped).
import fs from 'node:fs';
import path from 'node:path';
const DIR = process.env.RELAY_DIR || path.resolve('test-runs/live-test/relay');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const turns = () => fs.existsSync(DIR) ? fs.readdirSync(DIR).filter((f) => /^turn-\d+\.prompt\.md$/.test(f)).map((f) => Number(f.match(/\d+/)[0])) : [];
const unanswered = () => turns().filter((n) => !fs.existsSync(path.join(DIR, `turn-${n}.reply.json`)) && !fs.existsSync(path.join(DIR, `turn-${n}.timeout`)));
const t0 = Date.now();
while (Date.now() - t0 < 240000) {
  const open = unanswered().sort((a, b) => a - b);
  if (open.length) {
    const n = open[open.length - 1];
    console.log(fs.readFileSync(path.join(DIR, `turn-${n}.prompt.md`), 'utf8'));
    console.log(`\n===== WRITE YOUR REPLY (JSON only) TO: ${path.join(DIR, `turn-${n}.reply.json`)} =====`);
    process.exit(0);
  }
  if (fs.existsSync(path.join(DIR, '..', 'probe.done'))) break;
  await sleep(500);
}
console.log('NO MORE TURNS');
