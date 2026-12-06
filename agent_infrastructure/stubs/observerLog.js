import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { createReadStream } from "node:fs";
import { PATHS, validateAgentId } from "./config.js";

/**
 * Asynchronously appends a telemetry record to an agent's Layer A observer log.
 * The record is serialized strictly as a single-line JSONL entry.
 *
 * @param {string} agentId - e.g. "Agent_1"
 * @param {Object} entry - Ground-truth telemetry record
 * @param {Object} [options={}] - Optional configuration
 * @param {string} [options.baseDir] - Override observer logs directory
 * @returns {Promise<{ success: boolean, agentId: string, filePath: string, bytesWritten: number }>}
 */
export async function appendObserverLog(agentId, entry, options = {}) {
  validateAgentId(agentId);

  if (!entry || typeof entry !== "object") {
    throw new TypeError("Observer log entry must be a non-null object.");
  }

  const dir = options.baseDir || PATHS.observerLogs;
  const filePath = path.join(dir, `${agentId}.jsonl`);

  // Ensure mandatory contextual fields exist if omitted
  const record = {
    timestamp: entry.timestamp || new Date().toISOString(),
    epoch_ms: entry.epoch_ms || Date.now(),
    agent: entry.agent || agentId,
    ...entry
  };

  // Serialize to single-line JSON followed by a newline
  const serializedLine = JSON.stringify(record) + "\n";
  const bytesWritten = Buffer.byteLength(serializedLine, "utf8");

  await fs.appendFile(filePath, serializedLine, "utf8");

  return {
    success: true,
    agentId,
    filePath,
    bytesWritten
  };
}

/**
 * Asynchronously reads and filters Layer A observer log entries for an agent.
 * Handles empty files and non-existent files cleanly, returning an empty array [].
 *
 * @param {string} agentId - e.g. "Agent_1"
 * @param {Object} [filterOptions={}] - Filtering and pagination options
 * @param {number} [filterOptions.limit] - Max records to return
 * @param {number} [filterOptions.offset=0] - Number of records to skip
 * @param {boolean} [filterOptions.reverse=false] - Return newest records first
 * @param {number} [filterOptions.sinceTick] - Simulation tick >= sinceTick
 * @param {number} [filterOptions.untilTick] - Simulation tick <= untilTick
 * @param {string|number} [filterOptions.sinceTimestamp] - ISO string or epoch ms
 * @param {string|number} [filterOptions.untilTimestamp] - ISO string or epoch ms
 * @param {string[]} [filterOptions.goals] - Filter by goals (e.g. ["build", "farm"])
 * @param {string} [filterOptions.hasToolCall] - Filter by tool call name
 * @param {string} [filterOptions.searchTerm] - Substring search across prompt/completion/thought
 * @param {Object} [options={}] - Optional configuration
 * @param {string} [options.baseDir] - Override observer logs directory
 * @returns {Promise<Array<Object>>} Filtered array of observer log records
 */
export async function readObserverLog(agentId, filterOptions = {}, options = {}) {
  validateAgentId(agentId);

  const dir = options.baseDir || PATHS.observerLogs;
  const filePath = path.join(dir, `${agentId}.jsonl`);

  // Check if file exists
  try {
    const stat = await fs.stat(filePath);
    if (stat.size === 0) {
      return [];
    }
  } catch (err) {
    if (err.code === "ENOENT") {
      return [];
    }
    throw err;
  }

  const entries = [];
  const fileStream = createReadStream(filePath, { encoding: "utf8" });
  const rl = readline.createInterface({
    input: fileStream,
    crlfDelay: Infinity
  });

  const sinceTime = filterOptions.sinceTimestamp
    ? new Date(filterOptions.sinceTimestamp).getTime()
    : null;
  const untilTime = filterOptions.untilTimestamp
    ? new Date(filterOptions.untilTimestamp).getTime()
    : null;
  const searchLower = filterOptions.searchTerm
    ? filterOptions.searchTerm.toLowerCase()
    : null;

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // Gracefully ignore corrupt lines
      continue;
    }

    // Filter by tick
    if (filterOptions.sinceTick !== undefined && parsed.tick !== undefined && parsed.tick < filterOptions.sinceTick) {
      continue;
    }
    if (filterOptions.untilTick !== undefined && parsed.tick !== undefined && parsed.tick > filterOptions.untilTick) {
      continue;
    }

    // Filter by timestamp
    const recordTime = parsed.epoch_ms || (parsed.timestamp ? new Date(parsed.timestamp).getTime() : null);
    if (sinceTime !== null && recordTime !== null && recordTime < sinceTime) {
      continue;
    }
    if (untilTime !== null && recordTime !== null && recordTime > untilTime) {
      continue;
    }

    // Filter by goal
    if (Array.isArray(filterOptions.goals) && filterOptions.goals.length > 0) {
      const activeGoal = parsed.parsed_decision?.goal || parsed.goal;
      if (!filterOptions.goals.includes(activeGoal)) {
        continue;
      }
    }

    // Filter by tool call
    if (filterOptions.hasToolCall) {
      const toolCalls = parsed.tool_calls || [];
      const hasTool = toolCalls.some(tc => tc.tool === filterOptions.hasToolCall);
      if (!hasTool) continue;
    }

    // Filter by search term
    if (searchLower) {
      const corpus = [
        parsed.prompt,
        parsed.model_completion,
        parsed.chain_of_thought,
        parsed.parsed_decision?.reason,
        parsed.chat?.outgoing
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();

      if (!corpus.includes(searchLower)) {
        continue;
      }
    }

    entries.push(parsed);
  }

  // Reverse if requested
  if (filterOptions.reverse) {
    entries.reverse();
  }

  // Pagination (offset & limit)
  const offset = filterOptions.offset || 0;
  if (filterOptions.limit !== undefined) {
    return entries.slice(offset, offset + filterOptions.limit);
  }

  return offset > 0 ? entries.slice(offset) : entries;
}
