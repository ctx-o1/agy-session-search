export { SessionSearchService } from "./service.js";
export type { SessionSearchServiceOptions } from "./service.js";
export { createMcpServer, runStdioServer, PACKAGE_VERSION } from "./server.js";
export {
  createSearchEngine,
  SqliteFtsEngine,
  MemoryBm25Engine,
  parseSearchQuery,
} from "./engine/index.js";
export type { SearchEngine, CreateEngineOptions } from "./engine/index.js";
export {
  cleanUserContent,
  parseTranscriptText,
  parseTranscriptFile,
  parseSessionArtifacts,
  buildSessionBundle,
} from "./parser.js";
export type { BuildBundleInput } from "./parser.js";
export { inferWorkspace, projectNameFromWorkspace } from "./workspace.js";
export {
  discoverSessions,
  getDefaultBrainRoots,
  getDefaultDbPath,
} from "./discovery.js";
export type { HistoryHint } from "./discovery.js";
export type * from "./types.js";
