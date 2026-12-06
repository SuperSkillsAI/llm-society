// One agent's running conversation with its own model: every earlier turn (what it noticed, what it
// answered), resent on every call so the model keeps the thread instead of starting fresh. Model APIs
// keep nothing between calls; this file is where the continuity lives.
//
// Stored per agent at <dir>/<agentId>.json, so it survives restarts. Only this agent's own turns are
// ever in it. When the turns grow past maxTokens, the oldest ones are folded into "lifeSoFar", a short
// first-person account the agent's own model writes, and dropped from the verbatim list.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { renameWithRetry } from '../fsRetry.js';

const SAFE_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
// Cheap token estimate, the same proxy the memory module uses.
export const estimateTokens = (text) => Math.ceil(String(text ?? '').length / 4);
// After a fold, the kept turns fill at most this share of the budget, so folds are rare.
const KEEP_SHARE = 0.6;
// The account of earlier life is capped, so it cannot grow without bound across many folds.
const LIFE_MAX_CHARS = 6000;

export function createConversation({ agentId, dir, maxTokens = 30000, log = console.log }) {
  if (!SAFE_NAME.test(String(agentId))) throw new TypeError(`unsafe agent name for a conversation file: ${agentId}`);
  const file = path.join(dir, `${agentId}.json`);
  let state = { lifeSoFar: '', turns: [], folds: 0 };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(parsed.turns)) {
      state = {
        lifeSoFar: typeof parsed.lifeSoFar === 'string' ? parsed.lifeSoFar : '',
        turns: parsed.turns.filter((t) => t && typeof t.seen === 'string' && typeof t.reply === 'string'),
        folds: Number(parsed.folds) || 0,
      };
    }
  } catch (err) {
    if (err.code !== 'ENOENT') log(`[conversation] ${agentId}: could not read ${file} (${err.message}); starting a new one`);
  }

  let saving = Promise.resolve();
  function save() {
    const text = JSON.stringify(state);
    saving = saving.then(async () => {
      await fsp.mkdir(dir, { recursive: true });
      const tmp = `${file}.tmp`;
      await fsp.writeFile(tmp, text);
      await renameWithRetry(tmp, file);
    }).catch((err) => log(`[conversation] ${agentId}: save failed: ${err.message}`));
    return saving;
  }

  const turnTokens = (t) => estimateTokens(t.seen) + estimateTokens(t.reply) + 8;
  const totalTokens = () => state.turns.reduce((n, t) => n + turnTokens(t), 0);

  return {
    agentId,
    // Earlier turns as alternating user/assistant messages, oldest first.
    messages() {
      const out = [];
      for (const t of state.turns) {
        out.push({ role: 'user', content: t.seen });
        out.push({ role: 'assistant', content: t.reply });
      }
      return out;
    },
    lifeSoFar: () => state.lifeSoFar,
    turnCount: () => state.turns.length,
    tokens: totalTokens,
    // seen: the short note of what this turn showed; reply: the model's own reply, verbatim.
    append({ seen, reply, t = Date.now() }) {
      if (typeof seen !== 'string' || typeof reply !== 'string' || !reply.trim()) return;
      state.turns.push({ t, seen, reply });
      return save();
    },
    needsFold: () => totalTokens() > maxTokens,
    // summarize(previousLife, oldTurnsText) -> Promise<string>: the agent's own model writes the new
    // account. If it fails, the old turns are still dropped (their facts remain in the memory file) and
    // the account keeps what it had, so the context can never grow past the budget.
    async fold(summarize) {
      if (!state.turns.length) return { folded: 0 };
      let drop = 0;
      let remaining = totalTokens();
      while (drop < state.turns.length - 1 && remaining > maxTokens * KEEP_SHARE) {
        remaining -= turnTokens(state.turns[drop]);
        drop++;
      }
      if (drop === 0) return { folded: 0 };
      const old = state.turns.slice(0, drop);
      const oldText = old.map((t) => `${t.seen}\nI answered: ${t.reply}`).join('\n\n');
      let life = state.lifeSoFar;
      let error = null;
      try {
        const next = String(await summarize(state.lifeSoFar, oldText) ?? '').trim();
        if (next) life = next.slice(0, LIFE_MAX_CHARS);
      } catch (err) {
        error = err.message;
        log(`[conversation] ${agentId}: summary failed (${err.message}); older turns dropped, account unchanged`);
      }
      state = { lifeSoFar: life, turns: state.turns.slice(drop), folds: state.folds + 1 };
      await save();
      return { folded: drop, error };
    },
    flush: () => saving,
  };
}
