import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import type {
  DocumentRole,
  ListSessionsOptions,
  SearchHit,
  SearchOptions,
  SessionBundle,
  SessionRecord,
  Surface,
} from "../types.js";
import type { SearchEngine } from "./interface.js";
import { parseSearchQuery, resolveAllowedRoles } from "./query.js";
import { dateBound } from "../dates.js";

const SCHEMA_VERSION = "2";

interface SqliteStatement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

type DatabaseSyncConstructor = new (location: string) => SqliteDatabase;

async function loadDatabaseSync(): Promise<DatabaseSyncConstructor> {
  // Dynamically load Node's built-in node:sqlite (Node >= 22.5)
  const mod = (await import("node:sqlite")) as unknown as {
    DatabaseSync: DatabaseSyncConstructor;
  };
  return mod.DatabaseSync;
}

function rowToSession(row: Record<string, unknown>): SessionRecord {
  let artifactNames: string[] = [];
  if (typeof row.artifact_names === "string" && row.artifact_names) {
    try {
      const parsed = JSON.parse(row.artifact_names);
      if (Array.isArray(parsed)) artifactNames = parsed.map(String);
    } catch {
      artifactNames = [];
    }
  }

  return {
    sessionId: String(row.session_id),
    surface: (row.surface as Surface) || "app",
    brainDir: String(row.brain_dir),
    transcriptPath: String(row.transcript_path),
    fullTranscriptPath:
      typeof row.full_transcript_path === "string" && row.full_transcript_path
        ? row.full_transcript_path
        : undefined,
    title: String(row.title ?? ""),
    project: String(row.project ?? ""),
    workspace: String(row.workspace ?? ""),
    startedAt: String(row.started_at ?? ""),
    updatedAt: String(row.updated_at ?? ""),
    turnCount: Number(row.turn_count ?? 0),
    stepCount: Number(row.step_count ?? 0),
    artifactNames,
    fingerprint: String(row.fingerprint ?? ""),
  };
}

export class SqliteFtsEngine implements SearchEngine {
  readonly name = "sqlite-fts5" as const;
  readonly dbPath: string;
  private db: SqliteDatabase;

  private constructor(db: SqliteDatabase, dbPath: string) {
    this.db = db;
    this.dbPath = dbPath;
    this.initSchema();
  }

  static async create(dbPath: string): Promise<SqliteFtsEngine> {
    const DatabaseSync = await loadDatabaseSync();
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
      // The cache contains private conversation text. SQLite sidecars inherit
      // the database's mode, so create it privately before SQLite opens it.
      try {
        fs.closeSync(fs.openSync(dbPath, "wx", 0o600));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
      if (process.platform !== "win32") fs.chmodSync(dbPath, 0o600);
    }
    const db = new DatabaseSync(dbPath);
    try {
      return new SqliteFtsEngine(db, dbPath);
    } catch (err) {
      db.close();
      throw err;
    }
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = MEMORY;

      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    const row = this.db
      .prepare("SELECT value FROM meta WHERE key = 'schema_version'")
      .get();

    if (row && String(row.value) !== SCHEMA_VERSION) {
      this.db.exec(`
        DROP TRIGGER IF EXISTS documents_ai;
        DROP TRIGGER IF EXISTS documents_ad;
        DROP TABLE IF EXISTS documents_fts;
        DROP TABLE IF EXISTS documents;
        DROP TABLE IF EXISTS sessions;
      `);
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        surface TEXT NOT NULL,
        brain_dir TEXT NOT NULL,
        transcript_path TEXT NOT NULL,
        full_transcript_path TEXT,
        title TEXT NOT NULL,
        project TEXT NOT NULL,
        workspace TEXT NOT NULL,
        started_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        turn_count INTEGER NOT NULL,
        step_count INTEGER NOT NULL,
        artifact_names TEXT NOT NULL,
        fingerprint TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project);

      CREATE TABLE IF NOT EXISTS documents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        doc_id TEXT UNIQUE NOT NULL,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        step_index INTEGER,
        artifact_name TEXT,
        created_at TEXT NOT NULL,
        content TEXT NOT NULL,
        tool_names TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_documents_session ON documents(session_id);
      CREATE INDEX IF NOT EXISTS idx_documents_role ON documents(role);

      CREATE VIRTUAL TABLE IF NOT EXISTS documents_fts USING fts5(
        content,
        tool_names,
        content='documents',
        content_rowid='id',
        tokenize='porter unicode61'
      );

      CREATE TRIGGER IF NOT EXISTS documents_ai AFTER INSERT ON documents BEGIN
        INSERT INTO documents_fts(rowid, content, tool_names)
        VALUES (new.id, new.content, new.tool_names);
      END;

      CREATE TRIGGER IF NOT EXISTS documents_ad AFTER DELETE ON documents BEGIN
        INSERT INTO documents_fts(documents_fts, rowid, content, tool_names)
        VALUES ('delete', old.id, old.content, old.tool_names);
      END;
    `);

    this.db
      .prepare(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)",
      )
      .run(SCHEMA_VERSION);
  }

  getSessionFingerprints(): Map<string, string> {
    const rows = this.db
      .prepare("SELECT session_id, fingerprint FROM sessions")
      .all();
    const map = new Map<string, string>();
    for (const r of rows) {
      map.set(String(r.session_id), String(r.fingerprint));
    }
    return map;
  }

  private rollbackQuietly(): void {
    try {
      this.db.exec("ROLLBACK");
    } catch {
      // Ignore rollback errors so the original exception is preserved
    }
  }

  upsertSession(bundle: SessionBundle): void {
    const { session, documents } = bundle;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare("DELETE FROM documents WHERE session_id = ?")
        .run(session.sessionId);

      this.db
        .prepare(
          `INSERT OR REPLACE INTO sessions (
            session_id, surface, brain_dir, transcript_path, full_transcript_path,
            title, project, workspace, started_at, updated_at,
            turn_count, step_count, artifact_names, fingerprint
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          session.sessionId,
          session.surface,
          session.brainDir,
          session.transcriptPath,
          session.fullTranscriptPath ?? null,
          session.title,
          session.project,
          session.workspace,
          session.startedAt,
          session.updatedAt,
          session.turnCount,
          session.stepCount,
          JSON.stringify(session.artifactNames),
          session.fingerprint,
        );

      const insertDoc = this.db.prepare(
        `INSERT INTO documents (
          doc_id, session_id, role, step_index, artifact_name,
          created_at, content, tool_names
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      for (const doc of documents) {
        insertDoc.run(
          doc.docId,
          doc.sessionId,
          doc.role,
          doc.stepIndex,
          doc.artifactName,
          doc.createdAt,
          doc.content,
          doc.toolNames,
        );
      }

      this.db.exec("COMMIT");
    } catch (err) {
      this.rollbackQuietly();
      throw err;
    }
  }

  removeSession(sessionId: string): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare("DELETE FROM documents WHERE session_id = ?")
        .run(sessionId);
      this.db
        .prepare("DELETE FROM sessions WHERE session_id = ?")
        .run(sessionId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.rollbackQuietly();
      throw err;
    }
  }

  clear(): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec("DELETE FROM documents");
      this.db.exec("DELETE FROM sessions");
      this.db.exec("COMMIT");
    } catch (err) {
      this.rollbackQuietly();
      throw err;
    }
  }

  search(options: SearchOptions): SearchHit[] {
    const sinceBound = options.since?.trim() ? dateBound(options.since) : "";
    const untilBound = options.until?.trim() ? dateBound(options.until, true) : "";
    const parsed = parseSearchQuery(options.query);
    if (!parsed.ftsQuery) return [];

    const roles = resolveAllowedRoles(
      options.role,
      options.includeTools,
      options.includeThinking,
    );
    const limit = Math.max(1, Math.min(options.limit ?? 10, 50));

    const where: string[] = ["documents_fts MATCH ?"];
    const params: unknown[] = [parsed.ftsQuery];

    const rolePlaceholders = roles.map(() => "?").join(", ");
    where.push(`d.role IN (${rolePlaceholders})`);
    params.push(...roles);

    if (options.project && options.project.trim()) {
      const pattern = `%${options.project.trim().toLowerCase().replace(/[\\%_]/g, "\\$&")}%`;
      where.push("(LOWER(s.project) LIKE ? ESCAPE '\\' OR LOWER(s.workspace) LIKE ? ESCAPE '\\')");
      params.push(pattern, pattern);
    }

    if (options.surface && options.surface !== "all") {
      where.push("s.surface = ?");
      params.push(options.surface);
    }

    if (sinceBound) {
      where.push("COALESCE(NULLIF(d.created_at, ''), s.updated_at) >= ?");
      params.push(sinceBound);
    }

    if (untilBound) {
      where.push("COALESCE(NULLIF(d.created_at, ''), s.updated_at) <= ?");
      params.push(untilBound);
    }

    if (options.excludeSession && options.excludeSession.trim()) {
      where.push("d.session_id != ?");
      params.push(options.excludeSession.trim());
    }

    params.push(limit);

    const sql = `
      SELECT
        d.session_id,
        s.title AS session_title,
        s.project,
        s.workspace,
        s.surface,
        d.role,
        d.step_index,
        d.artifact_name,
        COALESCE(NULLIF(d.created_at, ''), s.updated_at) AS created_at,
        bm25(documents_fts, 1.0, 0.3) AS rank,
        snippet(documents_fts, 0, '«', '»', '…', 28) AS snippet
      FROM documents_fts
      JOIN documents d ON d.id = documents_fts.rowid
      JOIN sessions s ON s.session_id = d.session_id
      WHERE ${where.join(" AND ")}
      ORDER BY rank ASC, created_at DESC
      LIMIT ?
    `;

    const rows = this.db.prepare(sql).all(...params);
    return rows.map((row) => ({
      sessionId: String(row.session_id),
      sessionTitle: String(row.session_title ?? ""),
      project: String(row.project ?? ""),
      workspace: String(row.workspace ?? ""),
      surface: (row.surface as Surface) || "app",
      role: row.role as DocumentRole,
      stepIndex:
        row.step_index === null || row.step_index === undefined
          ? null
          : Number(row.step_index),
      artifactName:
        typeof row.artifact_name === "string" ? row.artifact_name : null,
      createdAt: String(row.created_at ?? ""),
      score: Number((-Number(row.rank ?? 0)).toFixed(4)),
      snippet: String(row.snippet ?? "").replace(/\s+/g, " ").trim(),
    }));
  }

  listSessions(options: ListSessionsOptions = {}): SessionRecord[] {
    const where: string[] = [];
    const params: unknown[] = [];

    if (options.project && options.project.trim()) {
      const pattern = `%${options.project.trim().toLowerCase().replace(/[\\%_]/g, "\\$&")}%`;
      where.push("(LOWER(project) LIKE ? ESCAPE '\\' OR LOWER(workspace) LIKE ? ESCAPE '\\')");
      params.push(pattern, pattern);
    }

    if (options.surface && options.surface !== "all") {
      where.push("surface = ?");
      params.push(options.surface);
    }

    if (options.since && options.since.trim()) {
      where.push("updated_at >= ?");
      params.push(dateBound(options.since));
    }

    if (options.until && options.until.trim()) {
      where.push("updated_at <= ?");
      params.push(dateBound(options.until, true));
    }

    const limit = Math.max(1, Math.min(options.limit ?? 20, 100));
    const offset = Math.max(0, options.offset ?? 0);
    params.push(limit, offset);

    const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT * FROM sessions ${whereClause} ORDER BY updated_at DESC, session_id DESC LIMIT ? OFFSET ?`,
      )
      .all(...params);

    return rows.map(rowToSession);
  }

  getSession(sessionId: string): SessionRecord | null {
    const trimmed = sessionId.trim();
    if (!trimmed) return null;

    const exact = this.db
      .prepare("SELECT * FROM sessions WHERE session_id = ?")
      .get(trimmed);
    if (exact) return rowToSession(exact);

    // Convenience: allow unique session ID prefix lookup (like git short hashes)
    if (trimmed.length >= 6) {
      const matches = this.db
        .prepare("SELECT * FROM sessions WHERE session_id LIKE ? ESCAPE '\\' LIMIT 2")
        .all(`${trimmed.replace(/[\\%_]/g, "\\$&")}%`);
      const match = matches[0];
      if (matches.length === 1 && match) {
        return rowToSession(match);
      }
    }

    return null;
  }

  getCounts(): { sessions: number; documents: number } {
    const s = this.db.prepare("SELECT COUNT(*) AS c FROM sessions").get();
    const d = this.db.prepare("SELECT COUNT(*) AS c FROM documents").get();
    return {
      sessions: Number(s?.c ?? 0),
      documents: Number(d?.c ?? 0),
    };
  }

  close(): void {
    this.db.close();
  }
}
