// Re-exports from config
export {
  BASE_DIR,
  PATHS,
  AGENT_NAME_REGEX,
  validateAgentId,
  DEFAULT_VECTOR_CONFIG
} from "./config.js";

// Re-exports from observerLog
export { appendObserverLog, readObserverLog } from "./observerLog.js";

// Re-exports from perspectiveMemory
export { recordPerspectiveMemory, queryPerspectiveMemory } from "./perspectiveMemory.js";

// Re-exports from vectorIndex
export {
  isVectorIndexEnabled,
  createVectorIndexStub,
  indexPerspectiveMemoryStub,
  searchVectorIndexStub,
  queryVectorIndex
} from "./vectorIndex.js";

// Re-exports from missionContext
export { readMissionContext } from "./missionContext.js";

import {
  BASE_DIR,
  PATHS,
  AGENT_NAME_REGEX,
  validateAgentId,
  DEFAULT_VECTOR_CONFIG
} from "./config.js";
import { appendObserverLog, readObserverLog } from "./observerLog.js";
import { recordPerspectiveMemory, queryPerspectiveMemory } from "./perspectiveMemory.js";
import {
  isVectorIndexEnabled,
  createVectorIndexStub,
  indexPerspectiveMemoryStub,
  searchVectorIndexStub,
  queryVectorIndex
} from "./vectorIndex.js";
import { readMissionContext } from "./missionContext.js";

export default {
  BASE_DIR,
  PATHS,
  AGENT_NAME_REGEX,
  validateAgentId,
  DEFAULT_VECTOR_CONFIG,
  appendObserverLog,
  readObserverLog,
  recordPerspectiveMemory,
  queryPerspectiveMemory,
  isVectorIndexEnabled,
  createVectorIndexStub,
  indexPerspectiveMemoryStub,
  searchVectorIndexStub,
  queryVectorIndex,
  readMissionContext
};
