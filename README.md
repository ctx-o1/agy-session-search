# agy-session-search

Full-text search **MCP server** and **CLI** for **Google Antigravity** chat sessions, transcripts, and markdown artifacts.

Indexes your local Antigravity App/IDE (`~/.gemini/antigravity/brain/`) and Antigravity CLI (`~/.gemini/antigravity-cli/brain/`) sessions so your agents — and you — can search across past conversations by keyword, exact phrase, project/workspace, role, or date.

## Highlights

- **Zero native dependencies** — runs cleanly via `npx` on Windows, macOS, and Linux without `node-gyp` or C++ toolchains.
- **SQLite FTS5 + BM25** — uses Node's built-in `node:sqlite` FTS5 engine (Node >= 22.5) with persistent incremental caching, and automatically falls back to a built-in pure-JS Okapi BM25 engine on Node 18–22.4.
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

Restart or reload MCP servers in Antigravity (**Additional Options `...` → MCP Servers**).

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
| `read_session` | Read a bounded window of steps (`around_step` ± `context_steps`, or `start_step`..`end_step`) by full UUID or unique prefix (≥ 6 chars). Supports `full: true` to read `transcript_full.jsonl`. |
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
| `AGY_SESSION_SEARCH_DB` / `--db <path>` | Path to the SQLite FTS5 cache file (or `:memory:`). Defaults to `%LOCALAPPDATA%\agy-session-search\index.db` on Windows and `~/.cache/agy-session-search/index.db` on macOS/Linux. |
| `AGY_SEARCH_ENGINE` / `--engine <mode>` | Force `"sqlite"` (`sqlite-fts5`) or `"memory"` (`memory-bm25`). Defaults to `sqlite-fts5` on Node >= 22.5 with automatic fallback to `memory-bm25`. |

---

## Development

```bash
npm install
npm run build
npm test
```

## License

MIT
