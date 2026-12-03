import fs from "node:fs";
import path from "node:path";
import {
  discoverSessions,
  getDefaultBrainRoots,
  getDefaultDbPath,
} from "./discovery.js";
import { createSearchEngine, type SearchEngine } from "./engine/index.js";
import {
  buildSessionBundle,
  parseSessionArtifacts,
  parseTranscriptFile,
} from "./parser.js";
import type {
  BrainRoot,
  EngineName,
  IndexStats,
  ListSessionsOptions,
  ParsedArtifact,
  ParsedStep,
  ReadSessionOptions,
  ReadSessionResult,
  SearchHit,
  SearchOptions,
  SessionRecord,
} from "./types.js";

export interface SessionSearchServiceOptions {
  roots?: BrainRoot[];
  brainDirs?: string[];
  dbPath?: string;
  forceEngine?: EngineName;
  syncThrottleMs?: number;
}

export class SessionSearchService {
  private readonly roots: BrainRoot[];
  private readonly engine: SearchEngine;
  private readonly syncThrottleMs: number;
  private lastSyncAt = 0;
  private closed = false;

  private constructor(
    roots: BrainRoot[],
    engine: SearchEngine,
    syncThrottleMs: number,
  ) {
    this.roots = roots;
    this.engine = engine;
    this.syncThrottleMs = syncThrottleMs;
  }

  static async create(
    options: SessionSearchServiceOptions = {},
  ): Promise<SessionSearchService> {
    const roots =
      options.roots ?? getDefaultBrainRoots(options.brainDirs);
    const dbPath = options.dbPath ?? getDefaultDbPath(roots);
    const engine = await createSearchEngine({
      dbPath,
      forceEngine: options.forceEngine,
    });
    const service = new SessionSearchService(
      roots,
      engine,
      options.syncThrottleMs ?? 1500,
    );
    try {
      service.sync(false);
    } catch (err) {
      engine.close();
      throw err;
    }
    return service;
  }

  get engineName(): EngineName {
    return this.engine.name;
  }

  get dbPath(): string | null {
    return this.engine.dbPath;
  }

  get brainRoots(): BrainRoot[] {
    return this.roots;
  }

  ensureFresh(): void {
    const now = Date.now();
    if (now - this.lastSyncAt >= this.syncThrottleMs) {
      this.sync(false);
    }
  }

  sync(force = false): IndexStats {
    const start = Date.now();
    if (force) {
      this.engine.clear();
    }

    const existing = this.engine.getSessionFingerprints();
    const discovered = discoverSessions(this.roots);
    const seen = new Set<string>();

    let sessionsUpdated = 0;
    let sessionsRemoved = 0;

    for (const candidate of discovered) {
      seen.add(candidate.sessionId);
      const prevFingerprint = existing.get(candidate.sessionId);
      if (!force && prevFingerprint === candidate.fingerprint) {
        continue;
      }
      const bundle = buildSessionBundle(candidate);
      this.engine.upsertSession(bundle);
      sessionsUpdated++;
    }

    for (const oldId of existing.keys()) {
      if (!seen.has(oldId)) {
        this.engine.removeSession(oldId);
        sessionsRemoved++;
      }
    }

    this.lastSyncAt = Date.now();
    const counts = this.engine.getCounts();

    return {
      engine: this.engine.name,
      dbPath: this.engine.dbPath,
      roots: this.roots.map((r) => r.dir),
      sessionsIndexed: counts.sessions,
      documentsIndexed: counts.documents,
      sessionsUpdated,
      sessionsRemoved,
      elapsedMs: Date.now() - start,
    };
  }

  search(options: SearchOptions): SearchHit[] {
    this.ensureFresh();
    return this.engine.search(options);
  }

  listSessions(options: ListSessionsOptions = {}): SessionRecord[] {
    this.ensureFresh();
    return this.engine.listSessions(options);
  }

  getSession(sessionId: string): SessionRecord | null {
    this.ensureFresh();
    return this.engine.getSession(sessionId);
  }

  readSession(options: ReadSessionOptions): ReadSessionResult | null {
    const session = this.getSession(options.sessionId);
    if (!session) return null;

    const useFull =
      Boolean(options.full) &&
      Boolean(session.fullTranscriptPath) &&
      fs.existsSync(session.fullTranscriptPath!);

    const sourcePath = useFull
      ? session.fullTranscriptPath!
      : session.transcriptPath;
    const allSteps = parseTranscriptFile(sourcePath);

    let filtered = allSteps.filter((step) => {
      if (step.role === "tool" && !options.includeTools) return false;
      if (step.role === "assistant") {
        const hasContent = step.content.length > 0;
        const hasThinking = Boolean(options.includeThinking && step.thinking);
        const hasToolCalls = Boolean(options.includeTools && step.toolCalls?.length);
        return hasContent || hasThinking || hasToolCalls;
      }
      return step.content.length > 0;
    });

    let startStep = options.startStep;
    let endStep = options.endStep;
    if (typeof options.aroundStep === "number") {
      const radius = Math.min(50, Math.max(1, options.contextSteps ?? 5));
      startStep = Math.max(0, options.aroundStep - radius);
      endStep = options.aroundStep + radius;
    }

    if (typeof startStep === "number") {
      filtered = filtered.filter((s) => s.stepIndex >= startStep!);
    }
    if (typeof endStep === "number") {
      filtered = filtered.filter((s) => s.stepIndex <= endStep!);
    }
    // Bound responses even when callers omit a window or request an enormous range.
    filtered = filtered.slice(0, typeof endStep === "number" ? 101 : 11);

    const maxChars = Math.max(200, options.maxCharsPerStep ?? 4000);
    const trimmedSteps: ParsedStep[] = filtered.map((step) => {
      const content =
        step.content.length > maxChars
          ? `${step.content.slice(0, maxChars)}\n… [truncated ${step.content.length - maxChars} chars]`
          : step.content;

      const thinking =
        options.includeThinking && step.thinking
          ? step.thinking.length > maxChars
            ? `${step.thinking.slice(0, maxChars)}\n… [truncated]`
            : step.thinking
          : undefined;

      return {
        ...step,
        content,
        thinking,
        toolCalls: options.includeTools ? step.toolCalls : undefined,
      };
    });

    const firstStep = trimmedSteps[0];
    const lastStep = trimmedSteps[trimmedSteps.length - 1];
    const returnedRange =
      firstStep && lastStep
        ? {
            start: firstStep.stepIndex,
            end: lastStep.stepIndex,
          }
        : null;

    return {
      session,
      totalSteps: allSteps.length,
      returnedRange,
      usedFullTranscript: useFull,
      steps: trimmedSteps,
    };
  }

  listArtifacts(sessionId: string): {
    session: SessionRecord;
    artifacts: Array<Omit<ParsedArtifact, "content"> & { sizeChars: number }>;
  } | null {
    const session = this.getSession(sessionId);
    if (!session) return null;
    const artifacts = parseSessionArtifacts(session.brainDir).map((a) => ({
      name: a.name,
      path: a.path,
      summary: a.summary,
      updatedAt: a.updatedAt,
      sizeChars: a.content.length,
    }));
    return { session, artifacts };
  }

  readArtifact(
    sessionId: string,
    name: string,
    maxChars = 20_000,
  ): { session: SessionRecord; artifact: ParsedArtifact; truncated: boolean } | null {
    const session = this.getSession(sessionId);
    if (!session) return null;

    // Prevent path traversal; only match exact basename inside session.brainDir
    const baseName = path.basename(name);
    if (baseName !== name) return null;

    const artifacts = parseSessionArtifacts(session.brainDir);
    const match =
      artifacts.find((a) => a.name === baseName) ??
      artifacts.find((a) => a.name.toLowerCase() === baseName.toLowerCase());
    if (!match) return null;

    const cap = Math.max(500, maxChars);
    const truncated = match.content.length > cap;
    const content = truncated
      ? `${match.content.slice(0, cap)}\n\n… [truncated ${match.content.length - cap} chars]`
      : match.content;

    return {
      session,
      artifact: { ...match, content },
      truncated,
    };
  }

  getStats(): IndexStats {
    this.ensureFresh();
    const counts = this.engine.getCounts();
    return {
      engine: this.engine.name,
      dbPath: this.engine.dbPath,
      roots: this.roots.map((r) => r.dir),
      sessionsIndexed: counts.sessions,
      documentsIndexed: counts.documents,
      sessionsUpdated: 0,
      sessionsRemoved: 0,
      elapsedMs: 0,
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.engine.close();
  }
}
