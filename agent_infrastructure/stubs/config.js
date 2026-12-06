import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Base directory of the agent infrastructure package.
 */
export const BASE_DIR = path.resolve(__dirname, "..");

/**
 * Directory paths for all infrastructure components.
 */
export const PATHS = Object.freeze({
  base: BASE_DIR,
  observerLogs: path.join(BASE_DIR, "observer_logs"),
  perspectiveMemories: path.join(BASE_DIR, "perspective_memories"),
  missionContexts: path.join(BASE_DIR, "mission_contexts"),
  schemas: path.join(BASE_DIR, "schemas"),
  stubs: path.join(BASE_DIR, "stubs")
});

/**
 * Regex pattern for valid agent identifiers: a letter first, then letters,
 * digits, "_" or "-", at most 40 characters. Real first names (Marcus) and the
 * old Agent_N names both pass. Dots, slashes, spaces and a leading "_" or digit
 * are rejected, so an id can never escape its folder (e.g. "../etc").
 */
export const AGENT_NAME_REGEX = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;

/**
 * Validates that an agent identifier is a safe file-name-sized name.
 * Throws a descriptive TypeError if invalid.
 *
 * @param {string} agentId
 * @returns {string} The validated agentId
 */
export function validateAgentId(agentId) {
  if (typeof agentId !== "string" || !AGENT_NAME_REGEX.test(agentId)) {
    throw new TypeError(
      `Invalid agentId "${agentId}". Must start with a letter and contain only letters, digits, "_" or "-" (max 40 characters).`
    );
  }
  return agentId;
}

/**
 * Default configuration for the semantic search / vector index stub.
 * Explicitly disabled by default (enabled: false) with zero external dependencies.
 */
export const DEFAULT_VECTOR_CONFIG = Object.freeze({
  enabled: false,
  dimensions: 384,
  similarityMetric: "cosine",
  indexStoragePath: null,
  embeddingModel: "text-embedding-3-small",
  maxResults: 10,
  minSimilarityScore: 0.7
});
