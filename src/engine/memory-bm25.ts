import type {
  IndexDocument,
  ListSessionsOptions,
  SearchHit,
  SearchOptions,
  SessionBundle,
  SessionRecord,
} from "../types.js";
import type { SearchEngine } from "./interface.js";
import {
  buildSnippet,
  parseSearchQuery,
  resolveAllowedRoles,
  tokenize,
} from "./query.js";

interface StoredDoc {
  doc: IndexDocument;
  tf: Map<string, number>;
  length: number;
  lowerContent: string;
}

const BM25_K1 = 1.5;
const BM25_B = 0.75;

/**
 * Pure-JS Okapi BM25 fallback engine used on Node < 22.5 where `node:sqlite`
 * is unavailable, or when explicitly selected via `AGY_SEARCH_ENGINE=memory`.
 */
export class MemoryBm25Engine implements SearchEngine {
  readonly name = "memory-bm25" as const;
  readonly dbPath = null;

  private sessions = new Map<string, SessionRecord>();
  private docsBySession = new Map<string, StoredDoc[]>();

  getSessionFingerprints(): Map<string, string> {
    const map = new Map<string, string>();
    for (const [id, session] of this.sessions.entries()) {
      map.set(id, session.fingerprint);
    }
    return map;
  }

  upsertSession(bundle: SessionBundle): void {
    this.sessions.set(bundle.session.sessionId, bundle.session);
    const stored: StoredDoc[] = bundle.documents.map((doc) => {
      const combined = doc.toolNames
        ? `${doc.content} ${doc.toolNames}`
        : doc.content;
      const tokens = tokenize(combined);
      const tf = new Map<string, number>();
      for (const tok of tokens) {
        tf.set(tok, (tf.get(tok) ?? 0) + 1);
      }
      return {
        doc,
        tf,
        length: Math.max(1, tokens.length),
        lowerContent: combined.toLowerCase(),
      };
    });
    this.docsBySession.set(bundle.session.sessionId, stored);
  }

  removeSession(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.docsBySession.delete(sessionId);
  }

  clear(): void {
    this.sessions.clear();
    this.docsBySession.clear();
  }

  search(options: SearchOptions): SearchHit[] {
    const parsed = parseSearchQuery(options.query);
    if (
      parsed.terms.length === 0 &&
      parsed.phrases.length === 0 &&
      parsed.prefixTerms.length === 0
    ) {
      return [];
    }

    const allowedRoles = new Set(
      resolveAllowedRoles(
        options.role,
        options.includeTools,
        options.includeThinking,
      ),
    );
    const projectFilter = options.project?.trim().toLowerCase() || "";
    const sinceFilter = options.since?.trim() || "";
    const untilFilter = options.until?.trim() || "";
    const excludeSession = options.excludeSession?.trim() || "";
    const surfaceFilter =
      options.surface && options.surface !== "all" ? options.surface : null;
    const limit = Math.max(1, Math.min(options.limit ?? 10, 50));

    // Collect candidate docs matching metadata filters
    const candidates: Array<{ session: SessionRecord; stored: StoredDoc }> = [];
    let totalLength = 0;

    for (const [sessionId, session] of this.sessions.entries()) {
      if (excludeSession && sessionId === excludeSession) continue;
      if (surfaceFilter && session.surface !== surfaceFilter) continue;
      if (projectFilter) {
        const hay = `${session.project} ${session.workspace}`.toLowerCase();
        if (!hay.includes(projectFilter)) continue;
      }

      const docs = this.docsBySession.get(sessionId);
      if (!docs) continue;

      for (const stored of docs) {
        if (!allowedRoles.has(stored.doc.role)) continue;
        const ts = stored.doc.createdAt || session.updatedAt;
        if (sinceFilter && ts < sinceFilter) continue;
        if (untilFilter && ts > untilFilter) continue;

        candidates.push({ session, stored });
        totalLength += stored.length;
      }
    }

    const totalDocs = candidates.length;
    if (totalDocs === 0) return [];
    const avgDocLen = totalLength / totalDocs;

    // Gather all query terms (including tokens inside phrases)
    const queryTerms = new Set<string>(parsed.terms);
    for (const phrase of parsed.phrases) {
      for (const t of tokenize(phrase)) queryTerms.add(t);
    }

    // Document frequency for exact terms
    const df = new Map<string, number>();
    for (const term of queryTerms) {
      let count = 0;
      for (const { stored } of candidates) {
        if (stored.tf.has(term)) count++;
      }
      df.set(term, count);
    }

    const hits: SearchHit[] = [];

    for (const { session, stored } of candidates) {
      // Enforce all quoted phrases
      let phrasesOk = true;
      for (const phrase of parsed.phrases) {
        if (!stored.lowerContent.includes(phrase)) {
          phrasesOk = false;
          break;
        }
      }
      if (!phrasesOk) continue;

      // Enforce all prefix terms
      let prefixScore = 0;
      let prefixesOk = true;
      for (const prefix of parsed.prefixTerms) {
        let matchedFreq = 0;
        for (const [tok, freq] of stored.tf.entries()) {
          if (tok.startsWith(prefix)) matchedFreq += freq;
        }
        if (matchedFreq === 0) {
          prefixesOk = false;
          break;
        }
        prefixScore += 1 + Math.log1p(matchedFreq);
      }
      if (!prefixesOk) continue;

      // BM25 over query terms (AND semantics unless explicit OR in query)
      const isOrQuery = /\bOR\b/.test(parsed.raw);
      let score = prefixScore;
      let matchedTerms = 0;

      for (const term of queryTerms) {
        const freq = stored.tf.get(term) ?? 0;
        if (freq === 0) continue;
        matchedTerms++;
        const docFreq = df.get(term) ?? 0;
        const idf = Math.log(1 + (totalDocs - docFreq + 0.5) / (docFreq + 0.5));
        const denom =
          freq + BM25_K1 * (1 - BM25_B + (BM25_B * stored.length) / avgDocLen);
        score += idf * ((freq * (BM25_K1 + 1)) / denom);
      }

      if (!isOrQuery && queryTerms.size > 0 && matchedTerms < queryTerms.size) {
        continue;
      }
      if (matchedTerms === 0 && parsed.prefixTerms.length === 0 && parsed.phrases.length === 0) {
        continue;
      }

      // Boost exact phrase matches
      if (parsed.phrases.length > 0) {
        score += parsed.phrases.length * 1.5;
      }

      hits.push({
        sessionId: session.sessionId,
        sessionTitle: session.title,
        project: session.project,
        workspace: session.workspace,
        surface: session.surface,
        role: stored.doc.role,
        stepIndex: stored.doc.stepIndex,
        artifactName: stored.doc.artifactName,
        createdAt: stored.doc.createdAt || session.updatedAt,
        score: Number(score.toFixed(4)),
        snippet: buildSnippet(stored.doc.content, parsed),
      });
    }

    hits.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.createdAt.localeCompare(a.createdAt);
    });

    return hits.slice(0, limit);
  }

  listSessions(options: ListSessionsOptions = {}): SessionRecord[] {
    const projectFilter = options.project?.trim().toLowerCase() || "";
    const sinceFilter = options.since?.trim() || "";
    const untilFilter = options.until?.trim() || "";
    const surfaceFilter =
      options.surface && options.surface !== "all" ? options.surface : null;

    const list = [...this.sessions.values()].filter((s) => {
      if (surfaceFilter && s.surface !== surfaceFilter) return false;
      if (projectFilter) {
        const hay = `${s.project} ${s.workspace}`.toLowerCase();
        if (!hay.includes(projectFilter)) return false;
      }
      if (sinceFilter && s.updatedAt < sinceFilter) return false;
      if (untilFilter && s.updatedAt > untilFilter) return false;
      return true;
    });

    list.sort((a, b) => {
      const cmp = b.updatedAt.localeCompare(a.updatedAt);
      return cmp !== 0 ? cmp : b.sessionId.localeCompare(a.sessionId);
    });

    const offset = Math.max(0, options.offset ?? 0);
    const limit = Math.max(1, Math.min(options.limit ?? 20, 100));
    return list.slice(offset, offset + limit);
  }

  getSession(sessionId: string): SessionRecord | null {
    const trimmed = sessionId.trim();
    if (!trimmed) return null;

    const exact = this.sessions.get(trimmed);
    if (exact) return exact;

    if (trimmed.length >= 6) {
      const matches = [...this.sessions.values()].filter((s) =>
        s.sessionId.startsWith(trimmed),
      );
      if (matches.length === 1) return matches[0];
    }

    return null;
  }

  getCounts(): { sessions: number; documents: number } {
    let documents = 0;
    for (const docs of this.docsBySession.values()) {
      documents += docs.length;
    }
    return {
      sessions: this.sessions.size,
      documents,
    };
  }

  close(): void {
    // Nothing to close
  }
}
