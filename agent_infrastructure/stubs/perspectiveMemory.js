import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { createReadStream } from "node:fs";
import { PATHS, DEFAULT_VECTOR_CONFIG, validateAgentId } from "./config.js";
import { isVectorIndexEnabled, searchVectorIndexStub, indexPerspectiveMemoryStub } from "./vectorIndex.js";

/**
 * Asynchronously records a first-person subjective memory entry to Layer B.
 * Serialized strictly as a single-line JSONL entry.
 *
 * @param {string} agentId - e.g. "Agent_1"
 * @param {Object} memoryEntry - Subjective first-person memory record
 * @param {Object} [options={}] - Optional configuration
 * @param {string} [options.baseDir] - Override perspective memories directory
 * @param {Object} [options.vectorConfig=DEFAULT_VECTOR_CONFIG] - Vector index config
 * @returns {Promise<{ success: boolean, memoryId: string, agentId: string, filePath: string, bytesWritten: number }>}
 */
export async function recordPerspectiveMemory(agentId, memoryEntry, options = {}) {
  validateAgentId(agentId);

  if (!memoryEntry || typeof memoryEntry !== "object") {
    throw new TypeError("Perspective memory entry must be a non-null object.");
  }

  const dir = options.baseDir || PATHS.perspectiveMemories;
  const filePath = path.join(dir, `${agentId}.jsonl`);

  const memoryId =
    memoryEntry.memory_id ||
    memoryEntry.memoryId ||
    `mem_${agentId.toLowerCase()}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  // Boundary check: Warn if observed entities exceed sensory horizon (> 20 blocks)
  const observed = memoryEntry.observed_entities || memoryEntry.observedEntities || [];
  for (const entity of observed) {
    const dist = entity.distance_blocks ?? entity.distance;
    if (typeof dist === "number" && dist > 20.0) {
      console.warn(
        `[PerspectiveMemory Boundary Warning] Entity "${entity.name}" distance ${dist} exceeds sensory horizon (<= 20 blocks) for ${agentId}.`
      );
    }
  }

  const record = {
    memory_id: memoryId,
    timestamp: memoryEntry.timestamp || new Date().toISOString(),
    tick: memoryEntry.tick ?? 0,
    agent: memoryEntry.agent || agentId,
    ...memoryEntry
  };

  const serializedLine = JSON.stringify(record) + "\n";
  const bytesWritten = Buffer.byteLength(serializedLine, "utf8");

  await fs.appendFile(filePath, serializedLine, "utf8");

  // Call optional vector index stub (disabled by default)
  const vectorConfig = options.vectorConfig || DEFAULT_VECTOR_CONFIG;
  await indexPerspectiveMemoryStub(agentId, record, vectorConfig);

  return {
    success: true,
    memoryId,
    agentId,
    filePath,
    bytesWritten
  };
}

/**
 * Asynchronously queries first-person perspective memories for an agent.
 * If the vector index is disabled (default), performs lexical, tag, and recency search.
 *
 * @param {string} agentId - e.g. "Agent_1"
 * @param {Object} [queryOptions={}] - Query options
 * @param {string} [queryOptions.text] - Search query or keyword
 * @param {string} [queryOptions.keyword] - Alternative alias for text search
 * @param {"recency"|"tag"|"exact"|"semantic"} [queryOptions.mode="recency"] - Retrieval mode
 * @param {string[]|string} [queryOptions.tags] - Filter by memory tags
 * @param {string} [queryOptions.type] - Filter by memory type or event_type
 * @param {string} [queryOptions.involvedAgent] - Filter by interacting peer agent
 * @param {number} [queryOptions.minImportance] - Minimum importance threshold
 * @param {number} [queryOptions.limit=10] - Max results to return
 * @param {Object} [vectorConfig=DEFAULT_VECTOR_CONFIG] - Vector configuration
 * @param {Object} [options={}] - Additional settings { baseDir }
 * @returns {Promise<Array<Object>>} Matching perspective memory entries
 */
export async function queryPerspectiveMemory(
  agentId,
  queryOptions = {},
  vectorConfig = DEFAULT_VECTOR_CONFIG,
  options = {}
) {
  validateAgentId(agentId);

  const dir = options.baseDir || PATHS.perspectiveMemories;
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

  // If vector indexing is enabled and mode is semantic, query vector index stub
  if (isVectorIndexEnabled(vectorConfig) && queryOptions.mode === "semantic") {
    const vectorResult = await searchVectorIndexStub(agentId, queryOptions.text || "", queryOptions, vectorConfig);
    return vectorResult.matches || [];
  }

  // Read all records from the JSONL file
  const allRecords = [];
  const fileStream = createReadStream(filePath, { encoding: "utf8" });
  const rl = readline.createInterface({
    input: fileStream,
    crlfDelay: Infinity
  });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      allRecords.push(JSON.parse(trimmed));
    } catch {
      // Skip corrupted lines
      continue;
    }
  }

  if (allRecords.length === 0) {
    return [];
  }

  const queryText = (queryOptions.text || queryOptions.keyword || "").trim().toLowerCase();
  const targetTags = Array.isArray(queryOptions.tags)
    ? queryOptions.tags.map(t => t.toLowerCase())
    : (typeof queryOptions.tags === "string" ? [queryOptions.tags.toLowerCase()] : null);
  const involved = (queryOptions.involvedAgent || "").toLowerCase();

  let filtered = allRecords.filter(rec => {
    // Filter by importance
    if (queryOptions.minImportance !== undefined) {
      const imp = rec.importance ?? rec.importance_score ?? 0;
      if (imp < queryOptions.minImportance) return false;
    }

    // Filter by type
    if (queryOptions.type) {
      const recType = rec.type || (rec.witnessed_events?.[0]?.event_type);
      if (recType !== queryOptions.type) return false;
    }

    // Filter by involved agent
    if (involved) {
      const hasEntity = (rec.observed_entities || rec.observedEntities || []).some(
        e => e.name?.toLowerCase() === involved
      );
      const hasDialogue = (rec.dialogue || rec.witnessedDialogue || []).some(
        d => d.speaker?.toLowerCase() === involved
      );
      const hasActor = (rec.witnessed_events || []).some(
        w => w.actor?.toLowerCase() === involved
      );
      if (!hasEntity && !hasDialogue && !hasActor) return false;
    }

    // Filter by tags
    if (targetTags && targetTags.length > 0) {
      const recTags = (rec.tags || []).map(t => String(t).toLowerCase());
      const hasTag = targetTags.some(t => recTags.includes(t));
      if (!hasTag) return false;
    }

    // Filter by query text / keyword
    if (queryText) {
      const searchable = [
        rec.summary,
        rec.details,
        rec.first_person_observation?.visual_focus,
        rec.first_person_observation?.environmental_context,
        rec.internal_reflection?.thoughts,
        rec.internal_reflection?.active_goal,
        ...(rec.witnessed_events || []).map(w => w.description),
        ...(rec.dialogue || []).map(d => d.utterance)
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();

      if (!searchable.includes(queryText)) return false;
    }

    return true;
  });

  // Sorting based on mode
  const mode = queryOptions.mode || "recency";
  if (mode === "recency" || mode === "semantic") {
    filtered.sort((a, b) => {
      const timeA = a.tick ?? (a.timestamp ? new Date(a.timestamp).getTime() : 0);
      const timeB = b.tick ?? (b.timestamp ? new Date(b.timestamp).getTime() : 0);
      return timeB - timeA; // newest first
    });
  }

  // Decorate with retrieval metadata
  const results = filtered.map(rec => ({
    ...rec,
    _retrieval: {
      mode,
      vectorFallback: !isVectorIndexEnabled(vectorConfig)
    }
  }));

  const limit = queryOptions.limit || 10;
  return results.slice(0, limit);
}
