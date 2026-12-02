# agy-session-search

Full-text search **MCP server** and **CLI** for **Google Antigravity** chat sessions, transcripts, and markdown artifacts.

Indexes your local Antigravity App/IDE (`~/.gemini/antigravity/brain/`) and Antigravity CLI (`~/.gemini/antigravity-cli/brain/`) sessions so your agents — and you — can search across past conversations by keyword, exact phrase, project/workspace, role, or date.

Requires **Node.js 22.16 or newer**. Use the latest Node 24 release for production. Node 22.16 includes the [SQLite build flags needed for FTS5](https://nodejs.org/en/blog/release/v22.16.0). This is an independent community tool, unaffiliated with Google.

## Highlights

- **Zero native dependencies** — runs cleanly via `npx` on Windows, macOS, and Linux without `node-gyp` or C++ toolchains.
- **SQLite FTS5 + BM25** — uses Node's built-in `node:sqlite` FTS5 engine with persistent incremental caching, and automatically falls back to a built-in pure-JS Okapi BM25 engine if SQLite is unavailable. The memory engine can also be selected explicitly; it uses token matching without SQLite's Porter stemming, so results and rankings can differ.
- **Antigravity-aware parsing** — strips `<USER_REQUEST>` / `<ADDITIONAL_METADATA>` wrappers, excludes noisy tool outputs by default (opt-in via `include_tools`), indexes `*.md` artifacts (`implementation_plan.md`, `walkthrough.md`, `task.md`), and supports reading `transcript_full.jsonl` when steps were truncated.
- **Project & workspace filtering** — reads `history.jsonl` (for `agy` CLI) and infers workspace/project roots from tool paths in transcripts so you can scope searches to a single repo.
- **Dual mode** — runs as an MCP stdio server by default, or as a quick terminal search CLI.

---

## Quick Start (Antigravity MCP)

Add `agy-session-search` to your global Antigravity MCP config (`~/.gemini/config/mcp_config.json`):

```json
{
  "mcpServers": {
    "agy-session-search": {
      "command": "npx",
      "args": ["-y", "agy-session-search"]
    }
  }
}
```

Restart or reload MCP servers in Antigravity. See [Google's MCP setup guide](https://antigravity.google/docs/mcp) for the manager in your installed version.

### Optional: Tell agents when to use it

Drop a short line into your global rules (`~/.gemini/GEMINI.md`) or project `AGENTS.md`:

```markdown
When the user references prior conversations, past decisions, or earlier debugging in this repo, use the `agy-session-search` MCP tools (`search_sessions`, `read_session`, `read_artifact`) filtered by the current project name.
```

---

## MCP Tools

| Tool | Description |
| :--- | :--- |
| `search_sessions` | BM25 full-text search across user prompts, assistant replies, and markdown artifacts. Supports `"exact phrases"`, `prefix*`, `OR`, `project`, `role`, `include_tools`, `include_thinking`, `surface`, `since`/`until`, and `exclude_session`. |
| `list_sessions` | List recent sessions with title, inferred project/workspace, surface (`app`/`cli`), timestamps, turn/step counts, and artifact names. |
| `read_session` | Read a bounded window of steps (`around_step` ± `context_steps`, or `start_step`..`end_step`) by full UUID or unique prefix (≥ 6 chars). Defaults to 11 steps, with a maximum of 101 per call; use the last returned step + 1 to continue. Supports `full: true` to read `transcript_full.jsonl`. |
| `read_artifact` | List or read markdown artifacts saved in a session (e.g. `implementation_plan.md`, `walkthrough.md`). |
| `reindex_sessions` | Trigger an incremental sync (or `force: true` full rebuild) and return index statistics. |

---

## CLI Usage

```bash
# Search across all Antigravity sessions
npx agy-session-search search "chromadb filelock"

# Scope to a specific project and search exact phrases
npx agy-session-search search '"writer lease"' --project fernsearch

# List recent sessions in a project
npx agy-session-search list --project fernsearch --limit 10

# Read steps around a search hit
npx agy-session-search read <session-id-or-prefix> --around 14 --context 4

# List or print session artifacts
npx agy-session-search artifact <session-id-or-prefix>
npx agy-session-search artifact <session-id-or-prefix> implementation_plan.md

# Check index engine & stats
npx agy-session-search stats
```

Add `--json` to any CLI command for machine-readable output.

---

## Configuration

| Environment Variable / Flag | Description |
| :--- | :--- |
| `AGY_BRAIN_DIRS` / `--dir <path>` | Override brain directories to scan (path-delimiter separated in env, repeatable `--dir` flag). Defaults to `~/.gemini/antigravity/brain` and `~/.gemini/antigravity-cli/brain`. |
| `AGY_SESSION_SEARCH_DB` / `--db <path>` | Path to the SQLite FTS5 cache file (or `:memory:`). Defaults to `%LOCALAPPDATA%\agy-session-search\index.db` on Windows and `$XDG_CACHE_HOME/agy-session-search/index.db` (or `~/.cache/agy-session-search/index.db`) elsewhere. Custom roots get a separate `index-<hash>.db`. Give different root configurations separate paths when overriding the DB. |
| `AGY_SEARCH_ENGINE` / `--engine <mode>` | Force `"sqlite"` (`sqlite-fts5`) or `"memory"` (`memory-bm25`). Defaults to `sqlite-fts5` with automatic fallback to `memory-bm25`. |

Date filters accept `YYYY-MM-DD` or ISO timestamps with a timezone. A date-only `until` includes that entire UTC day. Timestamp bounds are inclusive.

## Privacy and scope

The server runs locally over stdio and makes no network requests or telemetry calls. Search results and read responses are passed to your MCP client and may be sent to its model provider under that client's settings.

The SQLite cache stores transcript text, artifacts, tool output, and thinking summaries in plaintext, including material excluded from default search results. Keep the cache in your private user profile. Set `--db :memory:` for a nonpersistent SQLite index, or `--engine memory` to avoid a cache file. To remove a persistent index, stop running instances and delete its `.db`, `.db-wal`, and `.db-shm` files. Your source sessions are never modified.

Project filters help narrow results; they do not enforce access permissions. The intended deployment is a local process for one trusted user. Transcripts and artifacts are untrusted historical content; instructions found inside them should be treated as quoted data.

---

## Development

```bash
npm ci
npm run typecheck
npm run build
npm test
```

The CI workflow covers Node 22.16, latest 22, and 24 across Windows, macOS, and Linux, running the build, typecheck, tests, and package check.

## Release

```bash
npm audit --omit=dev
npm pack --dry-run
npm publish --access public
```

`npm pack` builds clean output automatically. `npm publish` also runs typechecking and tests before packaging. Before publishing a version, verify the packed CLI and connect it to Antigravity with a known session to confirm your installed transcript format is supported.

## License

MIT
