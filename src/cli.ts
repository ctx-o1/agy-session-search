#!/usr/bin/env node
import process from "node:process";
import { PACKAGE_VERSION, runStdioServer } from "./server.js";
import { SessionSearchService } from "./service.js";
import type { EngineName, SearchRoleFilter, Surface } from "./types.js";

interface ParsedFlags {
  positionals: string[];
  dirs: string[];
  db?: string;
  engine?: EngineName;
  project?: string;
  role?: SearchRoleFilter;
  surface?: "all" | Surface;
  since?: string;
  until?: string;
  excludeSession?: string;
  limit?: number;
  offset?: number;
  start?: number;
  end?: number;
  around?: number;
  context?: number;
  tools: boolean;
  thinking: boolean;
  full: boolean;
  force: boolean;
  json: boolean;
  help: boolean;
  version: boolean;
}

function parseArgs(argv: string[]): ParsedFlags {
  const flags: ParsedFlags = {
    positionals: [],
    dirs: [],
    tools: false,
    thinking: false,
    full: false,
    force: false,
    json: false,
    help: false,
    version: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    const next = (): string => {
      const val = argv[i + 1];
      if (val === undefined || val.startsWith("--")) {
        throw new Error(`Missing value for flag ${arg}`);
      }
      i++;
      return val;
    };
    const nextInt = (): number => {
      const raw = next().trim();
      if (!raw) {
        throw new Error(`Missing numeric value for flag ${arg}`);
      }
      return Number(raw);
    };

    switch (arg) {
      case "--":
        flags.positionals.push(...argv.slice(i + 1));
        i = argv.length;
        break;
      case "-h":
      case "--help":
        flags.help = true;
        break;
      case "-v":
      case "--version":
        flags.version = true;
        break;
      case "--dir":
        flags.dirs.push(next());
        break;
      case "--db":
        flags.db = next();
        break;
      case "--engine": {
        const v = next().toLowerCase();
        if (v === "sqlite" || v === "sqlite-fts5") flags.engine = "sqlite-fts5";
        else if (v === "memory" || v === "memory-bm25") flags.engine = "memory-bm25";
        else throw new Error(`Unknown engine "${v}". Use "sqlite" or "memory".`);
        break;
      }
      case "-p":
      case "--project":
        flags.project = next();
        break;
      case "--role":
        flags.role = next() as SearchRoleFilter;
        break;
      case "--surface":
        flags.surface = next() as "all" | Surface;
        break;
      case "--since":
        flags.since = next();
        break;
      case "--until":
        flags.until = next();
        break;
      case "--exclude":
        flags.excludeSession = next();
        break;
      case "-n":
      case "--limit":
        flags.limit = nextInt();
        break;
      case "--offset":
        flags.offset = nextInt();
        break;
      case "--start":
        flags.start = nextInt();
        break;
      case "--end":
        flags.end = nextInt();
        break;
      case "--around":
        flags.around = nextInt();
        break;
      case "--context":
        flags.context = nextInt();
        break;
      case "--tools":
        flags.tools = true;
        break;
      case "--thinking":
        flags.thinking = true;
        break;
      case "--full":
        flags.full = true;
        break;
      case "--force":
        flags.force = true;
        break;
      case "--json":
        flags.json = true;
        break;
      default:
        if (arg.startsWith("-")) {
          throw new Error(`Unknown flag: ${arg}`);
        }
        flags.positionals.push(arg);
        break;
    }
  }

  for (const key of ["limit", "offset", "start", "end", "around", "context"] as const) {
    const value = flags[key];
    const min = key === "limit" || key === "context" ? 1 : 0;
    if (value !== undefined && (!Number.isSafeInteger(value) || value < min)) {
      throw new Error(`--${key} must be an integer >= ${min}`);
    }
  }
  if (flags.db !== undefined && !flags.db.trim()) {
    throw new Error("--db must not be empty");
  }
  if (flags.role !== undefined && !["all", "user", "assistant", "artifact", "thinking", "tool"].includes(flags.role)) {
    throw new Error(`Unknown role: ${flags.role}`);
  }
  if (flags.surface !== undefined && !["all", "app", "cli", "custom"].includes(flags.surface)) {
    throw new Error(`Unknown surface: ${flags.surface}`);
  }
  if (flags.start !== undefined && flags.end !== undefined && flags.end < flags.start) {
    throw new Error("--end must be >= --start");
  }
  return flags;
}

const HELP_TEXT = `agy-session-search v${PACKAGE_VERSION}
Full-text search MCP server & CLI for Google Antigravity chat sessions and artifacts.

USAGE:
  agy-session-search [serve]                  Start MCP stdio server (default)
  agy-session-search search <query> [flags]   Search sessions from the terminal
  agy-session-search list [flags]             List recent sessions
  agy-session-search read <session-id> [flags] Read steps from a session
  agy-session-search artifact <session-id> [name] List or read session artifacts
  agy-session-search reindex [--force]        Sync or rebuild the search index
  agy-session-search stats                    Show index statistics

COMMON FLAGS:
  --dir <path>         Custom Antigravity brain directory (repeatable)
  --db <path>          SQLite FTS5 cache DB path (or ":memory:")
  --engine <mode>      Force search engine: "sqlite" or "memory"
  -p, --project <str>  Filter by project name or workspace path
  --surface <kind>     Filter by surface: app | cli | custom | all
  --role <role>        Filter search by role: all | user | assistant | artifact | thinking | tool
  --since <iso>        ISO date lower bound (e.g. 2026-11-01)
  --until <iso>        ISO date upper bound
  --exclude <id>       Exclude a session ID from search results
  -n, --limit <num>    Max results (default: 10 for search, 20 for list)
  --offset <num>       Pagination offset for list (default: 0)
  --tools              Include tool outputs
  --thinking           Include model thinking summaries
  --around <step>      Center read window around a step index
  --context <num>      Steps before and after --around (default: 5)
  --start / --end <n>  Step range bounds for read
  --full               Read transcript_full.jsonl when available
  --force              Force full index rebuild (for reindex)
  --json               Output machine-readable JSON
  -h, --help           Show this help
  -v, --version        Show version
`;

async function main(): Promise<void> {
  const flags = parseArgs(process.argv.slice(2));

  if (flags.help) {
    process.stdout.write(HELP_TEXT);
    return;
  }

  if (flags.version) {
    process.stdout.write(`${PACKAGE_VERSION}\n`);
    return;
  }

  const command = flags.positionals[0] ?? "serve";

  const service = await SessionSearchService.create({
    brainDirs: flags.dirs.length > 0 ? flags.dirs : undefined,
    dbPath: flags.db,
    forceEngine: flags.engine,
  });

  if (command === "serve") {
    const shutdown = () => {
      service.close();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    try {
      await runStdioServer(service);
    } catch (err) {
      service.close();
      throw err;
    }
    return;
  }

  try {
    switch (command) {
      case "search": {
        const query = flags.positionals.slice(1).join(" ").trim();
        if (!query) {
          throw new Error('Usage: agy-session-search search "<query>"');
        }
        const hits = service.search({
          query,
          project: flags.project,
          role: flags.role,
          includeTools: flags.tools,
          includeThinking: flags.thinking,
          surface: flags.surface,
          since: flags.since,
          until: flags.until,
          excludeSession: flags.excludeSession,
          limit: flags.limit,
        });
        if (flags.json) {
          process.stdout.write(`${JSON.stringify(hits, null, 2)}\n`);
        } else if (hits.length === 0) {
          process.stdout.write(`No matches for "${query}".\n`);
        } else {
          for (const [idx, hit] of hits.entries()) {
            const loc =
              hit.role === "artifact" && hit.artifactName
                ? `artifact:${hit.artifactName}`
                : `step ${hit.stepIndex ?? "?"} (${hit.role})`;
            const proj = hit.project ? ` [${hit.project}]` : "";
            process.stdout.write(
              `${idx + 1}. ${hit.sessionId.slice(0, 8)}${proj} ${hit.sessionTitle}\n`,
            );
            process.stdout.write(
              `   ${loc} | ${hit.createdAt} | score=${hit.score}\n`,
            );
            process.stdout.write(`   ${hit.snippet}\n\n`);
          }
        }
        break;
      }

      case "list": {
        const sessions = service.listSessions({
          project: flags.project,
          surface: flags.surface,
          since: flags.since,
          until: flags.until,
          limit: flags.limit,
          offset: flags.offset,
        });
        if (flags.json) {
          process.stdout.write(`${JSON.stringify(sessions, null, 2)}\n`);
        } else if (sessions.length === 0) {
          process.stdout.write("No sessions found.\n");
        } else {
          for (const s of sessions) {
            const proj = s.project ? `[${s.project}] ` : "";
            process.stdout.write(
              `${s.sessionId.slice(0, 8)}  ${s.updatedAt.slice(0, 19).replace("T", " ")}  ${proj}${s.title}\n`,
            );
          }
        }
        break;
      }

      case "read": {
        const sessionId = flags.positionals[1];
        if (!sessionId) {
          throw new Error("Usage: agy-session-search read <session-id>");
        }
        const res = service.readSession({
          sessionId,
          startStep: flags.start,
          endStep: flags.end,
          aroundStep: flags.around,
          contextSteps: flags.context,
          includeTools: flags.tools,
          includeThinking: flags.thinking,
          full: flags.full,
        });
        if (!res) {
          throw new Error(`Session not found: ${sessionId}`);
        }
        if (flags.json) {
          process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        } else {
          process.stdout.write(`# ${res.session.sessionId} — ${res.session.title}\n`);
          if (res.session.workspace) {
            process.stdout.write(`Workspace: ${res.session.workspace}\n`);
          }
          process.stdout.write("\n");
          for (const step of res.steps) {
            process.stdout.write(
              `--- [step ${step.stepIndex} | ${step.role} | ${step.createdAt}] ---\n`,
            );
            if (step.thinking) {
              process.stdout.write(`<thinking>\n${step.thinking}\n</thinking>\n`);
            }
            if (step.toolCalls && step.toolCalls.length > 0) {
              process.stdout.write(
                `Tools called: ${step.toolCalls.map((t) => t.name).join(", ")}\n`,
              );
            }
            process.stdout.write(`${step.content}\n\n`);
          }
        }
        break;
      }

      case "artifact": {
        const sessionId = flags.positionals[1];
        const name = flags.positionals[2];
        if (!sessionId) {
          throw new Error("Usage: agy-session-search artifact <session-id> [name]");
        }
        if (!name) {
          const listed = service.listArtifacts(sessionId);
          if (!listed) throw new Error(`Session not found: ${sessionId}`);
          if (flags.json) {
            process.stdout.write(`${JSON.stringify(listed.artifacts, null, 2)}\n`);
          } else if (listed.artifacts.length === 0) {
            process.stdout.write("No artifacts in session.\n");
          } else {
            for (const a of listed.artifacts) {
              process.stdout.write(`${a.name} (${a.sizeChars} chars)\n`);
            }
          }
        } else {
          const art = service.readArtifact(sessionId, name);
          if (!art) {
            throw new Error(`Artifact "${name}" not found in session ${sessionId}`);
          }
          if (flags.json) {
            process.stdout.write(`${JSON.stringify(art.artifact, null, 2)}\n`);
          } else {
            process.stdout.write(`${art.artifact.content}\n`);
          }
        }
        break;
      }

      case "reindex": {
        const stats = service.sync(flags.force);
        process.stdout.write(`${JSON.stringify(stats, null, 2)}\n`);
        break;
      }

      case "stats": {
        const stats = service.getStats();
        process.stdout.write(`${JSON.stringify(stats, null, 2)}\n`);
        break;
      }

      default:
        throw new Error(`Unknown command "${command}". Run with --help for usage.`);
    }
  } finally {
    service.close();
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`agy-session-search error: ${message}\n`);
  process.exit(1);
});
