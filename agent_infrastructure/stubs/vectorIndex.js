import { DEFAULT_VECTOR_CONFIG, validateAgentId } from "./config.js";

export { DEFAULT_VECTOR_CONFIG };

/**
 * Checks whether the vector index configuration has semantic search enabled.
 *
 * @param {Object} [config=DEFAULT_VECTOR_CONFIG]
 * @returns {boolean} True only if config is non-null and config.enabled === true
 */
export function isVectorIndexEnabled(config = DEFAULT_VECTOR_CONFIG) {
  return Boolean(config && config.enabled === true);
}

/**
 * Creates a mock or stub instance of the vector index store.
 *
 * @param {Object} [customConfig={}]
 * @returns {Object} Simulated vector store instance
 */
export function createVectorIndexStub(customConfig = {}) {
  const mergedConfig = { ...DEFAULT_VECTOR_CONFIG, ...customConfig };
  return {
    config: Object.freeze(mergedConfig),
    status: isVectorIndexEnabled(mergedConfig) ? "initialized" : "disabled",
    size: 0
  };
}

/**
 * Asynchronous stub to index a perspective memory entry into a vector store.
 * When enabled: false (default), gracefully returns skipped status with ZERO external network or API calls.
 *
 * @param {string} agentId - Agent identifier (e.g. "Agent_1")
 * @param {Object} memoryEntry - Perspective memory object
 * @param {Object} [config=DEFAULT_VECTOR_CONFIG] - Vector configuration
 * @returns {Promise<{ status: string, reason?: string, agentId: string, memoryId: string|null, indexed: boolean }>}
 */
export async function indexPerspectiveMemoryStub(
  agentId,
  memoryEntry,
  config = DEFAULT_VECTOR_CONFIG
) {
  validateAgentId(agentId);

  const memoryId = memoryEntry?.memory_id || memoryEntry?.memoryId || null;

  if (!isVectorIndexEnabled(config)) {
    return {
      status: "skipped",
      reason: "vector_index_disabled",
      agentId,
      memoryId,
      indexed: false
    };
  }

  // Placeholder for future vector backend integration
  return {
    status: "indexed",
    agentId,
    memoryId,
    indexed: true
  };
}

/**
 * Asynchronous stub to search the vector index for semantically similar memories.
 * When enabled: false (default), immediately returns graceful disabled status with fallbackUsed: true.
 *
 * @param {string} agentId - Agent identifier
 * @param {string} queryText - Semantic query string
 * @param {Object} [queryOptions={}] - Search options (e.g. limit, minScore)
 * @param {Object} [config=DEFAULT_VECTOR_CONFIG] - Vector configuration
 * @returns {Promise<{ status: string, matches: Array<any>, fallbackUsed: boolean, reason?: string }>}
 */
export async function searchVectorIndexStub(
  agentId,
  queryText,
  queryOptions = {},
  config = DEFAULT_VECTOR_CONFIG
) {
  validateAgentId(agentId);

  if (!isVectorIndexEnabled(config)) {
    return {
      status: "disabled",
      matches: [],
      fallbackUsed: true,
      reason: "vector_index_disabled_by_default"
    };
  }

  // Placeholder for future vector backend integration
  return {
    status: "success",
    matches: [],
    fallbackUsed: false
  };
}

/**
 * Query helper providing a unified query interface for vector search.
 * When enabled: false (default), returns graceful disabled status.
 *
 * @param {string} agentId - Agent identifier
 * @param {string} queryText - Search text
 * @param {Object} [options={}] - Query options
 * @param {Object} [config=DEFAULT_VECTOR_CONFIG] - Vector configuration
 * @returns {Promise<{ enabled: boolean, results: Array<any>, message: string }>}
 */
export async function queryVectorIndex(
  agentId,
  queryText,
  options = {},
  config = DEFAULT_VECTOR_CONFIG
) {
  validateAgentId(agentId);

  if (!isVectorIndexEnabled(config)) {
    return {
      enabled: false,
      results: [],
      message: "Vector index is disabled by configuration"
    };
  }

  const searchResult = await searchVectorIndexStub(agentId, queryText, options, config);
  return {
    enabled: true,
    results: searchResult.matches || [],
    message: "Vector search completed"
  };
}
