// Money and the one door every model call goes through.
//
// Ledger: the study's running spend, kept in one file across every run and every restart, by run and by model. A run that
// is stopped and carried on keeps adding to the same entry (the first version overwrote it with the last start only).
//
// Gate: a small local server in front of the model service. Every call of every run passes through it, so the spend limit
// is enforced in one place and calls are evenly spaced. It retries little on purpose: when the service is in trouble the
// world itself holds the round and asks again (server/agents/runtime.js, strict rounds), so nothing is lost by saying so
// quickly. Calls arrive at /run/<run id>/chat/completions, which is how the ledger knows whose they are.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

export function createLedger({ file, capUsd, marginShare = 0.02 }) {
  let state = { capUsd, spentUsd: 0, calls: 0, unpricedCalls: 0, byRun: {}, byModel: {} };
  try { state = { ...state, ...JSON.parse(fs.readFileSync(file, 'utf8')), capUsd }; } catch { /* first use */ }
  let inflight = 0, biggestCall = 0.002;
  const save = () => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(`${file}.tmp`, JSON.stringify(state, null, 2)); fs.renameSync(`${file}.tmp`, file); };
  const round = (v) => Math.round(v * 1e8) / 1e8;
  const add = (table, key, cost) => { if (!key) return; table[key] ??= { usd: 0, calls: 0 }; table[key].usd = round(table[key].usd + cost); table[key].calls++; };
  return {
    spent: () => state.spentUsd,
    remaining: () => Math.max(0, capUsd - state.spentUsd),
    state: () => JSON.parse(JSON.stringify(state)),
    runCost: (id) => state.byRun[id]?.usd ?? 0,
    // true while another call may be sent: what is spent, plus every call still waiting for its answer, stays under the cap
    allow: () => state.spentUsd + (inflight + 1) * biggestCall < capUsd * (1 - marginShare),
    start() { inflight++; },
    abandon() { inflight = Math.max(0, inflight - 1); },
    // reply: the service's JSON reply. Its own cost figure is used; if it ever gives none, the biggest call so far is assumed.
    finish(reply, { run = null, model = null } = {}) {
      inflight = Math.max(0, inflight - 1);
      const u = reply?.usage;
      let cost = typeof u?.cost === 'number' && Number.isFinite(u.cost) && u.cost >= 0 ? u.cost : null;
      if (cost === null) { state.unpricedCalls++; cost = biggestCall; }
      biggestCall = Math.max(biggestCall, cost);
      state.spentUsd = round(state.spentUsd + cost);
      state.calls++;
      add(state.byRun, run, cost);
      add(state.byModel, model ?? reply?.model ?? null, cost);
      save();
      return cost;
    },
  };
}

export function createGate({ upstream, rpm = 120, ledger = null, fetchImpl = fetch, log = () => {}, timeoutMs = 285000 }) {
  const gap = 60000 / rpm;
  let nextSlot = 0, holdUntil = 0;
  const stats = { forwarded: 0, rateLimited: 0, credit: 0, refusedForBudget: 0, failed: 0 };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function slot() {
    for (;;) {
      const now = Date.now(), at = Math.max(nextSlot, holdUntil, now);
      if (at <= now) { nextSlot = now + gap; return; }
      await sleep(Math.min(at - now, 1000));
    }
  }
  const json = (status, obj) => ({ status, text: JSON.stringify(obj), type: 'application/json' });

  async function forward(pathname, headers, body, run) {
    if (ledger && !ledger.allow()) {
      stats.refusedForBudget++;
      return json(402, { error: { code: 402, message: "the study's own spend limit is reached", metadata: { limit_source: 'study_budget' } } });
    }
    let model = null;
    try { model = JSON.parse(body.toString()).model ?? null; } catch { /* not JSON: the service will say so */ }
    let last = json(502, { error: { message: 'the gate could not reach the model service' } });
    for (let attempt = 0; attempt < 3; attempt++) {
      await slot();
      stats.forwarded++;
      ledger?.start();
      try {
        const res = await fetchImpl(`${upstream}${pathname}`, { method: 'POST', headers, body, signal: AbortSignal.timeout(timeoutMs) });
        last = { status: res.status, text: await res.text(), type: res.headers?.get?.('content-type') ?? 'application/json' };
        if (res.status === 200) {
          let reply = null;
          try { reply = JSON.parse(last.text); } catch { /* unreadable */ }
          ledger?.finish(reply, { run, model });
          return last;
        }
        ledger?.abandon();
        if (res.status === 402) {
          stats.credit++;
          if (stats.credit === 1) log(`the service refused a call for lack of credit: ${last.text.replace(/sk-[A-Za-z0-9_-]{12,}/g, 'KEY').slice(0, 800)}`);
          return last;
        }
        if (res.status === 429) {
          stats.rateLimited++;
          const after = Number(res.headers?.get?.('retry-after'));
          const waitMs = Number.isFinite(after) && after > 0 ? Math.min(after * 1000, 120000) : 30000;
          holdUntil = Date.now() + waitMs;
          log(`the service said too many requests; every call waits ${Math.round(waitMs / 1000)} s`);
          continue;
        }
        if (res.status >= 500 && attempt === 0) { await sleep(3000); continue; }
        return last;
      } catch (e) {
        ledger?.abandon();
        const timedOut = e.name === 'TimeoutError' || e.name === 'AbortError';
        last = json(timedOut ? 504 : 503, { error: { message: timedOut ? `no answer from the model service after ${Math.round(timeoutMs / 1000)} s` : `could not reach the model service: ${e.message}` } });
        if (timedOut || attempt > 0) break;
        await sleep(3000);
      }
    }
    stats.failed++;
    return last;
  }

  const server = http.createServer((req, res) => {
    const parts = [];
    req.on('data', (c) => parts.push(c));
    req.on('end', async () => {
      const m = /^\/run\/([\w.-]+)(\/.*)$/.exec(req.url);
      const headers = { 'Content-Type': 'application/json' };
      for (const h of ['authorization', 'x-title', 'x-openrouter-metadata']) if (req.headers[h]) headers[h] = req.headers[h];
      const out = await forward(m ? m[2] : req.url, headers, Buffer.concat(parts), m ? m[1] : null);
      res.writeHead(out.status, { 'Content-Type': out.type });
      res.end(out.text);
    });
  });
  return {
    stats,
    listen: (port = 0) => new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)); }),
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); }),
  };
}

// ---- what the model service says about the key, for free (no model is called)
const getJson = async (url, key, fetchImpl) => {
  const res = await fetchImpl(url, { headers: key ? { Authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).pathname}`);
  return res.json();
};
// How much can still be spent with this key: the account's credit and the key's own limit, whichever is smaller.
export async function creditStatus({ upstream, key, fetchImpl = fetch }) {
  const [k, c] = await Promise.all([getJson(`${upstream}/key`, key, fetchImpl), getJson(`${upstream}/credits`, key, fetchImpl)]);
  const credit = Math.max(0, (c.data?.total_credits ?? 0) - (c.data?.total_usage ?? 0));
  const keyLeft = k.data?.limit_remaining ?? null;
  return {
    label: k.data?.label ?? null, credit, keyLimit: k.data?.limit ?? null, keyLeft, keyReset: k.data?.limit_reset ?? null,
    usable: keyLeft === null ? credit : Math.min(credit, Math.max(0, keyLeft)),
    boundBy: keyLeft !== null && keyLeft < credit ? "the key's own limit" : "the account's credit",
  };
}
export const listModels = async ({ upstream, fetchImpl = fetch }) => (await getJson(`${upstream}/models`, null, fetchImpl)).data ?? [];
export const listEndpoints = async ({ upstream, model, fetchImpl = fetch }) => (await getJson(`${upstream}/models/${model}/endpoints`, null, fetchImpl)).data?.endpoints ?? [];
