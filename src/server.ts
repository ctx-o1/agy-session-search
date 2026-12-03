import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { SessionSearchService } from "./service.js";
import type { ReadSessionResult, SearchHit, SessionRecord } from "./types.js";

function loadPackageVersion(): string {
  try {
    let dir = path.dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 4; i++) {
      const candidate = path.join(dir, "package.json");
      if (fs.existsSync(candidate)) {
        const pkg = JSON.parse(fs.readFileSync(candidate, "utf8")) as {
          name?: string;
          version?: string;
        };
        if (pkg.name === "agy-session-search" && pkg.version) {
          return pkg.version;
        }
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // Fall back if package.json cannot be read
  }
  return "0.0.0";
}

export const PACKAGE_VERSION = loadPackageVersion();

function formatTimestamp(iso: string): string {
  if (!iso) return "unknown";
  return iso.replace("T", " ").replace(/\.\d+Z$/, "Z");
}

function formatSearchHits(hits: SearchHit[], query: string): string {
  if (hits.length === 0) {
    return `No matching Antigravity sessions found for query: ${query}`;
  }

  const lines: string[] = [
    `Found ${hits.length} match${hits.length === 1 ? "" : "es"} for "${query}":`,
    "",
  ];

  hits.forEach((hit, idx) => {
    const loc =
      hit.role === "artifact" && hit.artifactName
        ? `artifact:${hit.artifactName}`
        : `step ${hit.stepIndex ?? "?"} (${hit.role})`;
    const proj = hit.project ? ` | project: ${hit.project}` : "";
    lines.push(
      `${idx + 1}. [${hit.sessionId}] ${hit.sessionTitle}`,
    );
    lines.push(
      `   ${loc}${proj} | ${hit.surface} | ${formatTimestamp(hit.createdAt)} | score: ${hit.score}`,
    );
    lines.push(`   ${hit.snippet}`);
    lines.push("");
  });

  lines.push(
    "Tip: call `read_session` with `session_id` and `around_step` (or `read_artifact` for artifact hits) to inspect full context.",
  );

  return lines.join("\n").trim();
}

function formatSessionList(sessions: SessionRecord[]): string {
  if (sessions.length === 0) {
    return "No Antigravity sessions found matching the given filters.";
  }

  const lines: string[] = [
    `Showing ${sessions.length} session${sessions.length === 1 ? "" : "s"} (most recently updated first):`,
    "",
  ];

  sessions.forEach((s, idx) => {
    const proj = s.project ? ` | project: ${s.project}` : "";
    const arts =
      s.artifactNames.length > 0
        ? ` | artifacts: ${s.artifactNames.join(", ")}`
        : "";
    lines.push(`${idx + 1}. [${s.sessionId}] ${s.title}`);
    lines.push(
      `   updated: ${formatTimestamp(s.updatedAt)}${proj} | ${s.surface} | turns: ${s.turnCount}, steps: ${s.stepCount}${arts}`,
    );
    if (s.workspace) {
      lines.push(`   workspace: ${s.workspace}`);
    }
    lines.push("");
  });

  return lines.join("\n").trim();
}

function formatReadSession(result: ReadSessionResult): string {
  const { session, steps, totalSteps, returnedRange, usedFullTranscript } =
    result;
  const header = [
    `# Session ${session.sessionId}`,
    `Title: ${session.title}`,
    session.project ? `Project: ${session.project} (${session.workspace})` : "",
    `Surface: ${session.surface} | Updated: ${formatTimestamp(session.updatedAt)} | Total steps: ${totalSteps}${usedFullTranscript ? " (full transcript)" : ""}`,
    session.artifactNames.length > 0
      ? `Artifacts: ${session.artifactNames.join(", ")}`
      : "",
    returnedRange
      ? `Showing steps ${returnedRange.start}..${returnedRange.end} (${steps.length} displayed)`
      : "No matching steps in requested range.",
    "",
  ]
    .filter(Boolean)
    .join("\n");

  if (steps.length === 0) return header;

  const body = steps
    .map((step) => {
      const parts: string[] = [
        `--- [step ${step.stepIndex} | ${step.role} | ${formatTimestamp(step.createdAt)}] ---`,
      ];
      if (step.thinking) {
        parts.push(`<thinking>\n${step.thinking}\n</thinking>`);
      }
      if (step.toolCalls && step.toolCalls.length > 0) {
        const calls = step.toolCalls.map((t) => t.name).join(", ");
        parts.push(`Tools called: ${calls}`);
      }
      if (step.content) {
        parts.push(step.content);
      }
      return parts.join("\n");
    })
    .join("\n\n");

  return `${header}\n${body}`;
}

export function createMcpServer(service: SessionSearchService): McpServer {
  const server = new McpServer({
    name: "agy-session-search",
    version: PACKAGE_VERSION,
  });

  server.registerTool(
    "search_sessions",
    {
      title: "Search Antigravity Sessions",
      description:
        "Full-text BM25 search across local Google Antigravity chat sessions, transcripts, and markdown artifacts. Supports keywords, \"exact phrases\", prefix*, and project/date/role filters. Excludes noisy tool outputs by default unless include_tools=true.",
      inputSchema: {
        query: z
          .string()
          .min(1)
          .describe("Search query (supports keywords, \"exact phrases\", prefix*, and OR)."),
        project: z
          .string()
          .optional()
          .describe("Optional project name or workspace path substring filter (e.g. 'my-project')."),
        role: z
          .enum(["all", "user", "assistant", "artifact", "thinking", "tool"])
          .optional()
          .describe("Restrict search to a specific role. Defaults to 'all' (user + assistant + artifact)."),
        include_tools: z
          .boolean()
          .optional()
          .describe("Include raw tool outputs in 'all' search (default: false)."),
        include_thinking: z
          .boolean()
          .optional()
          .describe("Include model thinking summaries in 'all' search (default: false)."),
        surface: z
          .enum(["all", "app", "cli", "custom"])
          .optional()
          .describe("Filter by Antigravity surface: 'app' (desktop/IDE), 'cli' (agy), 'custom', or 'all'."),
        since: z
          .string()
          .optional()
          .describe("ISO date or timestamp lower bound (e.g. '2026-11-01')."),
        until: z
          .string()
          .optional()
          .describe("ISO date or timestamp upper bound."),
        exclude_session: z
          .string()
          .optional()
          .describe("Session ID to exclude from results (e.g. current conversation ID)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Maximum number of search hits to return (default: 10, max: 50)."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (args) => {
      const hits = service.search({
        query: args.query,
        project: args.project,
        role: args.role,
        includeTools: args.include_tools,
        includeThinking: args.include_thinking,
        surface: args.surface,
        since: args.since,
        until: args.until,
        excludeSession: args.exclude_session,
        limit: args.limit,
      });

      return {
        content: [{ type: "text", text: formatSearchHits(hits, args.query) }],
      };
    },
  );

  server.registerTool(
    "list_sessions",
    {
      title: "List Antigravity Sessions",
      description:
        "List recent Google Antigravity chat sessions with their title, inferred project/workspace, timestamps, turn count, and artifact names.",
      inputSchema: {
        project: z
          .string()
          .optional()
          .describe("Filter by project name or workspace path substring."),
        surface: z
          .enum(["all", "app", "cli", "custom"])
          .optional()
          .describe("Filter by Antigravity surface: 'app', 'cli', 'custom', or 'all'."),
        since: z.string().optional().describe("ISO date lower bound."),
        until: z.string().optional().describe("ISO date upper bound."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Max sessions to return (default: 20)."),
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Pagination offset (default: 0)."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (args) => {
      const sessions = service.listSessions({
        project: args.project,
        surface: args.surface,
        since: args.since,
        until: args.until,
        limit: args.limit,
        offset: args.offset,
      });

      return {
        content: [{ type: "text", text: formatSessionList(sessions) }],
      };
    },
  );

  server.registerTool(
    "read_session",
    {
      title: "Read Antigravity Session",
      description:
        "Read a slice of turns/steps from a specific Antigravity session. Defaults to 11 steps, with at most 101 per call. Use `around_step` (from a search hit) or `start_step`/`end_step`. Continue with start_step set to the last returned step + 1.",
      inputSchema: {
        session_id: z
          .string()
          .min(1)
          .describe("Session UUID (or unique prefix of at least 6 characters)."),
        around_step: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Center the returned window around this step index."),
        context_steps: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Number of steps before and after `around_step` (default: 5)."),
        start_step: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Inclusive lower step index bound."),
        end_step: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Inclusive upper step index bound."),
        include_tools: z
          .boolean()
          .optional()
          .describe("Include tool output steps and tool call names (default: false)."),
        include_thinking: z
          .boolean()
          .optional()
          .describe("Include model thinking summaries (default: false)."),
        max_chars_per_step: z
          .number()
          .int()
          .min(200)
          .max(50000)
          .optional()
          .describe("Truncate individual steps beyond this many characters (default: 4000)."),
        full: z
          .boolean()
          .optional()
          .describe("Read transcript_full.jsonl instead of compact transcript.jsonl (default: false)."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (args) => {
      const result = service.readSession({
        sessionId: args.session_id,
        aroundStep: args.around_step,
        contextSteps: args.context_steps,
        startStep: args.start_step,
        endStep: args.end_step,
        includeTools: args.include_tools,
        includeThinking: args.include_thinking,
        maxCharsPerStep: args.max_chars_per_step,
        full: args.full,
      });

      if (!result) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Session not found: ${args.session_id}`,
            },
          ],
        };
      }

      return {
        content: [{ type: "text", text: formatReadSession(result) }],
      };
    },
  );

  server.registerTool(
    "read_artifact",
    {
      title: "Read Session Artifact",
      description:
        "List or read markdown artifacts (such as implementation_plan.md, task.md, walkthrough.md) saved inside an Antigravity session.",
      inputSchema: {
        session_id: z
          .string()
          .min(1)
          .describe("Session UUID (or unique prefix of at least 6 characters)."),
        name: z
          .string()
          .optional()
          .describe("Artifact filename (e.g. 'implementation_plan.md'). Omit to list all artifacts in the session."),
        max_chars: z
          .number()
          .int()
          .min(500)
          .max(100000)
          .optional()
          .describe("Maximum characters to return (default: 20000)."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (args) => {
      if (!args.name) {
        const listed = service.listArtifacts(args.session_id);
        if (!listed) {
          return {
            isError: true,
            content: [{ type: "text", text: `Session not found: ${args.session_id}` }],
          };
        }
        if (listed.artifacts.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: `Session ${listed.session.sessionId} has no markdown artifacts.`,
              },
            ],
          };
        }
        const text = [
          `Artifacts in session ${listed.session.sessionId} (${listed.session.title}):`,
          "",
          ...listed.artifacts.map((a) => {
            const summary = a.summary ? ` — ${a.summary}` : "";
            return `- ${a.name} (${a.sizeChars} chars, updated ${formatTimestamp(a.updatedAt ?? "")})${summary}`;
          }),
        ].join("\n");
        return { content: [{ type: "text", text }] };
      }

      const found = service.readArtifact(
        args.session_id,
        args.name,
        args.max_chars,
      );
      if (!found) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Artifact "${args.name}" not found in session ${args.session_id}.`,
            },
          ],
        };
      }

      const header = [
        `# ${found.artifact.name} (session ${found.session.sessionId})`,
        found.artifact.summary ? `Summary: ${found.artifact.summary}` : "",
        found.artifact.updatedAt
          ? `Updated: ${formatTimestamp(found.artifact.updatedAt)}`
          : "",
        "",
      ]
        .filter(Boolean)
        .join("\n");

      return {
        content: [{ type: "text", text: `${header}\n${found.artifact.content}` }],
      };
    },
  );

  server.registerTool(
    "reindex_sessions",
    {
      title: "Reindex Antigravity Sessions",
      description:
        "Incrementally sync (or force rebuild) the local Antigravity session search index and return index statistics.",
      inputSchema: {
        force: z
          .boolean()
          .optional()
          .describe("If true, clears and rebuilds the entire index from scratch (default: false)."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (args) => {
      const stats = service.sync(Boolean(args.force));
      const text = [
        `Reindex complete (${stats.elapsedMs}ms).`,
        `Engine: ${stats.engine}`,
        stats.dbPath ? `Index DB: ${stats.dbPath}` : "Index DB: in-memory",
        `Roots scanned: ${stats.roots.join(", ")}`,
        `Sessions indexed: ${stats.sessionsIndexed} (updated: ${stats.sessionsUpdated}, removed: ${stats.sessionsRemoved})`,
        `Documents indexed: ${stats.documentsIndexed}`,
      ].join("\n");
      return { content: [{ type: "text", text }] };
    },
  );

  return server;
}

export async function runStdioServer(
  service: SessionSearchService,
): Promise<void> {
  const server = createMcpServer(service);
  const transport = new StdioServerTransport();
  const prevOnClose = server.server.onclose;
  server.server.onclose = () => {
    try {
      prevOnClose?.();
    } finally {
      service.close();
    }
  };
  try {
    await server.connect(transport);
  } catch (err) {
    service.close();
    throw err;
  }
}
