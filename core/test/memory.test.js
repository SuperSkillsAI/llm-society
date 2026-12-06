import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAgentMemory, estimateTokens } from "../memory.js";

// Fresh temp dirs per test file run so tests never touch the real
// agent_infrastructure/{perspective_memories,observer_logs} directories.
function tempDirs() {
  const base = path.join(
    os.tmpdir(),
    `memory-test-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  const perspectiveDir = path.join(base, "perspective_memories");
  const observerDir = path.join(base, "observer_logs");
  fs.mkdirSync(perspectiveDir, { recursive: true });
  fs.mkdirSync(observerDir, { recursive: true });
  return { base, perspectiveDir, observerDir };
}

function cleanup(base) {
  fs.rmSync(base, { recursive: true, force: true });
}

test("estimateTokens: ceil(chars/4), 0 for empty", () => {
  assert.equal(estimateTokens(""), 0);
  assert.equal(estimateTokens(null), 0);
  assert.equal(estimateTokens("abcd"), 1);
  assert.equal(estimateTokens("abcde"), 2);
});

test("recall after restart: a new instance on the same dirs sees earlier memories", async () => {
  const { base, perspectiveDir, observerDir } = tempDirs();
  try {
    const memA1 = createAgentMemory({ agentId: "Agent_1", perspectiveDir, observerDir });
    await memA1.remember({ type: "decision", summary: "I decided to farm because it was morning." });

    // "Restart": brand-new instance, same on-disk dirs, no shared in-memory state.
    const memA2 = createAgentMemory({ agentId: "Agent_1", perspectiveDir, observerDir });
    const recalled = await memA2.recall({});
    assert.match(recalled, /I decided to farm because it was morning\./);
  } finally {
    cleanup(base);
  }
});

test("recall is per-agent: Agent_2 never sees Agent_1's memories", async () => {
  const { base, perspectiveDir, observerDir } = tempDirs();
  try {
    const memA = createAgentMemory({ agentId: "Agent_1", perspectiveDir, observerDir });
    const memB = createAgentMemory({ agentId: "Agent_2", perspectiveDir, observerDir });

    await memA.remember({ type: "decision", summary: "I am Agent_1's secret plan to build a tower." });
    await memB.remember({ type: "decision", summary: "I am Agent_2 doing something unrelated." });

    const recalledB = await memB.recall({});
    assert.doesNotMatch(recalledB, /secret plan to build a tower/);
    assert.match(recalledB, /unrelated/);
  } finally {
    cleanup(base);
  }
});

test("observer log is never visible through recall, for any agent", async () => {
  const { base, perspectiveDir, observerDir } = tempDirs();
  try {
    const mem = createAgentMemory({ agentId: "Agent_1", perspectiveDir, observerDir });
    const other = createAgentMemory({ agentId: "Agent_2", perspectiveDir, observerDir });

    const secretToken = `OBSERVER_ONLY_${Math.random().toString(36).slice(2)}`;
    await mem.observe({ rawPrompt: secretToken, rawResponse: "whatever the model said" });
    await mem.remember({ type: "decision", summary: "I decided to wander." });

    const recalledSelf = await mem.recall({ query: secretToken });
    const recalledOther = await other.recall({ query: secretToken });
    assert.doesNotMatch(recalledSelf, new RegExp(secretToken));
    assert.doesNotMatch(recalledOther, new RegExp(secretToken));

    // Sanity: the observer log file actually got the token (it's write-only,
    // not unwritten).
    const observerFile = path.join(observerDir, "Agent_1.jsonl");
    const raw = fs.readFileSync(observerFile, "utf8");
    assert.match(raw, new RegExp(secretToken));
  } finally {
    cleanup(base);
  }
});

test("recall respects maxTokens: a tiny budget yields a short (or empty) block", async () => {
  const { base, perspectiveDir, observerDir } = tempDirs();
  try {
    const mem = createAgentMemory({ agentId: "Agent_1", perspectiveDir, observerDir });
    for (let i = 0; i < 20; i++) {
      await mem.remember({
        type: "decision",
        summary: `I decided to do task number ${i} for a fairly long and descriptive reason that takes up real space.`,
      });
    }

    const big = await mem.recall({ maxTokens: 800 });
    const tiny = await mem.recall({ maxTokens: 10 });

    assert.ok(estimateTokens(tiny) <= 10, `tiny recall exceeded budget: ${estimateTokens(tiny)} tokens`);
    assert.ok(estimateTokens(big) <= 800);
    assert.ok(estimateTokens(tiny) <= estimateTokens(big));
  } finally {
    cleanup(base);
  }
});

test("recall: a keyword-relevant old memory beats newer irrelevant ones under a tight budget", async () => {
  const { base, perspectiveDir, observerDir } = tempDirs();
  try {
    const mem = createAgentMemory({ agentId: "Agent_1", perspectiveDir, observerDir });

    // Old, relevant memory (written first -> oldest).
    await mem.remember({
      type: "heard",
      summary: "Agent_2 said the hidden treasure is buried under the old oak tree.",
      tags: ["Agent_2", "treasure"],
    });

    // Many newer, irrelevant memories that would otherwise fill the recency window.
    for (let i = 0; i < 15; i++) {
      await mem.remember({
        type: "decision",
        summary: `I wandered around for a while doing nothing in particular, iteration ${i}.`,
      });
    }

    const recalled = await mem.recall({ query: "treasure oak tree", maxTokens: 40 });
    assert.match(recalled, /hidden treasure/);
  } finally {
    cleanup(base);
  }
});

test("recall: no memories -> empty string; no query -> still returns recent memories", async () => {
  const { base, perspectiveDir, observerDir } = tempDirs();
  try {
    const mem = createAgentMemory({ agentId: "Agent_1", perspectiveDir, observerDir });
    assert.equal(await mem.recall({}), "");

    await mem.remember({ type: "decision", summary: "I decided to mine for a while." });
    const recalled = await mem.recall({});
    assert.match(recalled, /I decided to mine for a while\./);
  } finally {
    cleanup(base);
  }
});

test("concurrent remember() calls never interleave JSONL lines", async () => {
  const { base, perspectiveDir, observerDir } = tempDirs();
  try {
    const mem = createAgentMemory({ agentId: "Agent_1", perspectiveDir, observerDir });

    const N = 40;
    await Promise.all(
      Array.from({ length: N }, (_, i) =>
        mem.remember({ type: "decision", summary: `concurrent memory number ${i}` })
      )
    );

    const file = path.join(perspectiveDir, "Agent_1.jsonl");
    const raw = fs.readFileSync(file, "utf8");
    const lines = raw.split("\n").filter((l) => l.length > 0);
    assert.equal(lines.length, N, "every write should have produced exactly one line");

    const summaries = new Set();
    for (const line of lines) {
      // Each line must parse on its own: interleaved writes would corrupt
      // this JSON and throw here.
      const obj = JSON.parse(line);
      assert.equal(typeof obj.summary, "string");
      summaries.add(obj.summary);
    }
    assert.equal(summaries.size, N, "every concurrent memory should be present exactly once");
  } finally {
    cleanup(base);
  }
});

test("recall orders oldest first even when only some entries carry a tick", async () => {
  const { base, perspectiveDir, observerDir } = tempDirs();
  try {
    const mem = createAgentMemory({ agentId: "Agent_1", perspectiveDir, observerDir });
    await mem.remember({ type: "decision", summary: "first", timestamp: "2026-01-01T00:00:01.000Z" });
    await mem.remember({ type: "decision", summary: "second", tick: 5, timestamp: "2026-01-01T00:00:02.000Z" });
    await mem.remember({ type: "decision", summary: "third", timestamp: "2026-01-01T00:00:03.000Z" });
    const lines = (await mem.recall({})).split("\n");
    assert.equal(lines.length, 3);
    assert.match(lines[0], /first$/);
    assert.match(lines[1], /second$/);
    assert.match(lines[2], /third$/);
    assert.match(lines[0], /^- \[2026-01-01T00:00:01\.000Z\] /);
  } finally {
    cleanup(base);
  }
});

test("agent ids: Agent_<n> beyond 10 work; path traversal is rejected and never writes outside", async () => {
  const { base, perspectiveDir, observerDir } = tempDirs();
  try {
    const mem11 = createAgentMemory({ agentId: "Agent_11", perspectiveDir, observerDir });
    await mem11.remember({ type: "decision", summary: "I am the eleventh agent." });
    assert.match(await mem11.recall({}), /eleventh agent/);

    const evil = createAgentMemory({ agentId: "Agent_1/../../escape", perspectiveDir, observerDir });
    const origError = console.error;
    console.error = () => {};
    try {
      await evil.remember({ type: "decision", summary: "nope" });
      await evil.observe({ x: 1 });
      assert.equal(await evil.recall({}), "");
    } finally {
      console.error = origError;
    }
    assert.equal(fs.existsSync(path.join(base, "escape.jsonl")), false);
    assert.equal(fs.existsSync(path.join(perspectiveDir, "..", "..", "escape.jsonl")), false);
  } finally {
    cleanup(base);
  }
});

test("query words match whole tokens: Agent_2 does not pull in Agent_20 memories", async () => {
  const { base, perspectiveDir, observerDir } = tempDirs();
  try {
    const mem = createAgentMemory({ agentId: "Agent_1", perspectiveDir, observerDir });
    await mem.remember({ type: "heard", summary: "Agent_20 said hello.", tags: ["Agent_20"] });
    for (let i = 0; i < 12; i++) await mem.remember({ type: "decision", summary: `I wandered, step ${i}.` });
    const recalled = await mem.recall({ query: "Agent_2", maxTokens: 800 });
    assert.doesNotMatch(recalled, /Agent_20/);
  } finally {
    cleanup(base);
  }
});

test("missing dirs are created on demand and I/O failures never throw", async () => {
  const { base } = tempDirs();
  try {
    const perspectiveDir = path.join(base, "nested", "p");
    const observerDir = path.join(base, "nested", "o");
    const mem = createAgentMemory({ agentId: "Agent_3", perspectiveDir, observerDir });
    await mem.remember({ type: "decision", summary: "I made the directory." });
    await mem.observe({ ok: true });
    assert.match(await mem.recall({}), /made the directory/);
    assert.ok(fs.existsSync(path.join(observerDir, "Agent_3.jsonl")));

    // A file where the directory should be: every call must swallow the error.
    const blocked = path.join(base, "blocked");
    fs.writeFileSync(blocked, "x");
    const bad = createAgentMemory({ agentId: "Agent_3", perspectiveDir: blocked, observerDir: blocked });
    const origError = console.error;
    console.error = () => {};
    try {
      await bad.remember({ type: "decision", summary: "x" });
      await bad.observe({ x: 1 });
      assert.equal(await bad.recall({}), "");
    } finally {
      console.error = origError;
    }
  } finally {
    cleanup(base);
  }
});

test("recent memories are not crowded out by many older query-matching ones", async () => {
  const { base, perspectiveDir, observerDir } = tempDirs();
  try {
    const mem = createAgentMemory({ agentId: "Agent_1", perspectiveDir, observerDir });
    for (let i = 0; i < 200; i++) {
      await mem.remember({
        type: "decision",
        summary: `I decided to farm because Agent_2 was near field ${i}.`,
        tags: ["Agent_2"],
      });
    }
    await mem.remember({ type: "heard", summary: 'Agent_5 said "the bridge is finished"' });
    await mem.remember({ type: "heard", summary: 'Agent_6 said "watch out for creepers"' });

    const out = await mem.recall({ query: "Agent_2 farm", maxTokens: 800 });
    assert.ok(estimateTokens(out) <= 800);
    assert.match(out, /creepers/, "newest memory must survive");
    assert.match(out, /bridge is finished/);
    assert.match(out, /farm because Agent_2/, "relevant older ones still fill the rest");
    const lines = out.split("\n");
    assert.match(lines[lines.length - 1], /creepers/, "still oldest first");
  } finally {
    cleanup(base);
  }
});

test("recall reads only the file tail: old history beyond the window is ignored, cost stays bounded", async () => {
  const { base, perspectiveDir, observerDir } = tempDirs();
  try {
    const file = path.join(perspectiveDir, "Agent_1.jsonl");
    // ~2.4 MB of old lines written directly (bigger than the 1 MB tail window).
    const filler = [];
    for (let i = 0; i < 12000; i++) {
      filler.push(
        JSON.stringify({
          memory_id: `old_${i}`,
          timestamp: "2026-01-01T00:00:00.000Z",
          summary: i === 0 ? "ANCIENTUNIQUE secret of the first day" : `old filler memory ${i} ${"x".repeat(150)}`,
        })
      );
    }
    fs.writeFileSync(file, filler.join("\n") + "\n");

    const mem = createAgentMemory({ agentId: "Agent_1", perspectiveDir, observerDir });
    await mem.remember({ type: "decision", summary: "I just arrived at the market." });
    const out = await mem.recall({ query: "ANCIENTUNIQUE", maxTokens: 800 });
    assert.match(out, /arrived at the market/);
    assert.doesNotMatch(out, /ANCIENTUNIQUE/, "records before the tail window are not read");
    assert.ok(estimateTokens(out) <= 800);
    // A cut-off first line of the window must never surface as garbage.
    for (const l of out.split("\n")) assert.match(l, /^- \[.+\] \S/);
  } finally {
    cleanup(base);
  }
});

test("write queue keeps issue order across separate instances for one agent", async () => {
  const { base, perspectiveDir, observerDir } = tempDirs();
  try {
    const a = createAgentMemory({ agentId: "Agent_1", perspectiveDir, observerDir });
    const b = createAgentMemory({ agentId: "Agent_1", perspectiveDir, observerDir });
    const N = 30;
    const pending = [];
    for (let i = 0; i < N; i++) {
      pending.push((i % 2 ? a : b).remember({ type: "decision", summary: `ordered ${i}` }));
    }
    await Promise.all(pending);
    const lines = fs
      .readFileSync(path.join(perspectiveDir, "Agent_1.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean);
    assert.equal(lines.length, N);
    lines.forEach((l, i) => assert.equal(JSON.parse(l).summary, `ordered ${i}`));
  } finally {
    cleanup(base);
  }
});

test("agent ids: real first names round-trip through remember and recall", async () => {
  const { base, perspectiveDir, observerDir } = tempDirs();
  try {
    const mem = createAgentMemory({ agentId: "Marcus", perspectiveDir, observerDir });
    await mem.remember({ type: "decision", summary: "I walked to the river to drink." });
    await mem.observe({ ok: true });
    assert.match(await mem.recall({}), /walked to the river/);
    assert.ok(fs.existsSync(path.join(perspectiveDir, "Marcus.jsonl")));
    assert.ok(fs.existsSync(path.join(observerDir, "Marcus.jsonl")));
  } finally {
    cleanup(base);
  }
});

test("agent id rules: safe names pass; traversal, bad characters and bad lengths are rejected", async () => {
  const { validateAgentId } = await import("../../agent_infrastructure/stubs/config.js");
  for (const ok of ["Marcus", "Agent_1", "Agent_11", "Elena-2", "A", "a".repeat(40)]) {
    assert.equal(validateAgentId(ok), ok);
  }
  for (const bad of ["../etc", "Agent_../../x", "a/b", "a.b", "a b", "", "_x", "1abc", "a".repeat(41), 42, null]) {
    assert.throws(() => validateAgentId(bad), TypeError, `expected rejection of ${JSON.stringify(bad)}`);
  }
});
