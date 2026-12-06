// Single-retry decision flow shared by every brain (Minecraft, bridge, …).
// Network/HTTP/timeout errors from the model never get retried here — they
// fall straight back to the stub. Parse/validation failures get exactly one
// retry with the bad reply + an error message appended to the conversation.

import { parseReply, normalizeDecision } from "./parseReply.js";

function parseAndValidate(raw, validate) {
  const parsed = raw ? parseReply(raw) : null;
  const normalized = parsed ? normalizeDecision(parsed) : null;
  if (!normalized) {
    return { ok: false, error: "could not parse a JSON object from the model reply" };
  }
  return validate(normalized);
}

// Tracks what every model call in one decision cost and returned. A thrown
// error can still carry usage (a refusal costs tokens), so it counts too.
function makeLedger() {
  return { usages: [], costUsd: 0, servedModel: null, fellBack: false, generationIds: [], servedBy: null, stopReason: null, upstreamCostUsd: null };
}

function recordReply(ledger, reply) {
  if (reply.usage) ledger.usages.push(reply.usage);
  ledger.costUsd += Number(reply.costUsd) || 0;
  ledger.servedModel = reply.servedModel ?? null;
  if (reply.fellBack) ledger.fellBack = true;
  // For checking a call afterwards (only some services report these).
  if (reply.generationId) ledger.generationIds.push(reply.generationId);
  if (reply.servedBy) ledger.servedBy = reply.servedBy;
  if (reply.serviceTier) ledger.serviceTier = reply.serviceTier;
  if (reply.stopReason) ledger.stopReason = reply.stopReason;
  if (typeof reply.upstreamCostUsd === "number") ledger.upstreamCostUsd = (ledger.upstreamCostUsd ?? 0) + reply.upstreamCostUsd;
}

function recordError(ledger, e) {
  if (e?.usage) ledger.usages.push(e.usage);
  ledger.costUsd += Number(e?.costUsd) || 0;
}

function sumUsage(usages) {
  const total = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  for (const u of usages) {
    total.inputTokens += u.inputTokens ?? 0;
    total.outputTokens += u.outputTokens ?? 0;
    total.cacheReadTokens += u.cacheReadTokens ?? 0;
    total.cacheWriteTokens += u.cacheWriteTokens ?? 0;
    // Only some endpoints report these; they are added in only when they do.
    if (u.reasoningTokens !== undefined) total.reasoningTokens = (total.reasoningTokens ?? 0) + u.reasoningTokens;
    if (u.totalTokens !== undefined) total.totalTokens = (total.totalTokens ?? 0) + u.totalTokens;
  }
  return total;
}

// Extra keys merged into every return value. `error` is the thrown error that
// ended the decision, if any; success paths pass none.
function ledgerFacts(ledger, error = null) {
  return {
    usage: ledger.usages.length ? sumUsage(ledger.usages) : null,
    costUsd: ledger.costUsd,
    servedModel: ledger.servedModel,
    fellBack: ledger.fellBack,
    refusal: error?.name === "RefusalError" ? error.refusal ?? null : null,
    retryAfterMs: error?.retryAfterMs ?? null,
    transient: error?.transient ?? null,
    // What went wrong when the request itself failed: network, timeout, server, rate_limit, credit, auth, bad_request.
    errorKind: error ? error.kind ?? null : null,
    errorStatus: error ? error.status ?? null : null,
    generationIds: ledger.generationIds,
    servedBy: ledger.servedBy,
    serviceTier: ledger.serviceTier ?? null,
    stopReason: ledger.stopReason,
    upstreamCostUsd: ledger.upstreamCostUsd,
  };
}

// history: this agent's own earlier turns, oldest first, as alternating
// { role: "user" | "assistant", content } messages starting with "user". The
// model API keeps nothing between calls, so the caller resends them every time.
// stub: called for a decision when the model fails (request error, or no valid reply after the retry).
// Without one (null), a failure returns decision: null and brain: "none": the caller decides what to do,
// and nothing is invented in the model's name.
export async function decideWithFallback({ client, system, user, history = [], validate, stub = null, maxTokens = 600, schema = null }) {
  const messages = [
    { role: "system", content: system },
    ...history,
    { role: "user", content: user },
  ];
  const ledger = makeLedger();

  let first;
  try {
    first = await client.complete(messages, { maxTokens, schema });
  } catch (e) {
    recordError(ledger, e);
    const stubDecision = stub ? await stub() : null;
    return {
      decision: stubDecision,
      brain: stub ? "stub" : "none",
      model: null,
      attemptedModel: client?.model ?? null,
      error: e.message,
      raw: null,
      rawRetry: null,
      attempts: 1,
      latencyMs: null,
      reasoning: null,
      ...ledgerFacts(ledger, e),
    };
  }
  recordReply(ledger, first);

  const raw = first.content;
  const reasoning = first.reasoning;
  const latencyMs = first.latencyMs;

  const firstResult = parseAndValidate(raw, validate);
  if (firstResult.ok) {
    return {
      decision: firstResult.value,
      brain: "llm",
      model: client?.model ?? null,
      attemptedModel: null,
      error: null,
      raw,
      rawRetry: null,
      attempts: 1,
      latencyMs,
      reasoning,
      ...ledgerFacts(ledger),
    };
  }

  // Exactly one retry, with the bad reply + the validation error appended.
  const retryMessages = [
    ...messages,
    { role: "assistant", content: raw },
    {
      role: "user",
      content: `Your last reply was not valid JSON for the schema. Reply with JSON only — one object, no prose, no code fences. Error: ${firstResult.error}`,
    },
  ];

  let second;
  try {
    second = await client.complete(retryMessages, { maxTokens, schema });
  } catch (e) {
    recordError(ledger, e);
    const stubDecision = stub ? await stub() : null;
    return {
      decision: stubDecision,
      brain: stub ? "stub" : "none",
      model: null,
      attemptedModel: client?.model ?? null,
      error: e.message,
      raw,
      rawRetry: null,
      attempts: 2,
      latencyMs,
      reasoning,
      ...ledgerFacts(ledger, e),
    };
  }
  recordReply(ledger, second);

  const rawRetry = second.content;
  const reasoningRetry = second.reasoning ?? reasoning;
  // Total wall time across both calls, so the decision log doesn't under-report retries.
  const totalLatencyMs = (latencyMs ?? 0) + (second.latencyMs ?? 0);

  const secondResult = parseAndValidate(rawRetry, validate);
  if (secondResult.ok) {
    return {
      decision: secondResult.value,
      brain: "llm",
      model: client?.model ?? null,
      attemptedModel: null,
      error: null,
      raw,
      rawRetry,
      attempts: 2,
      latencyMs: totalLatencyMs,
      reasoning: reasoningRetry,
      ...ledgerFacts(ledger),
    };
  }

  const stubDecision = stub ? await stub() : null;
  return {
    decision: stubDecision,
    brain: stub ? "stub" : "none",
    model: null,
    attemptedModel: client?.model ?? null,
    error: secondResult.error,
    raw,
    rawRetry,
    attempts: 2,
    latencyMs: totalLatencyMs,
    reasoning: reasoningRetry,
    ...ledgerFacts(ledger),
  };
}
