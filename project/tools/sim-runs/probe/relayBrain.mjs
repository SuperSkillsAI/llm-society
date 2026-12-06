// Relay brain: lets an outside player (a Claude subagent) be one person's mind. Each decision for
// RELAY_AGENT is written to RELAY_DIR/turn-N.prompt.md exactly as the model would receive it
// (system + user messages), and the reply is read from RELAY_DIR/turn-N.reply.json.
// Everyone else just waits. Used with tools/live-test.mjs --brain. See tools/probe/relay.mjs.
import fs from 'node:fs';
import path from 'node:path';

const DIR = process.env.RELAY_DIR;
const WHO = process.env.RELAY_AGENT || 'Apollo';
const MAX_TURNS = Number(process.env.RELAY_MAX_TURNS || 40);
const REPLY_WAIT_MS = Number(process.env.RELAY_REPLY_WAIT_MS || 240000);
const STOP = process.env.PROBE_STOP;
const WAIT = JSON.stringify({ reason: 'waiting', action: { name: 'wait', args: { seconds: 30 } }, say: null });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let turn = 0;
fs.mkdirSync(DIR, { recursive: true });

const reply = (content) => ({ content, reasoning: null, latencyMs: 1, usage: null, costUsd: 0 });

export function createClient() {
  return {
    model: 'relay', provider: 'relay',
    async complete(messages) {
      const system = String(messages.find((m) => m.role === 'system')?.content ?? '');
      const name = (/^You are (\w+)\./.exec(system) || [])[1] || '';
      if (name !== WHO) return reply(WAIT);
      turn += 1;
      const t0 = Date.now();
      const text = messages.map((m) => `===== ${m.role.toUpperCase()} =====\n${m.content}`).join('\n\n');
      fs.writeFileSync(path.join(DIR, `turn-${turn}.prompt.md`), text);
      const replyFile = path.join(DIR, `turn-${turn}.reply.json`);
      while (!fs.existsSync(replyFile) && Date.now() - t0 < REPLY_WAIT_MS) await sleep(500);
      if (turn >= MAX_TURNS && STOP) fs.writeFileSync(STOP, 'done');
      if (!fs.existsSync(replyFile)) { fs.writeFileSync(path.join(DIR, `turn-${turn}.timeout`), ''); return reply(WAIT); }
      return { ...reply(fs.readFileSync(replyFile, 'utf8')), latencyMs: Date.now() - t0 };
    },
  };
}
