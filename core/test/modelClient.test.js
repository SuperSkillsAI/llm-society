import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createModelClient } from "../modelClient.js";

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
}

test("createModelClient: successful call returns content + reasoning + latency", async () => {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const parsedBody = JSON.parse(body);
      assert.equal(parsedBody.model, "test-model");
      assert.equal(parsedBody.temperature, 0.7);
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          choices: [{ message: { content: '{"goal":"wander"}', reasoning_content: "thinking..." } }],
        })
      );
    });
  });
  await listen(server);
  const { port } = server.address();

  const client = createModelClient({
    host: `http://127.0.0.1:${port}`,
    name: "test-model",
    timeoutMs: 2000,
    apiKey: "",
  });

  const result = await client.complete([{ role: "user", content: "hi" }], { maxTokens: 100 });
  server.close();

  assert.equal(result.content, '{"goal":"wander"}');
  assert.equal(result.reasoning, "thinking...");
  assert.equal(typeof result.latencyMs, "number");
  assert.equal(client.model, "test-model");
});

test("createModelClient: a server that never responds times out", async () => {
  const server = http.createServer(() => {
    // never respond
  });
  await listen(server);
  const { port } = server.address();

  const client = createModelClient({
    host: `http://127.0.0.1:${port}`,
    name: "test-model",
    timeoutMs: 200,
    apiKey: "",
  });

  await assert.rejects(
    () => client.complete([{ role: "user", content: "hi" }], { maxTokens: 10 }),
    /timeout/i
  );
  server.close();
});

test("createModelClient: non-2xx response throws with status + body snippet", async () => {
  const server = http.createServer((req, res) => {
    res.statusCode = 500;
    res.end("internal server error happened here, more detail than 200 chars ".repeat(5));
  });
  await listen(server);
  const { port } = server.address();

  const client = createModelClient({
    host: `http://127.0.0.1:${port}`,
    name: "test-model",
    timeoutMs: 2000,
    apiKey: "",
  });

  await assert.rejects(
    () => client.complete([{ role: "user", content: "hi" }], { maxTokens: 10 }),
    /HTTP 500/
  );
  server.close();
});

test("createModelClient: sends an Authorization header only when apiKey is set", async () => {
  let seenAuth;
  const server = http.createServer((req, res) => {
    seenAuth = req.headers.authorization;
    res.end(JSON.stringify({ choices: [{ message: { content: "{}" } }] }));
  });
  await listen(server);
  const { port } = server.address();

  const client = createModelClient({
    host: `http://127.0.0.1:${port}`,
    name: "m",
    timeoutMs: 2000,
    apiKey: "secret-key",
  });
  await client.complete([{ role: "user", content: "hi" }], { maxTokens: 10 });
  server.close();
  assert.equal(seenAuth, "Bearer secret-key");
});

test("createModelClient: headers sent but body stalls -> still a timeout error", async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.write('{"choices":'); // never finishes
  });
  await listen(server);
  const { port } = server.address();

  const client = createModelClient({ host: `http://127.0.0.1:${port}`, name: "m", timeoutMs: 200, apiKey: "" });
  await assert.rejects(() => client.complete([{ role: "user", content: "hi" }], { maxTokens: 10 }), /timeout/i);
  server.closeAllConnections?.();
  server.close();
});

test("createModelClient: posts to host + /chat/completions via injected fetchImpl", async () => {
  let seenUrl;
  const fetchImpl = async (url) => {
    seenUrl = url;
    return { ok: true, json: async () => ({ choices: [{ message: { content: "hi" } }] }) };
  };
  const client = createModelClient({ host: "http://example.test/v1", name: "m", timeoutMs: 1000, apiKey: "" }, { fetchImpl });
  const out = await client.complete([{ role: "user", content: "x" }], { maxTokens: 5 });
  assert.equal(seenUrl, "http://example.test/v1/chat/completions");
  assert.equal(out.content, "hi");
});

test("createModelClient: OpenRouter gets effort + cached system prompt, no temperature, and reports cost", async () => {
  let seen;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen = { body: JSON.parse(body), headers: req.headers };
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({
        model: "anthropic/claude-sonnet-5.5",
        choices: [{ finish_reason: "stop", message: { content: '{"reason":"r"}', reasoning: "thought" } }],
        usage: { prompt_tokens: 1200, completion_tokens: 80, prompt_tokens_details: { cached_tokens: 1000 }, cost: 0.0031 },
      }));
    });
  });
  await listen(server);
  const { port } = server.address();
  const client = createModelClient({
    host: `http://127.0.0.1:${port}`, name: "anthropic/claude-sonnet-5.5", timeoutMs: 2000,
    apiKey: "sk-or-test", effort: "low", openrouter: true,
  });
  const r = await client.complete([{ role: "system", content: "SYS" }, { role: "user", content: "hi" }], { maxTokens: 600 });
  server.close();
  assert.equal(seen.headers.authorization, "Bearer sk-or-test");
  assert.equal(seen.body.model, "anthropic/claude-sonnet-5.5");
  assert.equal("temperature" in seen.body, false);
  assert.deepEqual(seen.body.reasoning, { effort: "low" });
  assert.equal("usage" in seen.body, false);
  assert.equal(seen.body.max_tokens, 1500);
  assert.deepEqual(seen.body.messages[0], { role: "system", content: [{ type: "text", text: "SYS", cache_control: { type: "ephemeral" } }] });
  assert.deepEqual(seen.body.messages[1], { role: "user", content: "hi" });
  assert.equal(r.content, '{"reason":"r"}');
  assert.equal(r.reasoning, "thought");
  assert.equal(r.costUsd, 0.0031);
  assert.deepEqual(r.usage, { inputTokens: 200, outputTokens: 80, cacheReadTokens: 1000, cacheWriteTokens: 0 });
  assert.equal(r.servedModel, "anthropic/claude-sonnet-5.5");
});

test("createModelClient: OpenRouter without a reported cost estimates it from the tokens", async () => {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => res.end(JSON.stringify({
      choices: [{ message: { content: "{}" } }],
      usage: { prompt_tokens: 1_000_000, completion_tokens: 100_000 },
    })));
  });
  await listen(server);
  const { port } = server.address();
  const client = createModelClient({ host: `http://127.0.0.1:${port}`, name: "m", timeoutMs: 2000, apiKey: "k", openrouter: true });
  const r = await client.complete([{ role: "user", content: "hi" }], { maxTokens: 10 });
  server.close();
  assert.equal(r.costUsd, 2 + 1);   // $2 per M input + $10 per M output
});

test("createModelClient: a 429 carries retryAfterMs; a 200 with an error inside throws", async () => {
  let n = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      n++;
      if (n === 1) { res.writeHead(429, { "retry-after": "7" }); res.end("slow down"); return; }
      res.end(JSON.stringify({ error: { message: "upstream provider failed" } }));
    });
  });
  await listen(server);
  const { port } = server.address();
  const client = createModelClient({ host: `http://127.0.0.1:${port}`, name: "m", timeoutMs: 2000, apiKey: "k", openrouter: true });
  await assert.rejects(() => client.complete([{ role: "user", content: "hi" }], { maxTokens: 10 }), (e) => e.retryAfterMs === 7000 && /HTTP 429/.test(e.message));
  await assert.rejects(() => client.complete([{ role: "user", content: "hi" }], { maxTokens: 10 }), /upstream provider failed/);
  server.close();
});

test("createModelClient: OpenRouter marks the end of the earlier turns for caching, only for models that need marks", async () => {
  const bodies = [];
  const fetchImpl = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ choices: [{ message: { content: "{}" } }], usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0 } }), { status: 200 });
  };
  const convo = [
    { role: "system", content: "SYS" },
    { role: "user", content: "turn 1" },
    { role: "assistant", content: "reply 1" },
    { role: "user", content: "now" },
  ];
  const base = { provider: "openai", host: "https://openrouter.ai/api/v1", timeoutMs: 5000, apiKey: "k", effort: "low", openrouter: true };
  await createModelClient({ ...base, name: "anthropic/claude-sonnet-5.5" }, { fetchImpl }).complete(convo, { maxTokens: 600 });
  await createModelClient({ ...base, name: "openai/gpt-5.2" }, { fetchImpl }).complete(convo, { maxTokens: 600 });
  const [claude, gpt] = bodies;
  assert.deepEqual(claude.messages[2], { role: "assistant", content: [{ type: "text", text: "reply 1", cache_control: { type: "ephemeral" } }] });
  assert.deepEqual(claude.messages[3], { role: "user", content: "now" });
  assert.deepEqual(gpt.messages, convo);   // caches on its own: plain messages
  assert.equal(gpt.model, "openai/gpt-5.2");
});

test("createModelClient: Z.ai gets thinking on + reasoning_effort, room for the thinking, no temperature", async () => {
  let seen;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen = JSON.parse(body);
      res.end(JSON.stringify({ choices: [{ message: { content: '{"reason":"r"}', reasoning_content: "glm thought" } }] }));
    });
  });
  await listen(server);
  const { port } = server.address();
  const client = createModelClient({ host: `http://127.0.0.1:${port}`, name: "glm-4.7-flash", timeoutMs: 2000, apiKey: "z", effort: "xhigh", zai: true });
  const r = await client.complete([{ role: "system", content: "S" }, { role: "user", content: "hi" }], { maxTokens: 600 });
  server.close();
  assert.equal(seen.model, "glm-4.7-flash");
  assert.deepEqual(seen.thinking, { type: "enabled" });
  assert.equal(seen.reasoning_effort, "xhigh");
  assert.equal(seen.max_tokens, 16000);
  assert.equal("temperature" in seen, false);
  assert.equal(r.reasoning, "glm thought");
  assert.equal(r.costUsd, 0);
});

test("createModelClient: a Z.ai 429 without retry-after pauses 10 s, not 60", async () => {
  const server = http.createServer((req, res) => { req.resume(); req.on("end", () => { res.writeHead(429); res.end('{"error":{"code":"1302"}}'); }); });
  await listen(server);
  const { port } = server.address();
  const client = createModelClient({ host: `http://127.0.0.1:${port}`, name: "glm-4.7-flash", timeoutMs: 2000, apiKey: "z", effort: "xhigh", zai: true });
  await assert.rejects(() => client.complete([{ role: "user", content: "hi" }], {}), (e) => e.retryAfterMs === 10000);
  server.close();
});

test("createModelClient: NVIDIA gets thinking switched on through chat_template_kwargs", async () => {
  let seen;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen = JSON.parse(body);
      res.end(JSON.stringify({ choices: [{ message: { content: "{}", reasoning_content: "nv thought" } }] }));
    });
  });
  await listen(server);
  const { port } = server.address();
  const client = createModelClient({ host: `http://127.0.0.1:${port}`, name: "z-ai/glm-5.3", timeoutMs: 2000, apiKey: "nvapi-x", effort: "max", nvidia: true });
  const r = await client.complete([{ role: "user", content: "hi" }], { maxTokens: 600 });
  server.close();
  assert.equal(seen.model, "z-ai/glm-5.3");
  assert.deepEqual(seen.chat_template_kwargs, { enable_thinking: true, thinking: true, reasoning_effort: "max" });
  assert.equal(seen.max_tokens, 16000);
  assert.equal(seen.temperature, 1.0);
  assert.equal(r.reasoning, "nv thought");
  assert.equal(r.costUsd, 0);
});

test("createModelClient: NVIDIA mode with effort none switches thinking off and sends no reasoning effort", async () => {
  let seen = null;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => { seen = JSON.parse(body); res.end(JSON.stringify({ choices: [{ message: { content: "{}" } }] })); });
  });
  await listen(server);
  const { port } = server.address();
  const client = createModelClient({ host: `http://127.0.0.1:${port}`, name: "nvidia/nemotron-3.5-lightning-30b-a3b", timeoutMs: 2000, apiKey: "nvapi-x", effort: "none", nvidia: true });
  await client.complete([{ role: "user", content: "hi" }], { maxTokens: 600 });
  server.close();
  assert.deepEqual(seen.chat_template_kwargs, { enable_thinking: false, thinking: false });
  assert.equal(seen.max_tokens, 1500);
});

test("createModelClient: an OpenAI-style reply (NVIDIA, Z.ai) reports its token counts and the model that answered", async () => {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => res.end(JSON.stringify({
      model: "z-ai/glm-5.3",
      choices: [{ finish_reason: "stop", message: { content: "{}" } }],
      usage: { prompt_tokens: 1200, completion_tokens: 300, total_tokens: 1500, completion_tokens_details: { reasoning_tokens: 250 } },
    })));
  });
  await listen(server);
  const { port } = server.address();
  const client = createModelClient({ host: `http://127.0.0.1:${port}`, name: "z-ai/glm-5.3", timeoutMs: 2000, apiKey: "k", nvidia: true, effort: "high" });
  const r = await client.complete([{ role: "user", content: "hi" }], {});
  server.close();
  assert.equal(r.servedModel, "z-ai/glm-5.3");
  assert.equal(r.usage.inputTokens, 1200);
  assert.equal(r.usage.outputTokens, 300);
  assert.equal(r.usage.reasoningTokens, 250);
  assert.equal(r.usage.totalTokens, 1500);
  assert.equal(r.costUsd, 0);
  assert.equal(r.stopReason, "stop");
});
