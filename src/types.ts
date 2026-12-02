export type Surface = "app" | "cli" | "custom";

export type DocumentRole =
  | "user"
  | "assistant"
  | "thinking"
  | "tool"
  | "artifact";

export type SearchRoleFilter = "all" | DocumentRole;

export type EngineName = "sqlite-fts5" | "memory-bm25";

export interface BrainRoot {
  dir: string;
  surface: Surface;
  historyFile?: string;
}

export interface ToolCallInfo {
  name: string;
  args?: Record<string, unknown>;
}

export interface ParsedStep {
  stepIndex: number;
  role: Exclude<DocumentRole, "artifact">;
  rawType: string;
  source: string;
  createdAt: string;
  content: string;
  thinking?: string;
  toolCalls?: ToolCallInfo[];
  truncated: boolean;
}

export interface ParsedArtifact {
  name: string;
  path: string;
  summary?: string;
  updatedAt?: string;
  content: string;
}

export interface SessionRecord {
  sessionId: string;
  surface: Surface;
  brainDir: string;
  transcriptPath: string;
  fullTranscriptPath?: string;
  title: string;
  project: string;
  workspace: string;
  startedAt: string;
  updatedAt: string;
  turnCount: number;
  stepCount: number;
  artifactNames: string[];
  fingerprint: string;
}

export interface IndexDocument {
  docId: string;
  sessionId: string;
  role: DocumentRole;
  stepIndex: number | null;
  artifactName: string | null;
  createdAt: string;
  content: string;
  toolNames: string;
}

export interface SessionBundle {
  session: SessionRecord;
  documents: IndexDocument[];
}

export interface SearchOptions {
  query: string;
  project?: string;
  role?: SearchRoleFilter;
  includeTools?: boolean;
  includeThinking?: boolean;
  surface?: "all" | Surface;
  since?: string;
  until?: string;
  excludeSession?: string;
  limit?: number;
}

export interface SearchHit {
  sessionId: string;
  sessionTitle: string;
  project: string;
  workspace: string;
  surface: Surface;
  role: DocumentRole;
  stepIndex: number | null;
  artifactName: string | null;
  createdAt: string;
  score: number;
  snippet: string;
}

export interface ListSessionsOptions {
  project?: string;
  surface?: "all" | Surface;
  since?: string;
  until?: string;
  limit?: number;
  offset?: number;
}

export interface ReadSessionOptions {
  sessionId: string;
  startStep?: number;
  endStep?: number;
  aroundStep?: number;
  contextSteps?: number;
  includeTools?: boolean;
  includeThinking?: boolean;
  maxCharsPerStep?: number;
  full?: boolean;
}

export interface ReadSessionResult {
  session: SessionRecord;
  totalSteps: number;
  returnedRange: { start: number; end: number } | null;
  usedFullTranscript: boolean;
  steps: ParsedStep[];
}

export interface IndexStats {
  engine: EngineName;
  dbPath: string | null;
  roots: string[];
  sessionsIndexed: number;
  documentsIndexed: number;
  sessionsUpdated: number;
  sessionsRemoved: number;
  elapsedMs: number;
}
