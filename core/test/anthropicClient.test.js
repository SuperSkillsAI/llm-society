import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createAnthropicClient, DEFAULT_COSTS } from "../anthropicClient.js";
import { decideWithFallback } from "../decide.js";

// Every request in this file goes to a fake Messages API on 127.0.0.1.
// No real Anthropic call is made and no key is read.

const FALLBACK_BETA = "server-side-fallback-2026-07-01";
const SUCCESS_TEXT = '{"reason":"r","action":{"name":"wait","args":{"seconds":2}},"say":null}';
const THINKING = "I should walk to the river.";

const SUCCESS = {
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "claude-sonnet-5-5",
  content: [
    { type: "thinking", thinking: THINKING, signature: "sig" },
    { type: "text", text: SUCCESS_TEXT },
  ],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 1000, output_tokens: 200, cache_creation_input_tokens: 500, cache_read_input_tokens: 2000 },
};

const CONFIG = { name: "claude-sonnet-5-5", apiKey: "test-key", effort: "low", timeoutMs: 1500 };

const servers = [];
after(async () => {
  for (const s of servers) await s.close();
});

// handler(req, body, n) -> { status, headers, json, delayMs }; n counts requests from 1.
function startFake(handler) {
  const requests = [];
  let n = 0;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", async () => {
      let body = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = null;
      }
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      n++;
      const r = await handler(req, body, n);
      if (r.delayMs) await new Promise((done) => setTimeout(done, r.delayMs).unref());
      if (req.socket.destroyed) return;
      res.writeHead(r.status ?? 200, { "content-type": "application/json", ...(r.headers ?? {}) });
      res.end(JSON.stringify(r.json ?? SUCCESS));
    });
  });
  const ready = new Promise((resolve) => server.listen(0, "127.0.0.1", resolve)).then(() => {
    const fake = {
      port: server.address().port,
      requests,
      close: () =>
        new Promise((done) => {
          server.closeAllConnections?.();
          server.close(() => done());
        }),
    };
    servers.push(fake);
    return fake;
  });
  return ready;
}

function makeClient(port, { config = {}, opts = {} } = {}) {
  return createAnthropicClient(
    { ...CONFIG, ...config },
    { baseURL: `http://127.0.0.1:${port}`, maxRetries: 0, ...opts }
  );
}

const SYS_USER = [
  { role: "system", content: "S" },
  { role: "user", content: "U" },
];

test("anthropic: success returns text, thinking summary, usage and cost", async () => {
  const fake = await startFake(() => ({ json: SUCCESS }));
  const out = await makeClient(fake.port).complete(SYS_USER, { maxTokens: 600 });
  assert.equal(out.content, SUCCESS_TEXT);
  assert.equal(out.reasoning, THINKING);
  assert.deepEqual(out.usage, { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 2000, cacheWriteTokens: 500 });
  assert.ok(Math.abs(out.costUsd - 0.00565) < 1e-9, `cost was ${out.costUsd}`);
  assert.equal(out.servedModel, "claude-sonnet-5-5");
  assert.equal(out.fellBack, false);
  assert.equal(out.stopReason, "end_turn");
  assert.equal(typeof out.latencyMs, "number");
});

test("anthropic: request body has the agreed shape and goes to the beta path with fallbacks", async () => {
  const fake = await startFake(() => ({ json: SUCCESS }));
  await makeClient(fake.port).complete(SYS_USER, { maxTokens: 600 });
  const req = fake.requests[0];
  const body = req.body;

  assert.match(req.url, /^\/v1\/messages\?beta=true/);
  assert.match(String(req.headers["anthropic-beta"]), new RegExp(FALLBACK_BETA));
  assert.equal(req.headers["x-api-key"], "test-key");

  assert.equal(body.model, "claude-sonnet-5-5");
  assert.deepEqual(body.thinking, { type: "adaptive", display: "summarized" });
  assert.equal(body.output_config.effort, "low");
  assert.equal(body.system[0].type, "text");
  assert.equal(body.system[0].text, "S");
  assert.deepEqual(body.system[0].cache_control, { type: "ephemeral" });
  assert.deepEqual(body.messages, [{ role: "user", content: "U" }]);
  assert.ok(body.max_tokens >= 1500);
  assert.equal(body.fallbacks, "default");
  for (const banned of ["temperature", "top_p", "top_k"]) {
    assert.equal(Object.hasOwn(body, banned), false, `${banned} must not be sent`);
  }
});

test("anthropic: a schema is sent as output_config.format json_schema", async () => {
  const fake = await startFake(() => ({ json: SUCCESS }));
  const schema = { type: "object", properties: { a: { type: "string" } }, required: ["a"], additionalProperties: false };
  await makeClient(fake.port).complete(SYS_USER, { maxTokens: 600, schema });
  assert.deepEqual(fake.requests[0].body.output_config.format, { type: "json_schema", schema });
});

test("anthropic: fallbacks=false uses the plain messages path and sends no fallbacks key", async () => {
  const fake = await startFake(() => ({ json: SUCCESS }));
  await makeClient(fake.port, { config: { fallbacks: false } }).complete(SYS_USER, { maxTokens: 600 });
  const req = fake.requests[0];
  assert.equal(req.url, "/v1/messages");
  assert.equal(Object.hasOwn(req.body, "fallbacks"), false);
});

test("anthropic: a refusal throws RefusalError with the category and the cost", async () => {
  const fake = await startFake(() => ({
    json: {
      ...SUCCESS,
      content: [],
      stop_reason: "refusal",
      stop_details: { type: "refusal", category: "general_harms", explanation: "no" },
    },
  }));
  await assert.rejects(makeClient(fake.port).complete(SYS_USER, { maxTokens: 600 }), (err) => {
    assert.equal(err.name, "RefusalError");
    assert.equal(err.refusal.category, "general_harms");
    assert.equal(typeof err.costUsd, "number");
    assert.ok(err.costUsd > 0);
    return true;
  });
});

test("anthropic: a reply served by a fallback model sets fellBack", async () => {
  const fake = await startFake(() => ({
    json: {
      ...SUCCESS,
      model: "claude-haiku-5-5",
      usage: { ...SUCCESS.usage, iterations: [{ type: "message" }, { type: "fallback_message" }] },
    },
  }));
  const out = await makeClient(fake.port).complete(SYS_USER, { maxTokens: 600 });
  assert.equal(out.fellBack, true);
  assert.equal(out.servedModel, "claude-haiku-5-5");
});

test("anthropic: 429 with retry-after gives retryAfterMs and transient; no header gives 60000", async () => {
  const body429 = { type: "error", error: { type: "rate_limit_error", message: "slow down" } };
  const withHeader = await startFake(() => ({ status: 429, headers: { "retry-after": "7" }, json: body429 }));
  await assert.rejects(makeClient(withHeader.port).complete(SYS_USER), (err) => {
    assert.equal(err.status, 429);
    assert.equal(err.retryAfterMs, 7000);
    assert.equal(err.transient, true);
    return true;
  });

  const noHeader = await startFake(() => ({ status: 429, json: body429 }));
  await assert.rejects(makeClient(noHeader.port).complete(SYS_USER), (err) => {
    assert.equal(err.retryAfterMs, 60000);
    assert.equal(err.transient, true);
    return true;
  });
});

test("anthropic: the SDK retries 529 twice and then succeeds", { timeout: 20000 }, async () => {
  const fake = await startFake((req, body, n) =>
    n <= 2
      ? { status: 529, json: { type: "error", error: { type: "overloaded_error", message: "busy" } } }
      : { json: SUCCESS }
  );
  const out = await makeClient(fake.port, { opts: { maxRetries: 2 } }).complete(SYS_USER, { maxTokens: 600 });
  assert.equal(out.content, SUCCESS_TEXT);
  assert.equal(fake.requests.length, 3);
});

test("anthropic: a request that exceeds timeoutMs is a transient connection error", async () => {
  const fake = await startFake(() => ({ delayMs: 3000, json: SUCCESS }));
  await assert.rejects(
    makeClient(fake.port, { config: { timeoutMs: 300 } }).complete(SYS_USER),
    (err) => {
      assert.equal(err.transient, true);
      return true;
    }
  );
});

test("anthropic: max_tokens with no text throws the out-of-tokens error", async () => {
  const fake = await startFake(() => ({
    json: {
      ...SUCCESS,
      content: [{ type: "thinking", thinking: "hmm", signature: "s" }],
      stop_reason: "max_tokens",
    },
  }));
  await assert.rejects(makeClient(fake.port).complete(SYS_USER), {
    message: "Model ran out of tokens before answering",
  });
});

test("anthropic: system entries are joined and extra turns keep their order", async () => {
  const fake = await startFake(() => ({ json: SUCCESS }));
  const client = makeClient(fake.port);
  await client.complete([
    { role: "system", content: "S" },
    { role: "user", content: "U" },
    { role: "assistant", content: "bad" },
    { role: "user", content: "fix it" },
  ]);
  const body = fake.requests[0].body;
  assert.equal(body.system[0].text, "S");
  // The message before the current turn ends the earlier conversation and carries the cache point.
  assert.deepEqual(body.messages, [
    { role: "user", content: "U" },
    { role: "assistant", content: [{ type: "text", text: "bad", cache_control: { type: "ephemeral" } }] },
    { role: "user", content: "fix it" },
  ]);

  await assert.rejects(client.complete([{ role: "assistant", content: "x" }]), {
    message: "first message must be from the user",
  });
});

test("anthropic: the API key never appears in an error message", async () => {
  const fake = await startFake(() => ({
    status: 401,
    json: { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } },
  }));
  const client = makeClient(fake.port, { config: { apiKey: "sk-test-SECRET" } });
  await assert.rejects(client.complete(SYS_USER), (err) => {
    assert.equal(err.status, 401);
    assert.equal(err.transient, false);
    assert.equal(err.message.includes("SECRET"), false);
    return true;
  });
});

test("anthropic: decideWithFallback returns llm, stub on 429 and stub on refusal", async () => {
  const stub = async () => ({ stubbed: true });
  const validate = (v) => ({ ok: true, value: v });

  const ok = await startFake(() => ({ json: SUCCESS }));
  const llm = await decideWithFallback({
    client: makeClient(ok.port),
    system: "S",
    user: "U",
    validate,
    stub,
  });
  assert.equal(llm.brain, "llm");
  assert.ok(Math.abs(llm.costUsd - 0.00565) < 1e-9);
  assert.equal(llm.usage.inputTokens, 1000);
  assert.equal(llm.reasoning, THINKING);

  const limited = await startFake(() => ({
    status: 429,
    headers: { "retry-after": "7" },
    json: { type: "error", error: { type: "rate_limit_error", message: "slow down" } },
  }));
  const rl = await decideWithFallback({
    client: makeClient(limited.port),
    system: "S",
    user: "U",
    validate,
    stub,
  });
  assert.equal(rl.brain, "stub");
  assert.equal(rl.retryAfterMs, 7000);
  assert.equal(rl.transient, true);

  const refused = await startFake(() => ({
    json: {
      ...SUCCESS,
      content: [],
      stop_reason: "refusal",
      stop_details: { type: "refusal", category: "general_harms", explanation: "no" },
    },
  }));
  const ref = await decideWithFallback({
    client: makeClient(refused.port),
    system: "S",
    user: "U",
    validate,
    stub,
  });
  assert.equal(ref.brain, "stub");
  assert.equal(ref.refusal.category, "general_harms");
  assert.equal(DEFAULT_COSTS.inputPerM, 2);
});
