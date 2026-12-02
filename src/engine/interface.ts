import type {
  EngineName,
  ListSessionsOptions,
  SearchHit,
  SearchOptions,
  SessionBundle,
  SessionRecord,
} from "../types.js";

export interface SearchEngine {
  readonly name: EngineName;
  readonly dbPath: string | null;

  /** Map of sessionId -> fingerprint currently stored in the index */
  getSessionFingerprints(): Map<string, string>;

  /** Insert or replace a single session and all of its documents atomically */
  upsertSession(bundle: SessionBundle): void;

  /** Remove a session and all of its documents */
  removeSession(sessionId: string): void;

  /** Clear all indexed sessions and documents */
  clear(): void;

  /** Full-text search across indexed documents */
  search(options: SearchOptions): SearchHit[];

  /** List indexed sessions ordered by most recently updated */
  listSessions(options?: ListSessionsOptions): SessionRecord[];

  /** Lookup a single session record by ID (supports exact ID or unique prefix) */
  getSession(sessionId: string): SessionRecord | null;

  /** Counts currently stored in the index */
  getCounts(): { sessions: number; documents: number };

  /** Close underlying resources (e.g. SQLite handle) */
  close(): void;
}
