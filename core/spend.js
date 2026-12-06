// Daily spend tracker for paid model calls. The "day" is the UTC date, so the
// cap resets at 00:00 UTC no matter where the machine is. Nothing here calls
// a network; the caller decides what to do when `exceeded()` is true.

import fs from "node:fs";
import path from "node:path";

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LIMIT_USD = 40;

function isUsd(v) {
  return typeof v === "number" && Number.isFinite(v) && v > 0;
}

function dayOf(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function freshState(day) {
  return { day, totalUsd: 0, perAgent: {}, decisions: 0 };
}

export function createSpendTracker({ limitUsdPerDay = DEFAULT_LIMIT_USD, now = Date.now, file = null } = {}) {
  let limit = isUsd(limitUsdPerDay) ? limitUsdPerDay : DEFAULT_LIMIT_USD;
  let state = freshState(dayOf(now()));

  // Resets totals when the UTC date has changed since the last call.
  function rollIfNeeded() {
    const today = dayOf(now());
    if (state.day !== today) state = freshState(today);
  }

  return {
    add(agent, costUsd) {
      if (typeof costUsd !== "number" || !Number.isFinite(costUsd) || costUsd < 0) return;
      rollIfNeeded();
      const key = String(agent);
      state.totalUsd += costUsd;
      state.perAgent[key] = (Object.hasOwn(state.perAgent, key) ? state.perAgent[key] : 0) + costUsd;
      state.decisions += 1;
    },

    todayUsd() {
      rollIfNeeded();
      return state.totalUsd;
    },

    remainingUsd() {
      rollIfNeeded();
      return Math.max(0, limit - state.totalUsd);
    },

    exceeded() {
      rollIfNeeded();
      return state.totalUsd >= limit;
    },

    setLimit(usd) {
      if (isUsd(usd)) limit = usd;
    },

    limit() {
      return limit;
    },

    snapshot() {
      rollIfNeeded();
      return {
        day: state.day,
        totalUsd: state.totalUsd,
        limitUsd: limit,
        remainingUsd: Math.max(0, limit - state.totalUsd),
        exceeded: state.totalUsd >= limit,
        perAgent: { ...state.perAgent },
        decisions: state.decisions,
      };
    },

    // Milliseconds until the next 00:00 UTC (a full day exactly at midnight).
    msUntilReset() {
      const t = now();
      return DAY_MS - (((t % DAY_MS) + DAY_MS) % DAY_MS);
    },

    // Writes the spend state to `file` via a temp file + rename, so a crash
    // mid-write never leaves a half-written file. Returns false instead of
    // throwing: a disk error must not stop the simulation loop.
    save() {
      if (!file) return false;
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
        fs.renameSync(tmp, file);
        return true;
      } catch {
        return false;
      }
    },

    // Restores totals only when the saved file is from today (UTC). Missing,
    // corrupt or stale files return false and leave the tracker unchanged.
    load() {
      if (!file) return false;
      try {
        const data = JSON.parse(fs.readFileSync(file, "utf8"));
        if (!data || typeof data !== "object" || data.day !== dayOf(now())) return false;
        const totalUsd = Number(data.totalUsd);
        if (!Number.isFinite(totalUsd) || totalUsd < 0) return false;

        const perAgent = {};
        if (data.perAgent && typeof data.perAgent === "object") {
          for (const [agent, usd] of Object.entries(data.perAgent)) {
            if (typeof usd === "number" && Number.isFinite(usd) && usd >= 0) perAgent[agent] = usd;
          }
        }
        const decisions = Number.isInteger(data.decisions) && data.decisions >= 0 ? data.decisions : 0;

        state = { day: data.day, totalUsd, perAgent, decisions };
        return true;
      } catch {
        return false;
      }
    },
  };
}
