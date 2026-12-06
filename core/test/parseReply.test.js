import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseReply, normalizeDecision } from "../parseReply.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixtures = fs
  .readFileSync(path.join(__dirname, "fixtures", "bad_replies.jsonl"), "utf8")
  .trim()
  .split("\n")
  .map((l) => JSON.parse(l));

test(`fixtures file is non-empty (${fixtures.length} entries)`, () => {
  assert.ok(fixtures.length > 0);
});

for (const fixture of fixtures) {
  const label = fixture.line !== null && fixture.line !== undefined ? `log line ${fixture.line}` : fixture.note || "handwritten";
  test(`fixture (${label}) parses to a usable decision`, () => {
    const parsed = parseReply(fixture.raw);
    assert.ok(parsed, "parseReply should not return null");
    const normalized = normalizeDecision(parsed);
    assert.equal(typeof normalized.goal, "string", "goal must be a string");
    assert.equal(typeof normalized.reason, "string", "reason must be a string");
    assert.ok(!normalized.reason.trim().startsWith("{"), "reason must be plain text, not JSON");
    // normalizeDecision only guarantees "null"/"none"/"" -> null; it never
    // invents a `say` key that recovery dropped entirely (that default to
    // null is validateMinecraftDecision's job, covered in bot/test/schema.test.js).
    assert.ok(
      normalized.say === null || normalized.say === undefined || typeof normalized.say === "string",
      "say must be a string, null, or absent"
    );
    assert.notEqual(normalized.say, "null");

    // Hand-written fixtures pin down the exact recovered values, so a fix
    // that merely satisfies the loose shape checks above (e.g. by keeping
    // only the outer object and losing the real data) is still caught.
    // buildActions are only compared when non-empty here: an absent/"none"
    // list normalizes to undefined/null at this stage and to [] only in
    // validateMinecraftDecision (covered in bot/test/schema.test.js).
    if (fixture.expect) {
      for (const key of Object.keys(fixture.expect)) {
        if (key === "buildActions" && fixture.expect[key].length === 0) continue;
        assert.deepEqual(normalized[key], fixture.expect[key], `expected ${label} field "${key}" to match`);
      }
    }
  });
}

// Shape checks alone would pass a recovery that picked the wrong object or a
// wrong goal, so the real log replies are also pinned to the goal visible in
// their own raw text.
test("fixtures: every real log reply recovers the goal written in its raw text", () => {
  for (const f of fixtures.filter((x) => typeof x.line === "number")) {
    const rawGoal = f.raw.match(/"goal"\s*:\s*"([^"]*)"/)?.[1];
    assert.ok(rawGoal, `log line ${f.line}: no goal in raw`);
    assert.equal(normalizeDecision(parseReply(f.raw)).goal, rawGoal, `log line ${f.line}`);
  }
});

test("fixtures: no duplicate raw replies, log entries carry a line number", () => {
  assert.equal(new Set(fixtures.map((f) => f.raw)).size, fixtures.length);
  const fromLog = fixtures.filter((f) => typeof f.line === "number");
  assert.ok(fromLog.length >= 100, "expected the real decisions.jsonl failures to be included");
  assert.ok(fixtures.some((f) => f.source === "handwritten"));
});

test("fixtures: every real failure category from the log is represented", () => {
  const log = fixtures.filter((f) => typeof f.line === "number").map((f) => f.raw);
  const notJson = (r) => {
    try {
      JSON.parse(r);
      return false;
    } catch {
      return true;
    }
  };
  assert.ok(log.every(notJson), "log fixtures are replies that failed strict JSON.parse");
  const stripStrings = (r) => r.replace(/"(?:[^"\\]|\\.)*"/g, '""');
  assert.ok(log.some((r) => /\/\//.test(stripStrings(r))), "// comments inside the JSON");
  assert.ok(log.some((r) => /"say":\s*"(null)?"/.test(r)), "say: \"null\" / \"\" placeholder");
  assert.ok(log.some((r) => !/[}\]]\s*$/.test(r.trimEnd()) || !r.trimEnd().endsWith("}")), "truncated replies");
  assert.ok(log.some((r) => /"reason":\s*"[^"\n]*"\s*\n\s*"say"/.test(r)), "missing comma between properties");
});

test("parseReply: returns null for non-string input", () => {
  assert.equal(parseReply(null), null);
  assert.equal(parseReply(undefined), null);
  assert.equal(parseReply(""), null);
});

test("parseReply: returns null when there is no JSON object at all", () => {
  assert.equal(parseReply("I don't know what to do."), null);
});

test("parseReply: strips <think> blocks before looking for JSON", () => {
  const out = parseReply('<think>Let me think about this.</think>\n{"goal": "wander", "reason": "ok"}');
  assert.deepEqual(out, { goal: "wander", reason: "ok" });
});

test("parseReply: apostrophes inside double-quoted strings are preserved exactly", () => {
  const out = parseReply(`{"goal": "chat", "reason": "I don't know, but I'll try.", "say": "Let's go!"}`);
  assert.equal(out.reason, "I don't know, but I'll try.");
  assert.equal(out.say, "Let's go!");
});

test("normalizeDecision: converts string null/none/empty say to null", () => {
  assert.equal(normalizeDecision({ goal: "wander", reason: "r", say: "null" }).say, null);
  assert.equal(normalizeDecision({ goal: "wander", reason: "r", say: "None" }).say, null);
  assert.equal(normalizeDecision({ goal: "wander", reason: "r", say: "" }).say, null);
  assert.equal(normalizeDecision({ goal: "wander", reason: "r", say: "hello" }).say, "hello");
});

test("normalizeDecision: recovers from a double-encoded reason and fills missing outer fields", () => {
  const inner = { goal: "build", reason: "Building a tower.", say: "Building time!" };
  const outer = { goal: null, reason: JSON.stringify(inner), say: null };
  const out = normalizeDecision(outer);
  assert.equal(out.goal, "build");
  assert.equal(out.reason, "Building a tower.");
  assert.equal(out.say, "Building time!");
});

test("normalizeDecision: caps recursion depth at 3 and still yields a plain-text reason", () => {
  let inner = { goal: "wander", reason: "base reason", say: null };
  for (let i = 0; i < 5; i++) {
    inner = { goal: "wander", reason: JSON.stringify(inner), say: null };
  }
  const out = normalizeDecision(inner);
  assert.equal(typeof out.reason, "string");
  assert.ok(!out.reason.trim().startsWith("{"));
});

// --- repairTruncated: drop the incomplete trailing element, never keep a
// corrupted partial value --------------------------------------------------

test("parseReply: a buildActions entry truncated mid-string is dropped entirely, not kept with a corrupted block name", () => {
  const raw = '{"goal":"build","reason":"r","buildActions":[{"x":1,"y":64,"z":3,"block":"cobble';
  const out = parseReply(raw);
  assert.ok(out, "parseReply should not return null");
  assert.equal(out.goal, "build");
  assert.equal(out.reason, "r");
  // The single incomplete entry must be gone entirely (no "cobble" block
  // that doesn't exist, and no entry missing its block at all).
  assert.ok(!Array.isArray(out.buildActions) || out.buildActions.length === 0);
});

test("parseReply: drops only the truncated trailing buildActions entry, keeping every complete one intact", () => {
  const raw =
    '{"goal":"build","reason":"r","buildActions":[' +
    '{"x":1,"y":64,"z":1,"block":"oak_log"},' +
    '{"x":1,"y":64,"z":2,"block":"oak_log"},' +
    '{"x":1,"y":64,"z":3,"block":"oak';
  const out = parseReply(raw);
  assert.ok(out);
  assert.deepEqual(out.buildActions, [
    { x: 1, y: 64, z: 1, block: "oak_log" },
    { x: 1, y: 64, z: 2, block: "oak_log" },
  ]);
});

test("parseReply: closes a dangling top-level reason string cut off mid-sentence", () => {
  const raw = '{"goal":"wander","reason":"I am thinking about what to do next and I';
  const out = parseReply(raw);
  assert.ok(out);
  assert.equal(out.goal, "wander");
  assert.equal(typeof out.reason, "string");
  assert.ok(out.reason.startsWith("I am thinking about what to do next and I"));
});

test("parseReply: a lone '{' with nothing else is unrecoverable and returns null", () => {
  assert.equal(parseReply("{"), null);
});

// --- Finding 2: a fence inside a JSON string must not eclipse the real
// outer object, even when the outer object needs cleanup (trailing comma)
// ---------------------------------------------------------------------------

test("parseReply: a fenced double-encoded reason survives even with a trailing comma in the outer object", () => {
  const out = parseReply(
    '{"goal": "wander", "reason": "```json\\n{\\"goal\\": \\"mine\\", \\"reason\\": \\"Ore seam spotted to the east.\\", \\"say\\": null}\\n```", "say": null,}'
  );
  assert.ok(out, "parseReply should not return null");
  assert.equal(out.goal, "wander");
  const normalized = normalizeDecision(out);
  assert.equal(normalized.goal, "wander");
  assert.equal(normalized.reason, "Ore seam spotted to the east.");
});

// --- Finding 3: parseReply must return object | null, never a bare number/
// array/string, and must recover from double-JSON-encoding -----------------

test("parseReply: returns null for a bare JSON number", () => {
  assert.equal(parseReply("42"), null);
});

test("parseReply: returns null for a bare JSON array", () => {
  assert.equal(parseReply("[1]"), null);
});

test("parseReply: recovers a decision from a reply that is itself a JSON-encoded string (double encoding)", () => {
  const decision = { goal: "mine", reason: "r" };
  const doubleEncoded = JSON.stringify(JSON.stringify(decision));
  assert.deepEqual(parseReply(doubleEncoded), decision);
});

// --- Finding 4: braces/fences inside prose or reasoning text must not be
// mistaken for the real object, and must never collapse to {} ---------------

test("parseReply: skips an unrelated brace in prose and finds the real JSON object afterward", () => {
  const out = parseReply('I will place it at {x: 1}. {"goal":"mine","reason":"ok"}');
  assert.deepEqual(out, { goal: "mine", reason: "ok" });
});

test("parseReply: a lone </think> with no opening tag is stripped, not mistaken for content", () => {
  const out = parseReply('musing about the plan\n</think>\n{"goal":"wander","reason":"ok"}');
  assert.deepEqual(out, { goal: "wander", reason: "ok" });
});

test("parseReply: an unclosed <think> block (with braces inside it) does not prevent finding the real object", () => {
  const out = parseReply('<think> reasoning with {something} unclosed {"goal":"wander","reason":"ok"}');
  assert.deepEqual(out, { goal: "wander", reason: "ok" });
});

test("normalizeDecision: a plain reason that merely contains a brace (e.g. \"{base}\") is never wiped to empty", () => {
  const decision = { goal: "chat", reason: '"Fort" is my {base} name', say: null };
  const out = normalizeDecision(decision);
  assert.equal(out.reason, '"Fort" is my {base} name');
});

// --- Finding 5: single-quote conversion must never corrupt an escaped
// apostrophe, even when the text has no double quotes at all ---------------

test("parseReply: an escaped apostrophe inside a single-quoted value is preserved, not corrupted", () => {
  const out = parseReply("{'goal': 'chat', 'reason': 'I don\\'t know', 'say': null}");
  assert.ok(out);
  assert.equal(out.reason, "I don't know");
});

// --- Finding 6 (minor): nested JSON directly as a real object (not a
// string) in `reason`, and `thought` getting updated after unwrapping ------

test("normalizeDecision: unwraps a reason that is a real nested object (not a JSON string)", () => {
  const decision = { goal: null, reason: { goal: "farm", reason: "inner" }, say: null };
  const out = normalizeDecision(decision);
  assert.equal(out.goal, "farm");
  assert.equal(out.reason, "inner");
});

test("normalizeDecision: double-encoded JSON unwrapped from `thought` also updates `thought` itself", () => {
  const inner = { goal: "build", reason: "Building a tower.", say: "Building time!" };
  const decision = { goal: null, say: null, thought: JSON.stringify(inner) };
  const out = normalizeDecision(decision);
  assert.equal(out.goal, "build");
  assert.equal(out.reason, "Building a tower.");
  assert.equal(out.thought, "Building a tower.");
});

// --- truncation at an element boundary must keep every complete entry ------

test("parseReply: truncation right after a complete buildActions entry keeps all complete entries", () => {
  const head = '{"goal":"build","reason":"r","say":null,"buildActions":[{"x":1,"y":2,"z":3,"block":"a"},{"x":1,"y":2,"z":4,"block":"b"}';
  const expected = [
    { x: 1, y: 2, z: 3, block: "a" },
    { x: 1, y: 2, z: 4, block: "b" },
  ];
  for (const tail of ["", ",", ",\n    ", ',{"x":1,"y":2,"z":5,"block":"c"', ',{"x":1,"y":2,"z":']) {
    const out = parseReply(head + tail);
    assert.ok(out, `null for tail ${JSON.stringify(tail)}`);
    assert.deepEqual(out.buildActions, expected, `tail ${JSON.stringify(tail)}`);
    assert.equal(out.reason, "r");
  }
});

test("parseReply: truncation never keeps a partial entry (missing sibling fields)", () => {
  const out = parseReply('{"goal":"build","reason":"r","buildActions":[{"x":1,"y":2');
  assert.ok(out);
  assert.ok(!out.buildActions || out.buildActions.length === 0);
});

test("parseReply: prefers an object with goal AND reason over an earlier goal-only object in prose", () => {
  const out = parseReply('Options: {"goal":"mine"} or better {"goal":"farm","reason":"x"}');
  assert.deepEqual(out, { goal: "farm", reason: "x" });
});

test("parseReply: nothing is corrupted by apostrophes in prose around the JSON", () => {
  const out = parseReply(`Here's what I'd do: {"goal":"chat","reason":"It's fine","say":"Let's go"} - that's it.`);
  assert.deepEqual(out, { goal: "chat", reason: "It's fine", say: "Let's go" });
});

test("normalizeDecision: buildActions placeholder strings become null", () => {
  assert.equal(normalizeDecision({ goal: "wander", reason: "r", buildActions: "none" }).buildActions, null);
  assert.equal(normalizeDecision({ goal: "wander", reason: "r", buildActions: "null" }).buildActions, null);
  assert.deepEqual(normalizeDecision({ goal: "wander", reason: "r", buildActions: [] }).buildActions, []);
});

// --- review fixes -----------------------------------------------------------

test("parseReply: a fence that is not the JSON does not hide the real object", () => {
  const want = { goal: "mine", reason: "x" };
  assert.deepEqual(parseReply('Example:\n```\nnot json\n```\nAnswer:\n```json\n{"goal":"mine","reason":"x"}\n```'), want);
  assert.deepEqual(parseReply('```bash\nls\n```\n{"goal":"mine","reason":"x"}'), want);
  assert.deepEqual(parseReply('```\n{"note": 1}\n```\nFinal: {"goal":"mine","reason":"x"}'), want);
});

test("parseReply: truncation inside a string escape keeps the reason", () => {
  assert.equal(parseReply('{"goal":"chat","reason":"He said \\').reason, "He said ");
  assert.equal(parseReply('{"goal":"chat","reason":"He said \\"hi\\').reason, 'He said "hi');
  assert.equal(parseReply('{"goal":"chat","reason":"Smile \\u26').reason, "Smile ");
  assert.equal(parseReply('{"goal":"chat","reason":"Smile \\u263').reason, "Smile ");
  // an escaped backslash is complete: nothing to trim
  assert.equal(parseReply('{"goal":"chat","reason":"C:\\\\').reason, "C:\\");
  assert.equal(parseReply('{"goal":"chat","reason":"C:\\\\u12').reason, "C:\\u12");
});

test("normalizeDecision: an outer say/goal/buildActions of \"null\" or \"none\" does not block the inner value", () => {
  const inner = { goal: "build", reason: "r", say: "Hello", buildActions: [{ x: 1, y: 2, z: 3, block: "stone" }] };
  const out = normalizeDecision({ goal: "None", reason: JSON.stringify(inner), say: "null", buildActions: "none" });
  assert.equal(out.goal, "build");
  assert.equal(out.say, "Hello");
  assert.deepEqual(out.buildActions, inner.buildActions);
  assert.equal(out.reason, "r");
});

test("parseReply: after an unclosed <think> the final decision beats a draft inside it", () => {
  const out = parseReply('<think>draft {"goal":"farm","reason":"draft"} ... final: {"goal":"mine","reason":"final"}');
  assert.deepEqual(out, { goal: "mine", reason: "final" });
});

test("parseReply: with a closed <think> the first decision still wins", () => {
  const out = parseReply('<think>hmm</think>{"goal":"farm","reason":"a"} or {"goal":"mine","reason":"b"}');
  assert.deepEqual(out, { goal: "farm", reason: "a" });
});

test("parseReply: unclosed <think>, last decision wins but nested objects are not mistaken for later decisions", () => {
  const out = parseReply('<think>x {"goal":"farm","reason":{"goal":"mine","reason":"nested"}}');
  assert.equal(out.goal, "farm");
});
