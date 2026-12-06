import fs from "node:fs/promises";
import path from "node:path";
import { PATHS, validateAgentId } from "./config.js";

/**
 * Asynchronously reads the confidential mission context directives for an agent.
 * Safely handles 0-byte blank files, returning an empty string with isBlank: true without throwing.
 *
 * @param {string} agentId - e.g. "Agent_1"
 * @param {Object} [options={}] - Optional settings
 * @param {string} [options.baseDir] - Override mission contexts directory
 * @param {boolean} [options.throwIfMissing=false] - Throw if file does not exist
 * @returns {Promise<{ agentName: string, content: string, isBlank: boolean, exists: boolean, filePath: string }>}
 */
export async function readMissionContext(agentId, options = {}) {
  validateAgentId(agentId);

  const dir = options.baseDir || PATHS.missionContexts;
  const filePath = path.join(dir, `${agentId}.md`);

  try {
    const rawContent = await fs.readFile(filePath, "utf8");
    const isBlank = rawContent.trim().length === 0;

    return {
      agentName: agentId,
      content: rawContent,
      isBlank,
      exists: true,
      filePath
    };
  } catch (err) {
    if (err.code === "ENOENT") {
      if (options.throwIfMissing) {
        throw new Error(`Mission context file not found for agent: ${agentId} (${filePath})`);
      }
      return {
        agentName: agentId,
        content: "",
        isBlank: true,
        exists: false,
        filePath
      };
    }
    throw err;
  }
}
