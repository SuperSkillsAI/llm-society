// Single entry point for the brain. config.provider picks the backend:
// "anthropic" -> Messages API (anthropicClient.js), anything else -> the thin
// wrapper around one OpenAI-compatible /chat/completions endpoint below.
// Exactly one endpoint, no retries to other hosts/models — that belongs in decide.js.

import { createAnthropicClient, DEFAULT_COSTS } from "./anthropicClient.js";

export function createModelClient(config, opts = {}) {
  if (config.provider === "anthropic") {
    return createAnthropicClient(config, opts.anthropic ?? {});
  }
  return createOpenAIClient(config, opts);
}

// OpenRouter (an OpenAI-style gateway in front of Claude) gets a slightly different request:
// a reasoning effort instead of a temperature and the system prompt marked for caching; the cost
// it puts in every reply is read back so the daily spend cap works.
const OPENROUTER_MIN_MAX_TOKENS = 1500;   // reasoning tokens come out of max_tokens
// Higher efforts think longer, and the thinking comes out of max_tokens too: leave room for the answer.
const MIN_MAX_TOKENS_BY_EFFORT = { minimal: 1500, low: 1500, medium: 4000, high: 8000, xhigh: 16000, max: 16000 };
const minMaxTokens = (effort) => MIN_MAX_TOKENS_BY_EFFORT[effort] ?? OPENROUTER_MIN_MAX_TOKENS;

// How a model's prompt is cached through OpenRouter (checked against OpenRouter's and OpenAI's caching guides, 2026-11):
//  - Claude and Gemini only cache where the request marks it (cache_control).
//  - OpenAI GPT-5.6 and later: their automatic mode reuses a prompt only when it is repeated whole, and bills every new
//    prompt as a cache write at 1.25x. A conversation whose last message changes each turn therefore pays 1.25x on every
//    token and reads back almost nothing. They need explicit breakpoints (prompt_cache_options + prompt_cache_breakpoint).
//  - Older OpenAI models, DeepSeek, Grok and others cache on their own, so their requests stay plain.
export function cacheStyle(name) {
  const n = String(name ?? "");
  if (/^(anthropic|google)\//.test(n)) return "cache_control";
  const m = /^openai\/gpt-(\d+)(?:\.(\d+))?/.exec(n);
  if (m && (Number(m[1]) > 5 || (Number(m[1]) === 5 && Number(m[2] ?? 0) >= 6))) return "openai_explicit";
  return "none";
}

const textPart = (m, extra) => ({ role: m.role, content: [{ type: "text", text: String(m.content), ...extra }] });

// config.cache "off" sends no marks at all. config.cacheTtl ("5m" or "1h") is Claude's cache lifetime.
// config.providerOrder pins the upstream host (no fallback), so every call of a model is served the same way.
// config.sessionId groups one agent's calls (OpenRouter keeps them on one host, and lists them together).
function openRouterBody(config, messages, maxTokens, { cacheOff = false } = {}) {
  const style = cacheOff || config.cache === "off" ? "none" : cacheStyle(config.name);
  // Cache points: the system prompt, and the end of the agent's earlier turns, so a growing conversation is read from
  // cache instead of paid in full every call. The current message (the last one) changes every turn and is never marked.
  // The turn before the last earlier one is marked as well (two back, for the OpenAI models): that is exactly where the
  // previous call left its mark, so this call finds what that one saved even on a service that only matches at marks,
  // and still finds it after a turn the agent sat out. At most four marks, the most Claude allows.
  const n = messages.length;
  const marks = new Set();
  if (n >= 4) {
    if (style === "cache_control") for (const i of [n - 2, n - 4]) if (i >= 1 && messages[i].role === "assistant") marks.add(i);
    if (style === "openai_explicit") for (const i of [n - 3, n - 5, n - 7]) if (i >= 1 && messages[i].role === "user") marks.add(i);
  }
  const claudeMark = { cache_control: config.cacheTtl === "1h" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" } };
  const body = {
    model: config.name,
    messages: messages.map((m, i) => {
      if (!m.content) return m;
      if (style === "cache_control" && (m.role === "system" || marks.has(i))) return textPart(m, claudeMark);
      if (style === "openai_explicit" && (m.role === "system" || marks.has(i))) return textPart(m, { prompt_cache_breakpoint: { mode: "explicit" } });
      return m;
    }),
    max_tokens: Math.max(maxTokens ?? 0, minMaxTokens(config.effort ?? "low")),
    reasoning: { effort: config.effort ?? "low" },
  };
  if (style === "openai_explicit") body.prompt_cache_options = { mode: "explicit", ttl: "30m" };
  if (Array.isArray(config.providerOrder) && config.providerOrder.length) body.provider = { order: config.providerOrder, allow_fallbacks: false };
  // A model is offered at several speed tiers at different prices (flex, standard, fast). "default" keeps to the standard one.
  if (config.serviceTier) body.service_tier = config.serviceTier;
  if (config.sessionId) body.session_id = String(config.sessionId).slice(0, 256);
  return body;
}

// NVIDIA's free endpoints (build.nvidia.com): open models served by vLLM, where thinking is switched on
// through chat_template_kwargs. Each model's template reads only the names it knows: enable_thinking (GLM),
// thinking (DeepSeek), reasoning_effort (GLM-5.3: low|high|max). The thinking comes back in reasoning_content.
function nvidiaBody(config, messages, maxTokens) {
  const effort = config.effort ?? "high";
  // effort "none": no thinking at all
  const kwargs = effort === "none"
    ? { enable_thinking: false, thinking: false }
    : { enable_thinking: true, thinking: true, reasoning_effort: effort };
  return {
    model: config.name,
    messages,
    max_tokens: Math.max(maxTokens ?? 0, minMaxTokens(effort)),
    temperature: 1.0,
    top_p: 0.95,
    chat_template_kwargs: kwargs,
  };
}

// Z.ai (GLM, direct): thinking switched on with a reasoning_effort; GLM-4.7-Flash is free there.
// The thinking comes back in message.reasoning_content.
function zaiBody(config, messages, maxTokens) {
  const effort = config.effort ?? "high";
  return {
    model: config.name,
    messages,
    max_tokens: Math.max(maxTokens ?? 0, minMaxTokens(effort)),
    thinking: { type: "enabled" },
    reasoning_effort: effort,
  };
}

function num(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

// usage in the same shape as the Anthropic client; cost from OpenRouter, or estimated from the tokens.
// inputTokens is everything not read from cache (so it includes tokens written to the cache).
function openRouterUsage(data, costs) {
  const u = data?.usage ?? {};
  const cached = num(u.prompt_tokens_details?.cached_tokens);
  const usage = {
    inputTokens: Math.max(0, num(u.prompt_tokens) - cached),
    outputTokens: num(u.completion_tokens),
    cacheReadTokens: cached,
    cacheWriteTokens: num(u.prompt_tokens_details?.cache_write_tokens),
  };
  // Thinking tokens are part of outputTokens; kept apart too when the service reports them.
  const reasoning = u.completion_tokens_details?.reasoning_tokens;
  if (typeof reasoning === "number" && Number.isFinite(reasoning)) usage.reasoningTokens = reasoning;
  const reported = typeof u.cost === "number" && Number.isFinite(u.cost) && u.cost >= 0 ? u.cost : null;
  const costUsd = reported ?? (usage.inputTokens * costs.inputPerM + usage.outputTokens * costs.outputPerM +
    usage.cacheReadTokens * costs.cacheReadPerM) / 1_000_000;
  return { usage, costUsd };
}

// What kind of failure an HTTP status is, so the caller can tell the service's trouble from the model's own reply.
export function failureKind(status) {
  if (status === 402) return "credit";
  if (status === 429) return "rate_limit";
  if (status === 401 || status === 403) return "auth";
  if (status === 408 || status >= 500) return "server";
  return "bad_request";
}

// The upstream host that served a reply, wherever the service reports it.
function servedByOf(data) {
  if (typeof data?.provider === "string") return data.provider;
  const md = data?.openrouter_metadata;
  if (!md || typeof md !== "object") return null;
  if (typeof md.provider === "string") return md.provider;
  const list = Array.isArray(md.endpoints?.available) ? md.endpoints.available : Array.isArray(md.endpoints) ? md.endpoints : [];
  const chosen = list.find((e) => e && e.selected);
  return typeof chosen?.provider === "string" ? chosen.provider : null;
}

function retryAfterMsFrom(res, fallbackMs = 60000) {
  const raw = res.headers?.get?.("retry-after");
  if (raw != null && /^\d+(\.\d+)?$/.test(String(raw).trim())) return Math.round(Number(raw) * 1000);
  return fallbackMs;
}

function createOpenAIClient(config, { fetchImpl = fetch, costs = DEFAULT_COSTS } = {}) {
  const { host, name, timeoutMs, apiKey } = config;
  const openrouter = !!config.openrouter;
  const zai = !openrouter && !!config.zai;
  const nvidia = !openrouter && !zai && !!config.nvidia;

  // Set when the service rejects the caching fields for this model: from then on the requests go without them.
  let cacheOff = false;

  return {
    model: name,
    cacheStyle: () => (openrouter && !cacheOff && config.cache !== "off" ? cacheStyle(name) : "none"),

    async complete(messages, { maxTokens } = {}) {
      const headers = { "Content-Type": "application/json" };
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      if (openrouter) headers["X-Title"] = "LLM Society Sim";
      if (openrouter && config.metadata) headers["X-OpenRouter-Metadata"] = "enabled";   // the reply then says which host served it

      const t0 = Date.now();
      // The same AbortSignal covers the body read, so a stalled response body
      // also surfaces as a timeout instead of hanging.
      let data;
      let latencyMs;
      // Every failure carries a kind, so the caller can tell the service's trouble (network, server, rate_limit, credit,
      // auth, timeout) from a request the service turned down (bad_request).
      const send = async () => {
        const res = await fetchImpl(`${host}/chat/completions`, {
          method: "POST",
          headers,
          body: JSON.stringify(openrouter ? openRouterBody(config, messages, maxTokens, { cacheOff }) : zai ? zaiBody(config, messages, maxTokens) : nvidia ? nvidiaBody(config, messages, maxTokens) : {
            model: name,
            messages,
            temperature: 0.7,
            max_tokens: maxTokens,
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        latencyMs = Date.now() - t0;

        if (!res.ok) {
          const bodyText = await res.text().catch(() => "");
          const e = new Error(`Model request failed: HTTP ${res.status}: ${bodyText.slice(0, 200)}`);
          e.status = res.status;
          e.kind = failureKind(res.status);
          e.body = bodyText.slice(0, 2000);
          // A rate limit pauses only this agent for a while (the runtime reads retryAfterMs).
          // Z.ai's free tier limits how many calls run at once; a short pause is enough there.
          if (res.status === 429) e.retryAfterMs = retryAfterMsFrom(res, zai ? 10000 : 60000);
          e.transient = res.status === 429 || res.status >= 500;
          throw e;
        }
        data = await res.json();
        // OpenRouter can answer 200 with an error inside (the upstream provider failed).
        if (data?.error && !data.choices?.length) {
          const e = new Error(`Model request failed: ${String(data.error.message ?? JSON.stringify(data.error)).slice(0, 200)}`);
          e.kind = "server";
          e.status = typeof data.error.code === "number" ? data.error.code : null;
          throw e;
        }
      };
      try {
        try {
          await send();
        } catch (e) {
          // The service does not take the caching fields for this model: say so once, and carry on without them.
          if (!(openrouter && !cacheOff && e.status === 400 && /prompt_cache|cache_control/i.test(e.body ?? ""))) throw e;
          cacheOff = true;
          console.log(`[model] ${name}: the service rejected the caching fields; requests go without them from now on (${e.message.slice(0, 160)})`);
          await send();
        }
      } catch (e) {
        if (e.name === "TimeoutError" || e.name === "AbortError") {
          const t = new Error(`Model request timeout after ${timeoutMs}ms (${host}): ${e.message}`);
          t.kind = "timeout";
          throw t;
        }
        if (!e.kind) e.kind = "network";   // fetch itself failed: no connection, DNS, reset
        throw e;
      }

      const message = data.choices?.[0]?.message || {};
      if (openrouter) {
        const { usage, costUsd } = openRouterUsage(data, costs);
        return {
          content: message.content || "",
          reasoning: message.reasoning || message.reasoning_content || null,
          latencyMs,
          usage,
          costUsd,
          servedModel: data.model ?? null,
          stopReason: data.choices?.[0]?.finish_reason ?? null,
          // For checking a call afterwards: OpenRouter's id of it, the host that served it, and what that host charged.
          generationId: typeof data.id === "string" ? data.id : null,
          servedBy: servedByOf(data),
          serviceTier: typeof data.service_tier === "string" ? data.service_tier : null,
          upstreamCostUsd: typeof data.usage?.cost_details?.upstream_inference_cost === "number" ? data.usage.cost_details.upstream_inference_cost : null,
        };
      }
      // usage/costUsd exist so callers can read the same fields for every provider. Token counts and the model
      // that actually answered come from the reply when the endpoint sends them (NVIDIA, Z.ai, Ollama all do).
      // These endpoints are free or local, so the cost is 0 unless the reply itself reports one.
      const u = data?.usage;
      const usage = u && typeof u === "object"
        ? {
          inputTokens: Math.max(0, num(u.prompt_tokens) - num(u.prompt_tokens_details?.cached_tokens)),
          outputTokens: num(u.completion_tokens),
          cacheReadTokens: num(u.prompt_tokens_details?.cached_tokens),
          cacheWriteTokens: num(u.prompt_tokens_details?.cache_write_tokens),
          reasoningTokens: num(u.completion_tokens_details?.reasoning_tokens),
          totalTokens: num(u.total_tokens) || num(u.prompt_tokens) + num(u.completion_tokens),
        }
        : null;
      return {
        content: message.content || "",
        reasoning: message.reasoning_content || message.reasoning || null,
        latencyMs,
        usage,
        costUsd: typeof u?.cost === "number" && Number.isFinite(u.cost) && u.cost >= 0 ? u.cost : 0,
        servedModel: data?.model ?? null,
        stopReason: data?.choices?.[0]?.finish_reason ?? null,
      };
    },
  };
}
