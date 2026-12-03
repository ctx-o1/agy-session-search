import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { createHash } from "node:crypto";
import type { BrainRoot, Surface } from "./types.js";
import type { BuildBundleInput } from "./parser.js";

export interface HistoryHint {
  workspace?: string;
  display?: string;
  timestamp?: string;
}

export function getDefaultBrainRoots(extraDirs?: string[]): BrainRoot[] {
  if (extraDirs && extraDirs.length > 0) {
    return extraDirs.map((dir) => ({
      dir: path.resolve(dir),
      surface: "custom" as Surface,
    }));
  }

  const envDirs = process.env.AGY_BRAIN_DIRS;
  if (envDirs && envDirs.trim().length > 0) {
    return envDirs
      .split(path.delimiter)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((dir) => ({
        dir: path.resolve(dir),
        surface: "custom" as Surface,
      }));
  }

  const home = os.homedir();
  return [
    {
      dir: path.join(home, ".gemini", "antigravity", "brain"),
      surface: "app",
    },
    {
      dir: path.join(home, ".gemini", "antigravity-cli", "brain"),
      surface: "cli",
      historyFile: path.join(home, ".gemini", "antigravity-cli", "history.jsonl"),
    },
  ];
}

export function getDefaultDbPath(roots?: BrainRoot[]): string {
  const envDb = process.env.AGY_SESSION_SEARCH_DB?.trim();
  if (envDb) {
    return envDb === ":memory:" ? ":memory:" : path.resolve(envDb);
  }
  const rootSignature = (items: BrainRoot[]) => JSON.stringify(items.map((r) => [path.resolve(r.dir), r.surface, r.historyFile ?? ""]).sort());
  const customScope = roots && (process.env.AGY_BRAIN_DIRS || rootSignature(roots) !== rootSignature(getDefaultBrainRoots()));
  const filename = customScope
    ? `index-${createHash("sha256").update(rootSignature(roots)).digest("hex").slice(0, 16)}.db`
    : "index.db";
  const home = os.homedir();
  if (process.platform === "win32") {
    const localAppData =
      process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    return path.join(localAppData, "agy-session-search", filename);
  }
  const xdgCache = process.env.XDG_CACHE_HOME || path.join(home, ".cache");
  return path.join(xdgCache, "agy-session-search", filename);
}

function readHistoryHints(historyFile?: string): Map<string, HistoryHint> {
  const map = new Map<string, HistoryHint>();
  if (!historyFile || !fs.existsSync(historyFile)) return map;

  let text: string;
  try {
    text = fs.readFileSync(historyFile, "utf8");
  } catch {
    return map;
  }

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      const id =
        (typeof obj.conversationId === "string" && obj.conversationId) ||
        (typeof obj.conversation_id === "string" && obj.conversation_id) ||
        (typeof obj.sessionId === "string" && obj.sessionId) ||
        (typeof obj.session_id === "string" && obj.session_id) ||
        (typeof obj.id === "string" && obj.id) ||
        "";
      if (!id) continue;

      const workspace =
        (typeof obj.workspace === "string" && obj.workspace) ||
        (typeof obj.cwd === "string" && obj.cwd) ||
        undefined;
      const display =
        (typeof obj.display === "string" && obj.display) ||
        (typeof obj.title === "string" && obj.title) ||
        undefined;
      const timestamp =
        (typeof obj.timestamp === "string" && obj.timestamp) ||
        (typeof obj.timestamp === "number" &&
          new Date(obj.timestamp).toISOString()) ||
        undefined;

      map.set(id, { workspace, display, timestamp });
    } catch {
      // Ignore malformed lines
    }
  }

  return map;
}

function statFileToken(filePath: string): string {
  if (!fs.existsSync(filePath)) return "";
  try {
    const st = fs.statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "err";
  }
}

function computeSessionFingerprint(
  sessionDir: string,
  transcriptPath: string,
): string {
  const parts: string[] = [];

  const transcriptToken = statFileToken(transcriptPath);
  if (transcriptToken) {
    parts.push(`t:${transcriptToken}`);
  }

  try {
    const entries = fs.readdirSync(sessionDir, { withFileTypes: true });
    const mdFiles = entries
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(".md"))
      .map((e) => e.name)
      .sort();

    for (const name of mdFiles) {
      try {
        const st = fs.statSync(path.join(sessionDir, name));
        parts.push(`a:${name}:${st.mtimeMs}:${st.size}`);
        const metaPath = path.join(sessionDir, `${name}.metadata.json`);
        if (fs.existsSync(metaPath)) {
          const meta = fs.statSync(metaPath);
          parts.push(`m:${name}:${meta.mtimeMs}:${meta.size}`);
        }
      } catch {
        // Skip unreadable artifact
      }
    }
  } catch {
    // Ignore
  }

  return parts.join("|");
}

export function discoverSessions(roots: BrainRoot[]): BuildBundleInput[] {
  const discovered = new Map<string, BuildBundleInput>();

  for (const root of roots) {
    if (!fs.existsSync(root.dir)) continue;

    const historyHints = readHistoryHints(root.historyFile);

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith(".")) continue;

      const sessionId = entry.name;
      const sessionDir = path.join(root.dir, sessionId);
      const logsDir = path.join(sessionDir, ".system_generated", "logs");
      const transcriptPath = path.join(logsDir, "transcript.jsonl");
      const fullPathCandidate = path.join(logsDir, "transcript_full.jsonl");

      const hasTranscript = fs.existsSync(transcriptPath);
      const fileFingerprint = computeSessionFingerprint(sessionDir, transcriptPath);
      if (!hasTranscript && !fileFingerprint) continue;
      const hasFullTranscript = fs.existsSync(fullPathCandidate);
      const historyHint = historyHints.get(sessionId);
      // Metadata and source location affect the indexed session even when its text is unchanged.
      const fingerprint = JSON.stringify([
        sessionDir, root.surface, fileFingerprint, historyHint ?? null,
        hasFullTranscript,
        statFileToken(fullPathCandidate),
      ]);

      discovered.set(sessionId, {
        sessionId,
        surface: root.surface,
        brainDir: sessionDir,
        transcriptPath,
        fullTranscriptPath: hasFullTranscript
          ? fullPathCandidate
          : undefined,
        fingerprint,
        historyHint,
      });
    }
  }

  return [...discovered.values()];
}
