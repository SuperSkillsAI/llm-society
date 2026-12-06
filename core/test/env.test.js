import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadEnv, loadModelConfig } from "../env.js";

// Helper: run fn with a temp .env file, cleaning up the file and any env vars
// it may have set afterward. Never touches the real SIM/.env.
function withTempEnvFile(contents, varsToClean, fn) {
  const file = path.join(os.tmpdir(), `env-test-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.env`);
  fs.writeFileSync(file, contents);
  const saved = {};
  for (const k of varsToClean) saved[k] = process.env[k];
  try {
    fn(file);
  } finally {
    fs.rmSync(file, { force: true });
    for (const k of varsToClean) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

test("loadModelConfig: throws naming both missing vars", () => {
  let threw = false;
  try {
    loadModelConfig({});
  } catch (e) {
    threw = true;
    assert.match(e.message, /MODEL_HOST/);
    assert.match(e.message, /MODEL_NAME/);
  }
  assert.equal(threw, true);
});

test("loadModelConfig: throws naming only MODEL_HOST when MODEL_NAME is set", () => {
  try {
    loadModelConfig({ MODEL_NAME: "foo" });
    assert.fail("should have thrown");
  } catch (e) {
    assert.match(e.message, /MODEL_HOST/);
    assert.doesNotMatch(e.message, /MODEL_NAME/);
  }
});

test("loadModelConfig: throws naming only MODEL_NAME when MODEL_HOST is set", () => {
  try {
    loadModelConfig({ MODEL_HOST: "http://localhost:1234/v1" });
    assert.fail("should have thrown");
  } catch (e) {
    assert.match(e.message, /MODEL_NAME/);
    assert.doesNotMatch(e.message, /MODEL_HOST\b/);
  }
});

test("loadModelConfig: adds a scheme when missing", () => {
  const cfg = loadModelConfig({ MODEL_HOST: "192.168.1.50:8888/v1", MODEL_NAME: "m" });
  assert.equal(cfg.host, "http://192.168.1.50:8888/v1");
});

test("loadModelConfig: keeps an existing scheme", () => {
  const cfg = loadModelConfig({ MODEL_HOST: "https://example.com/v1", MODEL_NAME: "m" });
  assert.equal(cfg.host, "https://example.com/v1");
});

test("loadModelConfig: strips a trailing slash", () => {
  const cfg = loadModelConfig({ MODEL_HOST: "http://127.0.0.1:11434/v1/", MODEL_NAME: "m" });
  assert.equal(cfg.host, "http://127.0.0.1:11434/v1");
});

test("loadModelConfig: defaults timeoutMs to 60000", () => {
  const cfg = loadModelConfig({ MODEL_HOST: "http://127.0.0.1:11434/v1", MODEL_NAME: "m" });
  assert.equal(cfg.timeoutMs, 60000);
});

test("loadModelConfig: accepts a custom positive integer timeout", () => {
  const cfg = loadModelConfig({ MODEL_HOST: "http://127.0.0.1:11434/v1", MODEL_NAME: "m", MODEL_TIMEOUT_MS: "5000" });
  assert.equal(cfg.timeoutMs, 5000);
});

test("loadModelConfig: throws on a non-positive-integer timeout", () => {
  for (const bad of ["0", "-5", "abc", "3.5"]) {
    assert.throws(
      () =>
        loadModelConfig({ MODEL_HOST: "http://127.0.0.1:11434/v1", MODEL_NAME: "m", MODEL_TIMEOUT_MS: bad }),
      /MODEL_TIMEOUT_MS/
    );
  }
});

test("loadModelConfig: empty apiKey when MODEL_API_KEY is unset", () => {
  const cfg = loadModelConfig({ MODEL_HOST: "http://127.0.0.1:11434/v1", MODEL_NAME: "m" });
  assert.equal(cfg.apiKey, "");
});

test("loadEnv: missing file is a no-op (does not throw, sets nothing)", () => {
  const file = path.join(os.tmpdir(), `env-test-missing-${process.pid}-${Date.now()}.env`);
  assert.equal(fs.existsSync(file), false);
  assert.doesNotThrow(() => loadEnv(file));
});

test("loadEnv: loads vars from the file that aren't already set", () => {
  withTempEnvFile("UNSET_TEST_VAR_XYZ=from_file\n", ["UNSET_TEST_VAR_XYZ"], (file) => {
    delete process.env.UNSET_TEST_VAR_XYZ;
    loadEnv(file);
    assert.equal(process.env.UNSET_TEST_VAR_XYZ, "from_file");
  });
});

test("loadEnv: a var already set in process.env (shell) wins over the .env file value", () => {
  withTempEnvFile("SHELL_WINS_TEST_VAR=from_file\n", ["SHELL_WINS_TEST_VAR"], (file) => {
    process.env.SHELL_WINS_TEST_VAR = "from_shell";
    loadEnv(file);
    assert.equal(process.env.SHELL_WINS_TEST_VAR, "from_shell");
  });
});

test("loadModelConfig: the API key never appears in any thrown error message", () => {
  const SECRET = "sk-super-secret-value-12345";
  // Missing-vars path (host+name both absent).
  try {
    loadModelConfig({ MODEL_API_KEY: SECRET, MODEL_TIMEOUT_MS: "not-a-number" });
    assert.fail("should have thrown");
  } catch (e) {
    assert.doesNotMatch(e.message, new RegExp(SECRET));
  }
  try {
    loadModelConfig({ MODEL_API_KEY: SECRET });
    assert.fail("should have thrown");
  } catch (e) {
    assert.doesNotMatch(e.message, new RegExp(SECRET));
  }
  // Bad-timeout path, with host+name present and a key set, so the timeout
  // check (not the missing-vars check) is what actually throws here.
  try {
    loadModelConfig({ MODEL_HOST: "http://h", MODEL_NAME: "m", MODEL_API_KEY: SECRET, MODEL_TIMEOUT_MS: "abc" });
    assert.fail("should have thrown");
  } catch (e) {
    assert.match(e.message, /MODEL_TIMEOUT_MS/);
    assert.doesNotMatch(e.message, new RegExp(SECRET));
  }
});

// --- MODEL_PROVIDER=anthropic and the new settings (added 2026-10-13) ---

const ANTHROPIC_BASE = { MODEL_PROVIDER: "anthropic", MODEL_NAME: "claude-sonnet-5-5", ANTHROPIC_API_KEY: "sk-test-SECRET" };

test("loadModelConfig: anthropic happy path uses defaults (effort low, spend limit 40)", () => {
  const cfg = loadModelConfig({ ...ANTHROPIC_BASE });
  assert.equal(cfg.provider, "anthropic");
  assert.equal(cfg.host, null);
  assert.equal(cfg.name, "claude-sonnet-5-5");
  assert.equal(cfg.apiKey, "sk-test-SECRET");
  assert.equal(cfg.effort, "low");
  assert.equal(cfg.spendLimitUsdPerDay, 40);
  assert.equal(cfg.timeoutMs, 60000);
});

test("loadModelConfig: anthropic provider name is case-insensitive", () => {
  const cfg = loadModelConfig({ ...ANTHROPIC_BASE, MODEL_PROVIDER: " Anthropic " });
  assert.equal(cfg.provider, "anthropic");
});

test("loadModelConfig: anthropic missing ANTHROPIC_API_KEY names the variable", () => {
  const env = { MODEL_PROVIDER: "anthropic", MODEL_NAME: "claude-sonnet-5-5" };
  assert.throws(() => loadModelConfig(env), /ANTHROPIC_API_KEY/);
  assert.throws(() => loadModelConfig(env), (e) => !/MODEL_NAME/.test(e.message));
});

test("loadModelConfig: anthropic missing MODEL_NAME throws", () => {
  assert.throws(
    () => loadModelConfig({ MODEL_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "sk-test-SECRET" }),
    /MODEL_NAME/
  );
});

test("loadModelConfig: anthropic does not require MODEL_HOST", () => {
  assert.doesNotThrow(() => loadModelConfig({ ...ANTHROPIC_BASE }));
});

test("loadModelConfig: unknown MODEL_PROVIDER throws the exact message", () => {
  assert.throws(
    () => loadModelConfig({ MODEL_PROVIDER: "foo", MODEL_HOST: "http://h", MODEL_NAME: "m" }),
    { message: 'MODEL_PROVIDER must be "openai" or "anthropic".' }
  );
});

test("loadModelConfig: bad MODEL_EFFORT throws the exact message", () => {
  assert.throws(
    () => loadModelConfig({ ...ANTHROPIC_BASE, MODEL_EFFORT: "turbo" }),
    { message: "MODEL_EFFORT must be one of: none, low, medium, high, xhigh, max." }
  );
});

test("loadModelConfig: MODEL_EFFORT accepts every documented level", () => {
  for (const level of ["low", "medium", "high", "xhigh", "max"]) {
    assert.equal(loadModelConfig({ ...ANTHROPIC_BASE, MODEL_EFFORT: level }).effort, level);
  }
});

test("loadModelConfig: bad SPEND_LIMIT_USD_PER_DAY throws the exact message", () => {
  for (const bad of ["0", "-3", "abc"]) {
    assert.throws(
      () => loadModelConfig({ ...ANTHROPIC_BASE, SPEND_LIMIT_USD_PER_DAY: bad }),
      { message: "SPEND_LIMIT_USD_PER_DAY must be a positive number." }
    );
  }
});

test("loadModelConfig: custom SPEND_LIMIT_USD_PER_DAY and MODEL_EFFORT pass through", () => {
  const cfg = loadModelConfig({ ...ANTHROPIC_BASE, SPEND_LIMIT_USD_PER_DAY: "25", MODEL_EFFORT: "medium" });
  assert.equal(cfg.spendLimitUsdPerDay, 25);
  assert.equal(cfg.effort, "medium");
});

test("loadModelConfig: openai default still requires MODEL_HOST and reports effort null", () => {
  assert.throws(() => loadModelConfig({ MODEL_NAME: "m" }), /MODEL_HOST/);
  const cfg = loadModelConfig({ MODEL_HOST: "http://127.0.0.1:11434/v1", MODEL_NAME: "m" });
  assert.equal(cfg.provider, "openai");
  assert.equal(cfg.effort, null);
  assert.equal(cfg.spendLimitUsdPerDay, 40);
});

test("loadModelConfig: the Anthropic API key never appears in a thrown message", () => {
  const cases = [
    { ...ANTHROPIC_BASE, MODEL_NAME: "", MODEL_EFFORT: "turbo" },
    { ...ANTHROPIC_BASE, MODEL_TIMEOUT_MS: "abc" },
    { ...ANTHROPIC_BASE, SPEND_LIMIT_USD_PER_DAY: "nope" },
    { ...ANTHROPIC_BASE, MODEL_EFFORT: "turbo" },
    { MODEL_PROVIDER: "bogus", ANTHROPIC_API_KEY: "sk-test-SECRET" },
  ];
  for (const env of cases) {
    try {
      loadModelConfig(env);
      assert.fail("should have thrown");
    } catch (e) {
      assert.equal(e.message.includes("SECRET"), false, e.message);
    }
  }
});

test("loadModelConfig: an OpenRouter host is detected and gets an effort (default low)", () => {
  const base = { MODEL_HOST: "https://openrouter.ai/api/v1", MODEL_NAME: "anthropic/claude-sonnet-5.5", MODEL_API_KEY: "sk-or-x" };
  const cfg = loadModelConfig(base);
  assert.equal(cfg.provider, "openai");
  assert.equal(cfg.openrouter, true);
  assert.equal(cfg.effort, "low");
  assert.equal(cfg.host, "https://openrouter.ai/api/v1");
  assert.equal(loadModelConfig({ ...base, MODEL_EFFORT: "medium" }).effort, "medium");
  assert.throws(() => loadModelConfig({ ...base, MODEL_EFFORT: "turbo" }), /MODEL_EFFORT/);
  assert.equal(loadModelConfig({ MODEL_HOST: "http://notopenrouter.ai.example/v1", MODEL_NAME: "m" }).openrouter, false);
});

test("loadModelConfig: the NVIDIA host is detected and gets an effort", () => {
  const cfg = loadModelConfig({ MODEL_HOST: "https://integrate.api.nvidia.com/v1", MODEL_NAME: "z-ai/glm-5.3", MODEL_API_KEY: "nvapi-x", MODEL_EFFORT: "max" });
  assert.equal(cfg.nvidia, true);
  assert.equal(cfg.openrouter, false);
  assert.equal(cfg.effort, "max");
});
