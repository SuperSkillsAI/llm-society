import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSpendTracker } from "../spend.js";

const TEN_AM_UTC = Date.UTC(2026, 9, 13, 10);

function clock(start) {
  const c = { t: start };
  c.now = () => c.t;
  c.advance = (ms) => { c.t += ms; };
  return c;
}

test("spend: accumulates totals and per-agent amounts", () => {
  const s = createSpendTracker({ limitUsdPerDay: 10, now: () => TEN_AM_UTC });
  s.add("Tom", 0.25);
  s.add("Tom", 0.75);
  s.add("Hannah", 0.5);
  const snap = s.snapshot();
  assert.equal(s.todayUsd(), 1.5);
  assert.equal(snap.perAgent.Tom, 1);
  assert.equal(snap.perAgent.Hannah, 0.5);
  assert.equal(snap.decisions, 3);
  assert.equal(snap.day, "2026-10-13");
});

test("spend: exceeded is true exactly at the limit", () => {
  const s = createSpendTracker({ limitUsdPerDay: 1, now: () => TEN_AM_UTC });
  s.add("A", 0.99);
  assert.equal(s.exceeded(), false);
  s.add("A", 0.01);
  assert.equal(s.exceeded(), true);
});

test("spend: remainingUsd is never negative", () => {
  const s = createSpendTracker({ limitUsdPerDay: 1, now: () => TEN_AM_UTC });
  assert.equal(s.remainingUsd(), 1);
  s.add("A", 3);
  assert.equal(s.remainingUsd(), 0);
  assert.equal(s.snapshot().remainingUsd, 0);
});

test("spend: totals reset when the UTC day changes", () => {
  const c = clock(Date.UTC(2026, 9, 13, 23, 0));
  const s = createSpendTracker({ limitUsdPerDay: 1, now: c.now });
  s.add("A", 2);
  assert.equal(s.exceeded(), true);
  c.advance(2 * 60 * 60 * 1000); // 01:00 UTC the next day
  assert.equal(s.todayUsd(), 0);
  assert.equal(s.exceeded(), false);
  assert.equal(s.snapshot().day, "2026-10-14");
  assert.deepEqual(s.snapshot().perAgent, {});
});

test("spend: add ignores NaN, negative, infinite and non-number costs", () => {
  const s = createSpendTracker({ limitUsdPerDay: 10, now: () => TEN_AM_UTC });
  s.add("A", NaN);
  s.add("A", -1);
  s.add("A", Infinity);
  s.add("A", "0.5");
  s.add("A", undefined);
  assert.equal(s.todayUsd(), 0);
  assert.equal(s.snapshot().decisions, 0);
});

test("spend: setLimit ignores bad values and applies good ones immediately", () => {
  const s = createSpendTracker({ limitUsdPerDay: 10, now: () => TEN_AM_UTC });
  s.add("A", 5);
  for (const bad of [0, -2, NaN, "7", null]) s.setLimit(bad);
  assert.equal(s.limit(), 10);
  assert.equal(s.exceeded(), false);
  s.setLimit(4);
  assert.equal(s.limit(), 4);
  assert.equal(s.exceeded(), true);
  assert.equal(s.remainingUsd(), 0);
});

test("spend: msUntilReset at 10:00 UTC is 14 hours", () => {
  const s = createSpendTracker({ limitUsdPerDay: 10, now: () => TEN_AM_UTC });
  assert.equal(s.msUntilReset(), 14 * 60 * 60 * 1000);
});

test("spend: save then load in a new tracker restores today's totals", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spend-test-"));
  try {
    const file = path.join(dir, "spend.json");
    const a = createSpendTracker({ limitUsdPerDay: 10, now: () => TEN_AM_UTC, file });
    a.add("Tom", 0.4);
    a.add("Hannah", 0.1);
    assert.equal(a.save(), true);

    const b = createSpendTracker({ limitUsdPerDay: 10, now: () => TEN_AM_UTC, file });
    assert.equal(b.load(), true);
    assert.equal(b.todayUsd(), 0.5);
    assert.equal(b.snapshot().perAgent.Tom, 0.4);
    assert.equal(b.snapshot().decisions, 2);
    // No temp file is left behind after the rename.
    assert.deepEqual(fs.readdirSync(dir).sort(), ["spend.json"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("spend: load of a stale (previous day) file returns false and stays at zero", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spend-test-"));
  try {
    const file = path.join(dir, "spend.json");
    const yesterday = createSpendTracker({ limitUsdPerDay: 10, now: () => TEN_AM_UTC - 24 * 60 * 60 * 1000, file });
    yesterday.add("Tom", 3);
    yesterday.save();

    const today = createSpendTracker({ limitUsdPerDay: 10, now: () => TEN_AM_UTC, file });
    assert.equal(today.load(), false);
    assert.equal(today.todayUsd(), 0);
    assert.equal(today.exceeded(), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("spend: load of a corrupt or missing file returns false and never throws", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spend-test-"));
  try {
    const garbage = path.join(dir, "garbage.json");
    fs.writeFileSync(garbage, "{not json");
    const s = createSpendTracker({ limitUsdPerDay: 10, now: () => TEN_AM_UTC, file: garbage });
    assert.equal(s.load(), false);
    assert.equal(s.todayUsd(), 0);

    const missing = createSpendTracker({ limitUsdPerDay: 10, now: () => TEN_AM_UTC, file: path.join(dir, "nope.json") });
    assert.equal(missing.load(), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("spend: save and load without a file are no-ops that return false", () => {
  const s = createSpendTracker({ limitUsdPerDay: 10, now: () => TEN_AM_UTC });
  s.add("A", 1);
  assert.equal(s.save(), false);
  assert.equal(s.load(), false);
  assert.equal(s.todayUsd(), 1);
});
