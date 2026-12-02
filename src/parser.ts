import fs from "node:fs";
import path from "node:path";
import type {
  IndexDocument,
  ParsedArtifact,
  ParsedStep,
  SessionBundle,
  Surface,
  ToolCallInfo,
} from "./types.js";
import { inferWorkspace } from "./workspace.js";
import { normalizeTimestamp } from "./dates.js";

const MAX_TOOL_INDEX_CHARS = 32_768;

interface RawTranscriptLine {
  step_index?: unknown;
  source?: unknown;
  type?: unknown;
  status?: unknown;
  created_at?: unknown;
  content?: unknown;
  thinking?: unknown;
  tool_calls?: unknown;
  truncated_fields?: unknown;
}

export function cleanUserContent(raw: string): string {
  if (!raw) return "";

  // Extract explicit <USER_REQUEST> blocks when present
  const requestMatches = [...raw.matchAll(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/gi)];
  if (requestMatches.length > 0) {
    return requestMatches
      .map((m) => m[1].trim())
      .filter(Boolean)
      .join("\n\n");
  }

  // Otherwise strip injected Antigravity metadata blocks
  return raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, "")
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, "")
    .trim();
}

function parseToolCalls(raw: unknown): ToolCallInfo[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const calls: ToolCallInfo[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const name = typeof obj.name === "string" ? obj.name : "";
    if (!name) continue;
    const args =
      obj.args && typeof obj.args === "object" && !Array.isArray(obj.args)
        ? (obj.args as Record<string, unknown>)
        : undefined;
    calls.push({ name, args });
  }
  return calls.length > 0 ? calls : undefined;
}

export function parseTranscriptText(text: string): ParsedStep[] {
  const steps: ParsedStep[] = [];
  const lines = text.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    let raw: RawTranscriptLine;
    try {
      raw = JSON.parse(line) as RawTranscriptLine;
    } catch {
      continue;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    if (![raw.content, raw.thinking, raw.type, raw.source].some((v) => typeof v === "string")) continue;

    const stepIndex =
      typeof raw.step_index === "number" && Number.isSafeInteger(raw.step_index) && raw.step_index >= 0
        ? raw.step_index : steps.length;
    const source = typeof raw.source === "string" ? raw.source : "";
    const rawType = typeof raw.type === "string" ? raw.type : "";
    const createdAt = typeof raw.created_at === "string" ? normalizeTimestamp(raw.created_at) : "";
    const rawContent = typeof raw.content === "string" ? raw.content : "";
    const thinking =
      typeof raw.thinking === "string" && raw.thinking.trim().length > 0
        ? raw.thinking.trim()
        : undefined;
    const toolCalls = parseToolCalls(raw.tool_calls);
    const truncated =
      Array.isArray(raw.truncated_fields) && raw.truncated_fields.length > 0;

    let role: ParsedStep["role"];
    let content: string;

    if (rawType === "USER_INPUT" || source === "USER_EXPLICIT") {
      role = "user";
      content = cleanUserContent(rawContent);
    } else if (rawType === "PLANNER_RESPONSE") {
      role = "assistant";
      content = rawContent.trim();
    } else {
      role = "tool";
      content = rawContent.trim();
    }

    steps.push({
      stepIndex,
      role,
      rawType,
      source,
      createdAt,
      content,
      thinking,
      toolCalls,
      truncated,
    });
  }

  return steps;
}

export function parseTranscriptFile(filePath: string): ParsedStep[] {
  if (!fs.existsSync(filePath)) return [];
  const text = fs.readFileSync(filePath, "utf8");
  return parseTranscriptText(text);
}

export function parseSessionArtifacts(sessionDir: string): ParsedArtifact[] {
  if (!fs.existsSync(sessionDir)) return [];

  const artifacts: ParsedArtifact[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(sessionDir, { withFileTypes: true });
  } catch {
    return [];
  }

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!entry.name.toLowerCase().endsWith(".md")) continue;

    const fullPath = path.join(sessionDir, entry.name);
    let content = "";
    try {
      content = fs.readFileSync(fullPath, "utf8").trim();
    } catch {
      continue;
    }
    if (!content) continue;

    let summary: string | undefined;
    let updatedAt: string | undefined;

    const metaPath = `${fullPath}.metadata.json`;
    if (fs.existsSync(metaPath)) {
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Record<
          string,
          unknown
        >;
        if (typeof meta.summary === "string") summary = meta.summary;
        if (typeof meta.updatedAt === "string") updatedAt = normalizeTimestamp(meta.updatedAt);
      } catch {
        // Ignore invalid metadata sidecars
      }
    }

    if (!updatedAt) {
      try {
        updatedAt = fs.statSync(fullPath).mtime.toISOString();
      } catch {
        updatedAt = "";
      }
    }

    artifacts.push({
      name: entry.name,
      path: fullPath,
      summary,
      updatedAt,
      content,
    });
  }

  artifacts.sort((a, b) => a.name.localeCompare(b.name));
  return artifacts;
}

function summarizeTitle(text: string): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (!singleLine) return "(untitled session)";
  return singleLine.length > 120 ? `${singleLine.slice(0, 117)}...` : singleLine;
}

export interface BuildBundleInput {
  sessionId: string;
  surface: Surface;
  brainDir: string;
  transcriptPath: string;
  fullTranscriptPath?: string;
  fingerprint: string;
  historyHint?: {
    workspace?: string;
    display?: string;
    timestamp?: string;
  };
}

export function buildSessionBundle(input: BuildBundleInput): SessionBundle {
  const steps = parseTranscriptFile(input.transcriptPath);
  const artifacts = parseSessionArtifacts(input.brainDir);

  const { workspace, project } = inferWorkspace(
    steps,
    input.historyHint?.workspace,
  );

  const firstUserStep = steps.find(
    (s) => s.role === "user" && s.content.length > 0,
  );
  const titleSource =
    input.historyHint?.display?.trim() ||
    firstUserStep?.content ||
    artifacts[0]?.summary ||
    artifacts[0]?.name ||
    "";
  const title = summarizeTitle(titleSource);

  const timestamps = [
    ...steps.map((s) => s.createdAt).filter(Boolean),
    ...artifacts.map((a) => a.updatedAt ?? "").filter(Boolean),
    normalizeTimestamp(input.historyHint?.timestamp ?? ""),
  ]
    .filter(Boolean)
    .sort();

  const startedAt = timestamps[0] ?? "";
  const updatedAt = timestamps[timestamps.length - 1] ?? startedAt;

  const turnCount = steps.filter(
    (s) => s.role === "user" && s.content.length > 0,
  ).length;

  const documents: IndexDocument[] = [];

  for (let idx = 0; idx < steps.length; idx++) {
    const step = steps[idx];
    const toolNames = step.toolCalls
      ? step.toolCalls.map((t) => t.name).join(" ")
      : "";

    if (step.role === "user" && step.content) {
      documents.push({
        docId: `${input.sessionId}:idx:${idx}:step:${step.stepIndex}:user`,
        sessionId: input.sessionId,
        role: "user",
        stepIndex: step.stepIndex,
        artifactName: null,
        createdAt: step.createdAt,
        content: step.content,
        toolNames: "",
      });
    } else if (step.role === "assistant") {
      if (step.content) {
        documents.push({
          docId: `${input.sessionId}:idx:${idx}:step:${step.stepIndex}:assistant`,
          sessionId: input.sessionId,
          role: "assistant",
          stepIndex: step.stepIndex,
          artifactName: null,
          createdAt: step.createdAt,
          content: step.content,
          toolNames,
        });
      }
      if (step.thinking) {
        documents.push({
          docId: `${input.sessionId}:idx:${idx}:step:${step.stepIndex}:thinking`,
          sessionId: input.sessionId,
          role: "thinking",
          stepIndex: step.stepIndex,
          artifactName: null,
          createdAt: step.createdAt,
          content: step.thinking,
          toolNames,
        });
      }
    } else if (step.role === "tool" && step.content) {
      const capped =
        step.content.length > MAX_TOOL_INDEX_CHARS
          ? step.content.slice(0, MAX_TOOL_INDEX_CHARS)
          : step.content;
      documents.push({
        docId: `${input.sessionId}:idx:${idx}:step:${step.stepIndex}:tool`,
        sessionId: input.sessionId,
        role: "tool",
        stepIndex: step.stepIndex,
        artifactName: null,
        createdAt: step.createdAt,
        content: capped,
        toolNames: "",
      });
    }
  }

  for (const art of artifacts) {
    const body = art.summary ? `${art.name}\n${art.summary}\n\n${art.content}` : `${art.name}\n\n${art.content}`;
    documents.push({
      docId: `${input.sessionId}:artifact:${art.name}`,
      sessionId: input.sessionId,
      role: "artifact",
      stepIndex: null,
      artifactName: art.name,
      createdAt: art.updatedAt ?? updatedAt,
      content: body,
      toolNames: "",
    });
  }

  return {
    session: {
      sessionId: input.sessionId,
      surface: input.surface,
      brainDir: input.brainDir,
      transcriptPath: input.transcriptPath,
      fullTranscriptPath: input.fullTranscriptPath,
      title,
      project,
      workspace,
      startedAt,
      updatedAt,
      turnCount,
      stepCount: steps.length,
      artifactNames: artifacts.map((a) => a.name),
      fingerprint: input.fingerprint,
    },
    documents,
  };
}
