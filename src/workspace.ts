import path from "node:path";
import type { ParsedStep } from "./types.js";

const IGNORED_PATH_PREFIXES = [
  "/tmp/",
  "/var/tmp/",
  "/private/tmp/",
  "/usr/",
  "/bin/",
  "/etc/",
  "/dev/",
  "/proc/",
  "/sys/",
];

const IGNORED_PATH_CONTAINS = [
  "/.gemini/",
  "/.agents/",
  "/.agent/",
  "/appdata/",
  "/program files",
  "/windows/",
  "/node_modules/",
];

const PATH_REGEXES = [
  // file:/// URLs (Windows or POSIX)
  /file:\/\/\/([A-Za-z]:\/[^\s)"'<>#]+|\/[^\s)"'<>#]+)/g,
  // Windows drive paths: d:\projects\foo or d:/projects/foo
  /\b([A-Za-z]:[\\/][^\s"'`<>|*?()\[\]{},;]+)/g,
  // POSIX absolute paths with at least 3 segments: /Users/me/projects/app/...
  /(?:^|[\s"'`=(])(\/(?:Users|home|workspace|workspaces|srv|opt|mnt|repos|projects|code|src)\/[^\s"'`<>|*?()\[\]{},;]+)/g,
];

const PATH_ARG_KEYS = new Set([
  "path",
  "cwd",
  "directorypath",
  "searchpath",
  "targetfile",
  "filepath",
  "absolutepath",
  "workdir",
  "scriptpath",
]);

function normalizePath(raw: string): string {
  let cleaned = raw
    .trim()
    .replace(/^["'`]+|["'`.,;:!?)\]]+$/g, "")
    .replace(/\\\\/g, "/")
    .replace(/\\/g, "/");

  // Decode URI components safely (for file:/// URLs)
  if (cleaned.includes("%")) {
    try {
      cleaned = decodeURIComponent(cleaned);
    } catch {
      // Keep original string if malformed percent-encoding
    }
  }

  // Strip line anchors like #L10-L20 or :12:5
  cleaned = cleaned.replace(/#L\d+(?:-L\d+)?$/i, "");
  cleaned = cleaned.replace(/:\d+(?::\d+)?$/, "");

  // Normalize Windows drive letter to lowercase for consistent grouping
  if (/^[A-Za-z]:\//.test(cleaned) && cleaned[0] !== undefined) {
    cleaned = cleaned[0].toLowerCase() + cleaned.slice(1);
  }

  // Remove trailing slash (except root "/")
  if (cleaned.length > 1 && cleaned.endsWith("/")) {
    cleaned = cleaned.replace(/\/+$/, "");
  }

  return cleaned;
}

function isIgnoredPath(normalized: string): boolean {
  const lower = normalized.toLowerCase();
  if (lower.length < 4) return true;
  if (lower.startsWith("http://") || lower.startsWith("https://")) return true;
  if (IGNORED_PATH_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
    return true;
  }
  return IGNORED_PATH_CONTAINS.some((marker) => lower.includes(marker));
}

function toProjectCandidate(normalized: string): string | null {
  if (isIgnoredPath(normalized)) return null;

  // Strip filename if last segment looks like a file (has extension) or known file
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length < 2) return null;

  const rootSeg = segments[0];
  const last = segments[segments.length - 1];
  if (!rootSeg || !last) return null;

  const isWin = /^[a-z]:$/.test(rootSeg);
  const looksLikeFile =
    /\.[a-z0-9]{1,8}$/i.test(last) ||
    /^(Makefile|Dockerfile|LICENSE|README|AGENTS\.md|GEMINI\.md)$/i.test(last);

  const dirSegments = looksLikeFile ? segments.slice(0, -1) : segments;
  if (dirSegments.length < 2) return null;

  // Recognize common project container directories (projects, repos, code, src, dev, workspace, github, work)
  const containerNames = new Set([
    "projects",
    "project",
    "repos",
    "repo",
    "code",
    "workspace",
    "workspaces",
    "dev",
    "github",
    "gitlab",
    "work",
    "sites",
    "apps",
  ]);

  const firstDir = dirSegments[0];
  for (let i = 0; i < dirSegments.length - 1; i++) {
    // Skip username segment under /Users/<name> or /home/<name>
    if (
      !isWin &&
      i === 1 &&
      firstDir !== undefined &&
      (firstDir.toLowerCase() === "users" ||
        firstDir.toLowerCase() === "home")
    ) {
      continue;
    }
    const currSeg = dirSegments[i];
    const nextSeg = dirSegments[i + 1];
    if (
      currSeg !== undefined &&
      nextSeg !== undefined &&
      containerNames.has(currSeg.toLowerCase()) &&
      !containerNames.has(nextSeg.toLowerCase())
    ) {
      const rootSegs = dirSegments.slice(0, i + 2);
      return isWin ? rootSegs.join("/") : "/" + rootSegs.join("/");
    }
  }

  // Fallback: take up to depth 3 on Windows (d:/a/b) or POSIX home (/Users/me/app), else depth 4
  const isUserHome =
    !isWin &&
    firstDir !== undefined &&
    (firstDir.toLowerCase() === "users" || firstDir.toLowerCase() === "home");
  const maxDepth = isWin || isUserHome ? 3 : 4;
  const trimmed = dirSegments.slice(0, Math.min(dirSegments.length, maxDepth));
  return isWin ? trimmed.join("/") : "/" + trimmed.join("/");
}

function extractPathsFromText(text: string): string[] {
  const found: string[] = [];
  for (const regex of PATH_REGEXES) {
    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      const candidate = match[1];
      if (candidate) {
        found.push(normalizePath(candidate));
      }
    }
  }
  return found;
}

function extractPathsFromArgs(args: Record<string, unknown> | undefined): string[] {
  if (!args) return [];
  const found: string[] = [];

  for (const [key, value] of Object.entries(args)) {
    if (typeof value !== "string") continue;
    const unquoted = value.replace(/^"|"$/g, "");
    if (PATH_ARG_KEYS.has(key.toLowerCase())) {
      const norm = normalizePath(unquoted);
      if (norm) found.push(norm);
    } else if (key.toLowerCase() === "commandline") {
      found.push(...extractPathsFromText(unquoted));
    }
  }
  return found;
}

export function projectNameFromWorkspace(workspace: string): string {
  if (!workspace) return "";
  const norm = normalizePath(workspace);
  const base = path.posix.basename(norm);
  if (!base || /^[a-z]:$/i.test(base)) return norm;
  return base;
}

export function inferWorkspace(
  steps: ParsedStep[],
  explicitWorkspace?: string,
): { workspace: string; project: string } {
  if (explicitWorkspace && explicitWorkspace.trim().length > 0) {
    const workspace = normalizePath(explicitWorkspace);
    return { workspace, project: projectNameFromWorkspace(workspace) };
  }

  const votes = new Map<string, number>();

  const addVote = (rawPath: string, weight: number) => {
    const candidate = toProjectCandidate(rawPath);
    if (!candidate) return;
    votes.set(candidate, (votes.get(candidate) ?? 0) + weight);
  };

  for (const step of steps) {
    if (step.toolCalls) {
      for (const tc of step.toolCalls) {
        for (const p of extractPathsFromArgs(tc.args)) {
          addVote(p, 3);
        }
      }
    }
    if (step.role === "user" || step.role === "assistant") {
      for (const p of extractPathsFromText(step.content)) {
        addVote(p, 1);
      }
    }
  }

  if (votes.size === 0) {
    return { workspace: "", project: "" };
  }

  // Pick the highest-scoring candidate (tie-break: shorter/cleaner root path)
  let bestWorkspace = "";
  let bestScore = -1;
  for (const [candidate, score] of votes.entries()) {
    if (
      score > bestScore ||
      (score === bestScore && candidate.length < bestWorkspace.length)
    ) {
      bestScore = score;
      bestWorkspace = candidate;
    }
  }

  return {
    workspace: bestWorkspace,
    project: projectNameFromWorkspace(bestWorkspace),
  };
}
