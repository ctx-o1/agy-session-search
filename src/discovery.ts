import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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

export function getDefaultDbPath(): string {
  if (process.env.AGY_SESSION_SEARCH_DB) {
    return path.resolve(process.env.AGY_SESSION_SEARCH_DB);
  }
  const home = os.homedir();
  if (process.platform === "win32") {
    const localAppData =
      process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    return path.join(localAppData, "agy-session-search", "index.db");
  }
  const xdgCache = process.env.XDG_CACHE_HOME || path.join(home, ".cache");
  return path.join(xdgCache, "agy-session-search", "index.db");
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

function computeSessionFingerprint(
  sessionDir: string,
  transcriptPath: string,
): string {
  const parts: string[] = [];

  if (fs.existsSync(transcriptPath)) {
    try {
      const st = fs.statSync(transcriptPath);
      parts.push(`t:${Math.floor(st.mtimeMs)}:${st.size}`);
    } catch {
      parts.push("t:err");
    }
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
        parts.push(`a:${name}:${Math.floor(st.mtimeMs)}:${st.size}`);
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
      const fingerprint = computeSessionFingerprint(sessionDir, transcriptPath);
      if (!hasTranscript && !fingerprint) continue;

      discovered.set(sessionId, {
        sessionId,
        surface: root.surface,
        brainDir: sessionDir,
        transcriptPath,
        fullTranscriptPath: fs.existsSync(fullPathCandidate)
          ? fullPathCandidate
          : undefined,
        fingerprint,
        historyHint: historyHints.get(sessionId),
      });
    }
  }

  return [...discovered.values()];
}
