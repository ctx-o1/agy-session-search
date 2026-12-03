import process from "node:process";
import type { EngineName } from "../types.js";
import type { SearchEngine } from "./interface.js";
import { MemoryBm25Engine } from "./memory-bm25.js";
import { SqliteFtsEngine } from "./sqlite-fts.js";

export type { SearchEngine } from "./interface.js";
export { MemoryBm25Engine } from "./memory-bm25.js";
export { SqliteFtsEngine } from "./sqlite-fts.js";
export { parseSearchQuery, buildSnippet, resolveAllowedRoles } from "./query.js";

export interface CreateEngineOptions {
  dbPath?: string;
  forceEngine?: EngineName;
}

export async function createSearchEngine(
  options: CreateEngineOptions = {},
): Promise<SearchEngine> {
  const envForce = process.env.AGY_SEARCH_ENGINE?.trim().toLowerCase();
  const force =
    options.forceEngine ??
    (envForce === "memory" || envForce === "memory-bm25"
      ? "memory-bm25"
      : envForce === "sqlite" || envForce === "sqlite-fts5"
        ? "sqlite-fts5"
        : undefined);

  if (force === "memory-bm25") {
    return new MemoryBm25Engine();
  }

  const dbPath = options.dbPath ?? ":memory:";
  try {
    return await SqliteFtsEngine.create(dbPath);
  } catch (err) {
    if (force === "sqlite-fts5") {
      throw err;
    }
    // Keep search available if the runtime or filesystem cannot provide SQLite.
    return new MemoryBm25Engine();
  }
}
