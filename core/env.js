// Env loading + model config for the LLM-society-sim core package.
// Minecraft-free: no mineflayer/prismarine imports allowed here.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// core/env.js -> core/ -> repo root
const REPO_ROOT = path.resolve(__dirname, "..");
const DEFAULT_ENV_FILE = path.join(REPO_ROOT, ".env");

// "none" turns thinking off (for models that answer fast without it).
const EFFORT_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"];

// Loads `.env` into process.env if it exists. No-op if it doesn't.
// Node's process.loadEnvFile() does not overwrite variables already present
// in process.env, so a value set by the shell always wins over the file.
export function loadEnv(file = DEFAULT_ENV_FILE) {
  if (fs.existsSync(file)) {
    process.loadEnvFile(file);
  }
}

// Reads the model config from env vars. MODEL_PROVIDER picks the client:
// "openai" (default, any OpenAI-compatible endpoint) or "anthropic" (Messages API).
// Throws a descriptive Error (never containing an API key) if required
// vars are missing or malformed.
export function loadModelConfig(env = process.env) {
  const provider = String(env.MODEL_PROVIDER || "openai").trim().toLowerCase();
  if (provider !== "openai" && provider !== "anthropic") {
    throw new Error('MODEL_PROVIDER must be "openai" or "anthropic".');
  }

  const spendLimitUsdPerDay = parseSpendLimit(env.SPEND_LIMIT_USD_PER_DAY);

  if (provider === "anthropic") {
    return loadAnthropicConfig(env, spendLimitUsdPerDay);
  }

  const missing = [];
  if (!env.MODEL_HOST || !String(env.MODEL_HOST).trim()) missing.push("MODEL_HOST");
  if (!env.MODEL_NAME || !String(env.MODEL_NAME).trim()) missing.push("MODEL_NAME");
  if (missing.length) {
    throw new Error(
      `Missing required env var(s): ${missing.join(", ")}. Set them in .env (see .env.example).`
    );
  }

  let host = String(env.MODEL_HOST).trim();
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(host)) {
    host = `http://${host}`;
  }
  host = host.replace(/\/+$/, "");

  const name = String(env.MODEL_NAME).trim();
  const timeoutMs = parseTimeout(env.MODEL_TIMEOUT_MS);
  const maxTokens = parseMaxTokens(env.MODEL_MAX_TOKENS);

  const apiKey = env.MODEL_API_KEY ? String(env.MODEL_API_KEY).trim() : "";

  // OpenRouter speaks the same protocol but also takes a reasoning effort and reports the cost.
  const openrouter = isOpenRouterHost(host) || String(env.MODEL_OPENROUTER ?? "").trim() === "1";   // the flag is for tests with a stand-in server
  // NVIDIA's free endpoints (integrate.api.nvidia.com): thinking is switched on through chat_template_kwargs.
  const nvidia = !openrouter && (isNvidiaHost(host) || String(env.MODEL_NVIDIA ?? "").trim() === "1");
  const effort = openrouter || nvidia ? parseEffort(env.MODEL_EFFORT) : null;

  return { provider: "openai", host, name, timeoutMs, maxTokens, apiKey, effort, spendLimitUsdPerDay, openrouter, nvidia };
}

export function isNvidiaHost(host) {
  try {
    return new URL(String(host)).hostname.toLowerCase() === "integrate.api.nvidia.com";
  } catch {
    return false;
  }
}

export function isOpenRouterHost(host) {
  try {
    const h = new URL(String(host)).hostname.toLowerCase();
    return h === "openrouter.ai" || h.endsWith(".openrouter.ai");
  } catch {
    return false;
  }
}

function parseEffort(raw) {
  let effort = "low";
  if (raw !== undefined && String(raw).trim() !== "") {
    effort = String(raw).trim().toLowerCase();
  }
  if (!EFFORT_LEVELS.includes(effort)) {
    throw new Error("MODEL_EFFORT must be one of: none, low, medium, high, xhigh, max.");
  }
  return effort;
}

function loadAnthropicConfig(env, spendLimitUsdPerDay) {
  const missing = [];
  if (!env.MODEL_NAME || !String(env.MODEL_NAME).trim()) missing.push("MODEL_NAME");
  if (!env.ANTHROPIC_API_KEY || !String(env.ANTHROPIC_API_KEY).trim()) missing.push("ANTHROPIC_API_KEY");
  if (missing.length) {
    throw new Error(
      `Missing required env var(s): ${missing.join(", ")}. Set them in .env (see .env.example).`
    );
  }

  const name = String(env.MODEL_NAME).trim();
  const timeoutMs = parseTimeout(env.MODEL_TIMEOUT_MS);
  const maxTokens = parseMaxTokens(env.MODEL_MAX_TOKENS);
  const apiKey = String(env.ANTHROPIC_API_KEY).trim();

  const effort = parseEffort(env.MODEL_EFFORT);

  return {
    provider: "anthropic",
    host: null,
    name,
    timeoutMs,
    maxTokens,
    apiKey,
    effort,
    spendLimitUsdPerDay,
  };
}

function parseTimeout(raw) {
  let timeoutMs = 60000;
  if (raw !== undefined && String(raw).trim() !== "") {
    const n = Number(raw);
    if (!Number.isInteger(n) || n <= 0) {
      throw new Error("MODEL_TIMEOUT_MS must be a positive integer (milliseconds).");
    }
    timeoutMs = n;
  }
  return timeoutMs;
}

// The ceiling on tokens per decision. On OpenRouter the reasoning ("thinking") budget is a
// fraction of this, so a small value leaves almost no room to think — hence a high default.
// Raise MODEL_MAX_TOKENS for longer thinking; the answer itself is tiny.
function parseMaxTokens(raw) {
  let maxTokens = 32000;
  if (raw !== undefined && String(raw).trim() !== "") {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1500) {
      throw new Error("MODEL_MAX_TOKENS must be an integer of at least 1500.");
    }
    maxTokens = n;
  }
  return maxTokens;
}

function parseSpendLimit(raw) {
  if (raw === undefined || String(raw).trim() === "") return 40;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error("SPEND_LIMIT_USD_PER_DAY must be a positive number.");
  }
  return n;
}
