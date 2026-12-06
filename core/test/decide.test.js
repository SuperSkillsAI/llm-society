import { test } from "node:test";
import assert from "node:assert/strict";
import { decideWithFallback } from "../decide.js";

function fakeClient({ responses, model = "fake-model", throwError = null, throwOnSecondCall = null }) {
  let calls = 0;
  const messagesByCall = [];
  return {
    model,
    calls: () => calls,
    messagesByCall,
    async complete(messages) {
      calls++;
      messagesByCall.push(messages);
      if (throwOnSecondCall && calls === 2) throw throwOnSecondCall;
      if (throwError) throw throwError;
      const r = responses[calls - 1] ?? responses[responses.length - 1];
      return { content: r, reasoning: null, latencyMs: 5 };
    },
  };
}

const acceptAnyWithGoal = (obj) => (obj && typeof obj.goal === "string" ? { ok: true, value: obj } : { ok: false, error: "missing goal" });

const stub = async () => ({ goal: "wander", reason: "stub: fallback", say: null, source: "stub" });

test("decideWithFallback: success on first try -> brain llm + model name", async () => {
  const client = fakeClient({ responses: ['{"goal": "mine", "reason": "ore nearby"}'] });
  const out = await decideWithFallback({ client, system: "s", user: "u", validate: acceptAnyWithGoal, stub });
  assert.equal(out.brain, "llm");
  assert.equal(out.model, "fake-model");
  assert.equal(out.error, null);
  assert.equal(out.attempts, 1);
  assert.equal(out.decision.goal, "mine");
});

test("decideWithFallback: model throws (timeout) -> brain stub, error mentions timeout, no retry", async () => {
  const client = fakeClient({ responses: [], throwError: new Error("Model request timeout after 200ms") });
  const out = await decideWithFallback({ client, system: "s", user: "u", validate: acceptAnyWithGoal, stub });
  assert.equal(out.brain, "stub");
  assert.equal(out.model, null);
  assert.equal(out.attemptedModel, "fake-model");
  assert.match(out.error, /timeout/i);
  assert.equal(out.decision.goal, "wander");
  assert.equal(client.calls(), 1); // no retry on a thrown error
});

test("decideWithFallback: invalid JSON twice -> exactly 2 model calls, brain stub, raw kept", async () => {
  const client = fakeClient({ responses: ["not json at all", "still not json"] });
  const out = await decideWithFallback({ client, system: "s", user: "u", validate: acceptAnyWithGoal, stub });
  assert.equal(client.calls(), 2);
  assert.equal(out.brain, "stub");
  assert.equal(out.model, null);
  assert.equal(out.attempts, 2);
  assert.equal(out.raw, "not json at all");
  assert.equal(out.rawRetry, "still not json");
  assert.equal(out.decision.goal, "wander");
});

test("decideWithFallback: invalid then valid -> brain llm, attempts 2", async () => {
  const client = fakeClient({ responses: ["garbage", '{"goal": "build", "reason": "ok"}'] });
  const out = await decideWithFallback({ client, system: "s", user: "u", validate: acceptAnyWithGoal, stub });
  assert.equal(client.calls(), 2);
  assert.equal(out.brain, "llm");
  assert.equal(out.model, "fake-model");
  assert.equal(out.attempts, 2);
  assert.equal(out.decision.goal, "build");
  assert.equal(out.raw, "garbage");
  assert.equal(out.rawRetry, '{"goal": "build", "reason": "ok"}');

  // Retry shape: bad reply appended as assistant msg + a "Reply with JSON only" nudge.
  const secondCallMessages = client.messagesByCall[1];
  assert.equal(secondCallMessages.length, 4);
  assert.deepEqual(secondCallMessages[2], { role: "assistant", content: "garbage" });
  assert.match(secondCallMessages[3].content, /Reply with JSON only/);
});

test("decideWithFallback: first reply invalid, retry call throws -> brain stub, attempts 2", async () => {
  const client = fakeClient({
    responses: ["junk"],
    throwOnSecondCall: new Error("Model request timeout after 200ms"),
  });
  const out = await decideWithFallback({ client, system: "s", user: "u", validate: acceptAnyWithGoal, stub });
  assert.equal(client.calls(), 2);
  assert.equal(out.brain, "stub");
  assert.equal(out.model, null);
  assert.equal(out.attempts, 2);
  assert.equal(out.raw, "junk");
  assert.equal(out.rawRetry, null);
  assert.match(out.error, /timeout/i);
});

test("decideWithFallback + real client: a server that never answers -> stub with timeout error, one request", async () => {
  const http = await import("node:http");
  const { createModelClient } = await import("../modelClient.js");
  let hits = 0;
  const server = http.createServer(() => { hits++; });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const client = createModelClient({ host: `http://127.0.0.1:${server.address().port}`, name: "slow-model", timeoutMs: 200, apiKey: "" });
  const out = await decideWithFallback({ client, system: "s", user: "u", validate: acceptAnyWithGoal, stub });
  server.closeAllConnections?.();
  server.close();
  assert.equal(out.brain, "stub");
  assert.equal(out.model, null);
  assert.equal(out.attemptedModel, "slow-model");
  assert.match(out.error, /timeout/i);
  assert.equal(hits, 1);
});

test("decideWithFallback: retry path reports total latency of both calls", async () => {
  const client = fakeClient({ responses: ["garbage", '{"goal": "build", "reason": "ok"}'] });
  const out = await decideWithFallback({ client, system: "s", user: "u", validate: acceptAnyWithGoal, stub });
  assert.equal(out.latencyMs, 10); // 5 + 5 from the fake client

  const bad = fakeClient({ responses: ["x", "y"] });
  const out2 = await decideWithFallback({ client: bad, system: "s", user: "u", validate: acceptAnyWithGoal, stub });
  assert.equal(out2.brain, "stub");
  assert.equal(out2.latencyMs, 10);
});

test("decideWithFallback: missing client -> stub instead of throwing", async () => {
  const out = await decideWithFallback({ client: undefined, system: "s", user: "u", validate: acceptAnyWithGoal, stub });
  assert.equal(out.brain, "stub");
  assert.equal(out.model, null);
  assert.equal(out.attemptedModel, null);
  assert.ok(out.error);
  assert.equal(out.decision.goal, "wander");
});

test("decideWithFallback: the agent's earlier turns go between the system prompt and the current turn", async () => {
  let seen = null;
  const client = { model: "m", complete: async (messages) => { seen = messages; return { content: '{"reason":"r","action":{"name":"wait","args":{"seconds":2}}}', latencyMs: 1, usage: null, costUsd: 0 }; } };
  const history = [{ role: "user", content: "earlier" }, { role: "assistant", content: "{\"reason\":\"x\"}" }];
  const r = await decideWithFallback({ client, system: "S", user: "now", history, validate: (o) => ({ ok: true, value: o }), stub: () => null });
  assert.equal(r.brain, "llm");
  assert.deepEqual(seen.map((m) => m.content), ["S", "earlier", "{\"reason\":\"x\"}", "now"]);
});
