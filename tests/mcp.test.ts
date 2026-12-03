import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

for (const engine of ["sqlite", "memory"]) {
  describe(`MCP stdio server & CLI end-to-end (${engine})`, () => {
    let brainDir = "";
    let dbPath = "";
    const cliPath = path.resolve(process.env.AGY_TEST_CLI_PATH ?? "dist/cli.js");

    before(() => {
      brainDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-mcp-e2e-"));
      dbPath = path.join(brainDir, "cache.db");

      const sessionDir = path.join(brainDir, "aaaaaaaa-1111-2222-3333-444444444444");
      const logsDir = path.join(sessionDir, ".system_generated", "logs");
      fs.mkdirSync(logsDir, { recursive: true });

      fs.writeFileSync(
        path.join(logsDir, "transcript.jsonl"),
        [
          {
            step_index: 0,
            source: "USER_EXPLICIT",
            type: "USER_INPUT",
            created_at: "2026-12-02T09:00:00Z",
            content: "<USER_REQUEST>\nRefactor the OAuth token refresh retry loop\n</USER_REQUEST>",
          },
          {
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            created_at: "2026-12-02T09:00:05Z",
            tool_calls: [{ name: "edit_file", args: { Path: "d:/projects/authbox/src/oauth.ts" } }],
            content: "Added exponential backoff with jitter when refresh_token returns HTTP 429.",
          },
        ]
          .map((x) => JSON.stringify(x))
          .join("\n") + "\n",
      );

      fs.writeFileSync(
        path.join(sessionDir, "walkthrough.md"),
        "# OAuth Retry Walkthrough\n\nVerified 429 backoff behavior with unit tests.\n",
      );
    });

    after(() => {
      fs.rmSync(brainDir, { recursive: true, force: true });
    });

    it("exposes tools over MCP stdio and answers search/list/read/artifact calls", async () => {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [cliPath, "serve", "--dir", brainDir, "--db", dbPath, "--engine", engine],
      });
      const client = new Client({ name: "e2e-test-client", version: "1.0.0" });

      await client.connect(transport);
      try {
        const tools = await client.listTools();
        const names = tools.tools.map((t) => t.name).sort();
        assert.deepEqual(names, [
          "list_sessions",
          "read_artifact",
          "read_session",
          "reindex_sessions",
          "search_sessions",
        ]);
        const byName = new Map(tools.tools.map((t) => [t.name, t]));
        assert.equal(byName.get("search_sessions")?.annotations?.readOnlyHint, true);
        assert.equal(byName.get("list_sessions")?.annotations?.readOnlyHint, true);
        assert.equal(byName.get("read_session")?.annotations?.readOnlyHint, true);
        assert.equal(byName.get("read_artifact")?.annotations?.readOnlyHint, true);
        assert.equal(byName.get("reindex_sessions")?.annotations?.readOnlyHint, false);

        const searchRes = await client.callTool({
          name: "search_sessions",
          arguments: { query: "exponential backoff", project: "authbox" },
        });
        const searchText = (searchRes.content as Array<{ text: string }>)[0]?.text ?? "";
        assert.ok(searchText.includes("aaaaaaaa-1111-2222-3333-444444444444"));
        assert.ok(searchText.includes("authbox"));

        const readRes = await client.callTool({
          name: "read_session",
          arguments: { session_id: "aaaaaaaa", around_step: 1 },
        });
        const readText = (readRes.content as Array<{ text: string }>)[0]?.text ?? "";
        assert.ok(readText.includes("HTTP 429"));

        const artRes = await client.callTool({
          name: "read_artifact",
          arguments: { session_id: "aaaaaaaa", name: "walkthrough.md" },
        });
        const artText = (artRes.content as Array<{ text: string }>)[0]?.text ?? "";
        assert.ok(artText.includes("OAuth Retry Walkthrough"));

        const listRes = await client.callTool({ name: "list_sessions", arguments: { project: "authbox" } });
        assert.ok((listRes.content as Array<{ text: string }>)[0]?.text.includes("aaaaaaaa-1111-2222-3333-444444444444"));
        const reindexRes = await client.callTool({ name: "reindex_sessions", arguments: { force: true } });
        assert.ok((reindexRes.content as Array<{ text: string }>)[0]?.text.includes("Sessions indexed: 1"));
        const invalidRes = await client.callTool({ name: "search_sessions", arguments: { query: "backoff", limit: -1 } });
        assert.equal(invalidRes.isError, true);
        const traversalRes = await client.callTool({ name: "read_artifact", arguments: { session_id: "aaaaaaaa", name: "../secret.md" } });
        assert.equal(traversalRes.isError, true);
      } finally {
        await client.close();
      }
    });

    it("runs CLI search and list commands cleanly", () => {
      const out = execFileSync(
        process.execPath,
        [cliPath, "search", "exponential backoff", "--dir", brainDir, "--db", dbPath, "--engine", engine, "--json"],
        { encoding: "utf8" },
      );
      const parsed = JSON.parse(out) as Array<{ project: string; sessionId: string }>;
      assert.equal(parsed.length, 1);
      assert.equal(parsed[0]?.project, "authbox");
      const listed = execFileSync(process.execPath, [cliPath, "list", "--dir", brainDir, "--db", dbPath, "--engine", engine, "--json"], { encoding: "utf8" });
      assert.equal(JSON.parse(listed).length, 1);
    });
  });
}
