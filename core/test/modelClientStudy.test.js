// What the study needs from the OpenRouter client: caching that works for both companies' models, a pinned host,
// every usage number the service reports, and failures that say what kind they are.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createModelClient, cacheStyle, failureKind } from "../modelClient.js";
import { decideWithFallback } from "../decide.js";

const convo = [
  { role: "system", content: "SYS" },
  { role: "user", content: "note 1" },
  { role: "assistant", content: "reply 1" },
  { role: "user", content: "note 2" },
  { role: "assistant", content: "reply 2" },
  { role: "user", content: "now" },
];
const base = { provider: "openai", host: "https://openrouter.ai/api/v1", timeoutMs: 5000, apiKey: "k", effort: "high", openrouter: true };
const okReply = (extra = {}) => new Response(JSON.stringify({ id: "gen-abc", provider: "OpenAI", model: "m", choices: [{ finish_reason: "stop", message: { content: "{}" } }], usage: { prompt_tokens: 100, completion_tokens: 40, cost: 0.01 }, ...extra }), { status: 200 });

test("cacheStyle: Claude and Gemini are marked, GPT-5.6 and later get explicit breakpoints, older models stay plain", () => {
  for (const m of ["anthropic/claude-fable-5.1", "anthropic/claude-haiku-5.5", "google/gemini-3-pro"]) assert.equal(cacheStyle(m), "cache_control", m);
  for (const m of ["openai/gpt-5.6-sol", "openai/gpt-6-astra", "openai/gpt-6.1-sol", "openai/gpt-6-luna", "openai/gpt-7"]) assert.equal(cacheStyle(m), "openai_explicit", m);
  for (const m of ["openai/gpt-5.5", "openai/gpt-5.2", "openai/gpt-4o-mini", "deepseek/deepseek-v4", "m", undefined]) assert.equal(cacheStyle(m), "none", String(m));
});

test("a GPT-5.6+ conversation is cached at the system prompt and at the end of the earlier turns", async () => {
  const bodies = [];
  const fetchImpl = async (_u, init) => { bodies.push(JSON.parse(init.body)); return okReply(); };
  await createModelClient({ ...base, name: "openai/gpt-6-astra" }, { fetchImpl }).complete(convo, { maxTokens: 600 });
  const b = bodies[0];
  assert.deepEqual(b.prompt_cache_options, { mode: "explicit", ttl: "30m" });
  assert.deepEqual(b.messages[0], { role: "system", content: [{ type: "text", text: "SYS", prompt_cache_breakpoint: { mode: "explicit" } }] });
  // the last note of the earlier turns carries a breakpoint, and so does the one before it (where the previous call left
  // its own mark, so this call finds what that one saved); nothing after them does
  assert.deepEqual(b.messages[3], { role: "user", content: [{ type: "text", text: "note 2", prompt_cache_breakpoint: { mode: "explicit" } }] });
  assert.deepEqual(b.messages[1], { role: "user", content: [{ type: "text", text: "note 1", prompt_cache_breakpoint: { mode: "explicit" } }] });
  assert.deepEqual(b.messages[2], convo[2]);
  assert.deepEqual(b.messages[4], convo[4]);
  assert.deepEqual(b.messages[5], convo[5], "the current message changes every turn and is never marked");
  assert.equal(JSON.stringify(b).includes("cache_control"), false);
});

test("consecutive calls of a growing conversation always share a marked prefix, for both companies' models, and never pass four marks", async () => {
  for (const name of ["openai/gpt-6-astra", "anthropic/claude-fable-5.1"]) {
    const bodies = [];
    const fetchImpl = async (_u, init) => { bodies.push(JSON.parse(init.body)); return okReply(); };
    const client = createModelClient({ ...base, name }, { fetchImpl });
    let history = [];
    for (let turn = 1; turn <= 12; turn++) {
      await client.complete([{ role: "system", content: "SYS" }, ...history, { role: "user", content: `full view ${turn}` }], { maxTokens: 600 });
      history = [...history, { role: "user", content: `note ${turn}` }, { role: "assistant", content: `reply ${turn}` }];
    }
    const text = (m) => (Array.isArray(m.content) ? m.content[0].text : m.content);
    const isMarked = (m) => Array.isArray(m.content);
    // every prefix that ends at a mark, as the text a cache would key on
    const prefixes = (b) => b.messages.map((m, i) => (isMarked(m) ? b.messages.slice(0, i + 1).map((x) => `${x.role}:${text(x)}`).join("\n") : null)).filter(Boolean);
    for (let k = 1; k < bodies.length; k++) {
      const before = new Set(prefixes(bodies[k - 1])), now = prefixes(bodies[k]);
      const longestShared = Math.max(...now.filter((p) => before.has(p)).map((p) => p.length));
      const longestBefore = Math.max(...[...before].map((p) => p.length));
      assert.equal(longestShared, longestBefore, `${name}, call ${k + 1}: the longest prefix the previous call saved is asked for again`);
      assert.ok(bodies[k].messages.filter(isMarked).length <= 4);
      assert.equal(isMarked(bodies[k].messages.at(-1)), false);
    }
    // and after a turn the agent sat out (one call missing), the call after still shares more than the system prompt
    if (name.startsWith("openai")) {
      const skipped = new Set(prefixes(bodies[5])), later = prefixes(bodies[7]);
      assert.ok(Math.max(...later.filter((p) => skipped.has(p)).map((p) => p.length)) > "system:SYS".length);
    }
  }
});

test("the first turn of a GPT-5.6+ agent (no earlier turns) marks only the system prompt", async () => {
  const bodies = [];
  const fetchImpl = async (_u, init) => { bodies.push(JSON.parse(init.body)); return okReply(); };
  await createModelClient({ ...base, name: "openai/gpt-5.6-sol" }, { fetchImpl }).complete(convo.slice(0, 2), { maxTokens: 600 });
  assert.equal(bodies[0].messages.filter((m) => Array.isArray(m.content)).length, 1);
  assert.deepEqual(bodies[0].messages[1], convo[1]);
});

test("a Claude conversation keeps its two marks; cacheTtl 1h asks for the long cache; cache off sends none", async () => {
  const bodies = [];
  const fetchImpl = async (_u, init) => { bodies.push(JSON.parse(init.body)); return okReply(); };
  await createModelClient({ ...base, name: "anthropic/claude-opus-5.5" }, { fetchImpl }).complete(convo, { maxTokens: 600 });
  await createModelClient({ ...base, name: "anthropic/claude-opus-5.5", cacheTtl: "1h" }, { fetchImpl }).complete(convo, { maxTokens: 600 });
  await createModelClient({ ...base, name: "anthropic/claude-opus-5.5", cache: "off" }, { fetchImpl }).complete(convo, { maxTokens: 600 });
  await createModelClient({ ...base, name: "openai/gpt-6-luna", cache: "off" }, { fetchImpl }).complete(convo, { maxTokens: 600 });
  assert.deepEqual(bodies[0].messages[4].content[0].cache_control, { type: "ephemeral" });
  assert.deepEqual(bodies[0].messages[0].content[0].cache_control, { type: "ephemeral" });
  assert.deepEqual(bodies[1].messages[4].content[0].cache_control, { type: "ephemeral", ttl: "1h" });
  assert.deepEqual(bodies[2].messages, convo);
  assert.deepEqual(bodies[3].messages, convo);
  assert.equal("prompt_cache_options" in bodies[3], false);
  assert.equal("prompt_cache_options" in bodies[0], false);
});

test("the host is pinned with no fallback, and one agent's calls share a session", async () => {
  const bodies = [];
  const fetchImpl = async (_u, init) => { bodies.push(JSON.parse(init.body)); return okReply(); };
  await createModelClient({ ...base, name: "openai/gpt-6-astra", providerOrder: ["openai"], sessionId: "main/run-03/Zeus" }, { fetchImpl }).complete(convo, { maxTokens: 600 });
  await createModelClient({ ...base, name: "openai/gpt-6-astra" }, { fetchImpl }).complete(convo, { maxTokens: 600 });
  assert.deepEqual(bodies[0].provider, { order: ["openai"], allow_fallbacks: false });
  assert.equal(bodies[0].session_id, "main/run-03/Zeus");
  assert.equal("service_tier" in bodies[0], false);
  let headers;
  const tiered = createModelClient({ ...base, name: "openai/gpt-6-astra", providerOrder: ["openai"], serviceTier: "default", metadata: true }, {
    fetchImpl: async (_u, init) => { headers = init.headers; bodies.push(JSON.parse(init.body)); return okReply({ provider: undefined, service_tier: "default", openrouter_metadata: { endpoints: { available: [{ provider: "Azure", selected: false }, { provider: "OpenAI", selected: true }] } } }); },
  });
  const r = await tiered.complete(convo, { maxTokens: 600 });
  assert.equal(bodies.at(-1).service_tier, "default", "the standard speed tier is asked for by name");
  assert.equal(headers["X-OpenRouter-Metadata"], "enabled");
  assert.equal(r.servedBy, "OpenAI", "the host that served it is read from the reply");
  assert.equal(r.serviceTier, "default");
  assert.equal("provider" in bodies[1], false);
  assert.equal("session_id" in bodies[1], false);
});

test("a service that rejects the caching fields is asked again without them, and stays without them", async () => {
  const bodies = [];
  const fetchImpl = async (_u, init) => {
    const b = JSON.parse(init.body);
    bodies.push(b);
    if (b.prompt_cache_options) return new Response(JSON.stringify({ error: { message: "prompt_cache_options is not supported on this model" } }), { status: 400 });
    return okReply();
  };
  const log = console.log; console.log = () => {};
  try {
    const client = createModelClient({ ...base, name: "openai/gpt-6-astra" }, { fetchImpl });
    assert.equal(client.cacheStyle(), "openai_explicit");
    const r = await client.complete(convo, { maxTokens: 600 });
    assert.equal(r.content, "{}");
    await client.complete(convo, { maxTokens: 600 });
    assert.equal(bodies.length, 3, "one rejected try, one plain retry, then plain from the start");
    assert.deepEqual(bodies[1].messages, convo);
    assert.deepEqual(bodies[2].messages, convo);
    assert.equal(client.cacheStyle(), "none");
  } finally { console.log = log; }
});

test("another 400 is not retried", async () => {
  let n = 0;
  const fetchImpl = async () => { n++; return new Response(JSON.stringify({ error: { message: "model not found" } }), { status: 400 }); };
  await assert.rejects(() => createModelClient({ ...base, name: "openai/gpt-6-astra" }, { fetchImpl }).complete(convo, { maxTokens: 600 }), (e) => e.kind === "bad_request" && e.status === 400);
  assert.equal(n, 1);
});

test("every failure says what kind it is", async () => {
  assert.equal(failureKind(402), "credit");
  assert.equal(failureKind(429), "rate_limit");
  assert.equal(failureKind(403), "auth");
  assert.equal(failureKind(504), "server");
  assert.equal(failureKind(400), "bad_request");
  const fail = (status, body = "x") => async () => new Response(body, { status });
  const kindOf = async (fetchImpl, timeoutMs = 5000) => {
    try { await createModelClient({ ...base, name: "anthropic/claude-haiku-5.5", timeoutMs }, { fetchImpl }).complete(convo, { maxTokens: 600 }); return null; } catch (e) { return e.kind; }
  };
  assert.equal(await kindOf(fail(402)), "credit");
  assert.equal(await kindOf(fail(429)), "rate_limit");
  assert.equal(await kindOf(fail(504, '{"error":"fetch failed"}')), "server");
  assert.equal(await kindOf(async () => { throw new TypeError("fetch failed"); }), "network");
  assert.equal(await kindOf(async () => new Response(JSON.stringify({ error: { message: "upstream provider failed", code: 502 } }), { status: 200 })), "server");
  // a request that never answers: the timeout's own timer does not keep Node alive, so the stand-in holds a timer of its own
  const hang = (_u, init) => new Promise((_res, rej) => {
    const keepAlive = setTimeout(() => {}, 2000);
    init.signal.addEventListener("abort", () => { clearTimeout(keepAlive); rej(init.signal.reason); });
  });
  assert.equal(await kindOf(hang, 30), "timeout");
});

test("usage keeps thinking tokens, the call's id, the host that served it and its own charge; decide passes them on", async () => {
  const fetchImpl = async () => okReply({
    usage: { prompt_tokens: 5000, completion_tokens: 900, prompt_tokens_details: { cached_tokens: 4000, cache_write_tokens: 600 }, completion_tokens_details: { reasoning_tokens: 700 }, cost: 0.02, cost_details: { upstream_inference_cost: 0.019 } },
  });
  const client = createModelClient({ ...base, name: "openai/gpt-6-astra" }, { fetchImpl });
  const r = await client.complete(convo, { maxTokens: 600 });
  assert.deepEqual(r.usage, { inputTokens: 1000, outputTokens: 900, cacheReadTokens: 4000, cacheWriteTokens: 600, reasoningTokens: 700 });
  assert.equal(r.generationId, "gen-abc");
  assert.equal(r.servedBy, "OpenAI");
  assert.equal(r.upstreamCostUsd, 0.019);
  const d = await decideWithFallback({ client, system: "S", user: "U", validate: (o) => ({ ok: true, value: o }) });
  assert.deepEqual(d.generationIds, ["gen-abc"]);
  assert.equal(d.servedBy, "OpenAI");
  assert.equal(d.stopReason, "stop");
  assert.equal(d.usage.reasoningTokens, 700);
  assert.equal(d.errorKind, null);
});

test("decide reports the kind of a failed request, and nothing is decided in the model's name", async () => {
  const client = createModelClient({ ...base, name: "openai/gpt-6-astra" }, { fetchImpl: async () => new Response("no credit", { status: 402 }) });
  const d = await decideWithFallback({ client, system: "S", user: "U", validate: (o) => ({ ok: true, value: o }) });
  assert.equal(d.decision, null);
  assert.equal(d.errorKind, "credit");
  assert.equal(d.errorStatus, 402);
});
