// Anthropic Messages API client for the brain. Same `complete(messages, opts)`
// contract as the OpenAI-compatible client, plus usage, cost, refusal and
// fallback facts. Retries on 408/409/429/5xx and connection errors are done by
// the SDK (maxRetries); decide.js never retries a thrown error.

import Anthropic from "@anthropic-ai/sdk";

// USD per million tokens. Verified 2026-10-13 against the SDK documentation.
export const DEFAULT_COSTS = Object.freeze({
  inputPerM: 2,
  outputPerM: 10,
  cacheReadPerM: 0.2,
  cacheWritePerM: 2.5,
});

const FALLBACK_BETA = "server-side-fallback-2026-07-01";
// Thinking tokens come out of max_tokens, so leave room for them.
const MIN_MAX_TOKENS = 1500;

function num(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

// Splits the OpenAI-style message list into the Anthropic `system` string and
// the alternating `messages` array. System entries are joined; everything else
// keeps its order.
function toAnthropicInput(messages) {
  const systemParts = [];
  const turns = [];
  for (const m of messages) {
    if (m.role === "system") systemParts.push(String(m.content ?? ""));
    else turns.push({ role: m.role, content: String(m.content ?? "") });
  }
  if (turns.length === 0 || turns[0].role !== "user") {
    throw new Error("first message must be from the user");
  }
  return { system: systemParts.join("\n\n"), messages: turns };
}

// Marks the end of the agent's earlier turns as a cache point, so a growing
// history is read from cache (0.1x price) instead of paid in full every call.
// The current turn (last message) is new each time, so it is left unmarked.
function cacheHistory(turns) {
  if (turns.length < 3) return turns;
  const i = turns.length - 2;
  return turns.map((t, j) =>
    j === i ? { role: t.role, content: [{ type: "text", text: t.content, cache_control: { type: "ephemeral" } }] } : t
  );
}

function usageFromResponse(response, costs) {
  const u = response?.usage ?? {};
  const usage = {
    inputTokens: num(u.input_tokens),
    outputTokens: num(u.output_tokens),
    cacheReadTokens: num(u.cache_read_input_tokens),
    cacheWriteTokens: num(u.cache_creation_input_tokens),
  };
  const costUsd =
    (usage.inputTokens * costs.inputPerM +
      usage.outputTokens * costs.outputPerM +
      usage.cacheReadTokens * costs.cacheReadPerM +
      usage.cacheWriteTokens * costs.cacheWritePerM) /
    1_000_000;
  return { usage, costUsd };
}

export function makeRefusalError(response, costs = DEFAULT_COSTS) {
  const { usage, costUsd } = usageFromResponse(response, costs);
  const category = response?.stop_details?.category ?? null;
  const e = new Error("Model refused the request" + (category ? ` (${category})` : ""));
  e.name = "RefusalError";
  e.refusal = {
    category,
    explanation: response?.stop_details?.explanation ?? null,
  };
  e.usage = usage;
  e.costUsd = costUsd;
  e.transient = false;
  return e;
}

// Adds retry facts to an SDK error and returns the same object. Never builds
// a message from config, so the API key cannot leak through here.
export function normalizeError(err) {
  if (!err || typeof err !== "object") return new Error(String(err));
  const status = typeof err.status === "number" ? err.status : null;

  let retryAfterMs = null;
  const raw = err.headers?.get?.("retry-after");
  if (raw != null && String(raw).trim() !== "") {
    const s = String(raw).trim();
    if (/^\d+(\.\d+)?$/.test(s)) {
      retryAfterMs = Math.round(Number(s) * 1000);
    } else {
      const d = Date.parse(s);
      if (!Number.isNaN(d)) retryAfterMs = Math.max(0, d - Date.now());
    }
  }
  if (retryAfterMs === null && status === 429) retryAfterMs = 60000;

  err.retryAfterMs = retryAfterMs;
  err.transient =
    status === 429 ||
    (status !== null && status >= 500) ||
    err instanceof Anthropic.APIConnectionError;
  return err;
}

export function createAnthropicClient(
  config,
  { maxRetries = 2, baseURL = undefined, fetchImpl = undefined, costs = DEFAULT_COSTS } = {}
) {
  const client = new Anthropic({
    apiKey: config.apiKey,
    maxRetries,
    ...(config.timeoutMs ? { timeout: config.timeoutMs } : {}),
    ...(baseURL ? { baseURL } : {}),
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });

  return {
    model: config.name,
    provider: "anthropic",

    async complete(messages, { maxTokens = 600, schema = null } = {}) {
      const { system, messages: turns } = toAnthropicInput(messages);

      const body = {
        model: config.name,
        max_tokens: Math.max(maxTokens, MIN_MAX_TOKENS),
        // An empty system string is rejected by the API, so omit the block then.
        ...(system
          ? { system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }] }
          : {}),
        messages: cacheHistory(turns),
        thinking: { type: "adaptive", display: "summarized" },
        output_config: {
          effort: config.effort ?? "low",
          ...(schema ? { format: { type: "json_schema", schema } } : {}),
        },
      };

      const useFallbacks = config.fallbacks !== false;
      const t0 = Date.now();
      let response;
      try {
        response = useFallbacks
          ? await client.beta.messages.create({ ...body, betas: [FALLBACK_BETA], fallbacks: "default" })
          : await client.messages.create(body);
      } catch (err) {
        throw normalizeError(err);
      }
      const latencyMs = Date.now() - t0;

      const blocks = Array.isArray(response.content) ? response.content : [];
      const content = blocks
        .filter((b) => b.type === "text")
        .map((b) => b.text ?? "")
        .join("");
      const thinking = blocks
        .filter((b) => b.type === "thinking")
        .map((b) => b.thinking ?? "")
        .join("");
      const reasoning = thinking || null;

      const { usage, costUsd } = usageFromResponse(response, costs);
      const servedModel = response.model ?? null;
      const iterations = Array.isArray(response.usage?.iterations) ? response.usage.iterations : [];
      const fellBack =
        iterations.some((i) => i?.type === "fallback_message") || blocks.some((b) => b.type === "fallback");
      const stopReason = response.stop_reason ?? null;

      if (stopReason === "refusal") {
        throw makeRefusalError(response, costs);
      }
      if (stopReason === "max_tokens" && content === "") {
        const e = new Error("Model ran out of tokens before answering");
        e.usage = usage;
        e.costUsd = costUsd;
        throw e;
      }

      return { content, reasoning, latencyMs, usage, costUsd, servedModel, fellBack, stopReason };
    },
  };
}
