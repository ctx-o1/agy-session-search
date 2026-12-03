import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { SessionSearchService } from "../src/service.js";
import type { EngineName } from "../src/types.js";

function createFixtureBrain(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-search-test-"));

  // Session 1: search-app project with transcript + full transcript + artifact
  const s1Dir = path.join(root, "11111111-aaaa-bbbb-cccc-000000000001");
  const s1Logs = path.join(s1Dir, ".system_generated", "logs");
  fs.mkdirSync(s1Logs, { recursive: true });

  const s1Lines = [
    {
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      created_at: "2026-11-10T10:00:00Z",
      content: "<USER_REQUEST>\nWhy is ChromaDB throwing a filelock timeout on startup?\n</USER_REQUEST>",
    },
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: "2026-11-10T10:00:05Z",
      thinking: "Investigating nonblocking writer lease in folders.py",
      tool_calls: [
        { name: "read_file", args: { Path: "d:/projects/search-app/src/app/folders.py" } },
      ],
      content: "The writer lease stays locked when a stale server process hangs. Release the lock in lifespan shutdown.",
    },
    {
      step_index: 2,
      source: "MODEL",
      type: "GENERIC",
      created_at: "2026-11-10T10:00:06Z",
      content: "RAW_TOOL_NOISE_MARKER_XYZ123 traceback line 42",
      truncated_fields: ["content"],
    },
  ];
  fs.writeFileSync(
    path.join(s1Logs, "transcript.jsonl"),
    s1Lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
  );

  const s1FullLines = [
    ...s1Lines.slice(0, 2),
    {
      ...s1Lines[2],
      content: "RAW_TOOL_NOISE_MARKER_XYZ123 FULL EXPANDED CONTENT HERE",
      truncated_fields: [],
    },
  ];
  fs.writeFileSync(
    path.join(s1Logs, "transcript_full.jsonl"),
    s1FullLines.map((l) => JSON.stringify(l)).join("\n") + "\n",
  );

  fs.writeFileSync(
    path.join(s1Dir, "implementation_plan.md"),
    "# Lock Recovery Plan\n\nSwitch to a nonblocking writer lease with automatic stale PID cleanup.\n",
  );
  fs.writeFileSync(
    path.join(s1Dir, "implementation_plan.md.metadata.json"),
    JSON.stringify({
      summary: "Plan to fix stale filelock leases",
      updatedAt: "2026-11-10T10:05:00Z",
    }),
  );

  // Session 2: different project (billing-api)
  const s2Dir = path.join(root, "22222222-aaaa-bbbb-cccc-000000000002");
  const s2Logs = path.join(s2Dir, ".system_generated", "logs");
  fs.mkdirSync(s2Logs, { recursive: true });
  fs.writeFileSync(
    path.join(s2Logs, "transcript.jsonl"),
    [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-11-20T14:00:00Z",
        content: "<USER_REQUEST>\nImplement Stripe webhook signature verification\n</USER_REQUEST>",
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-20T14:00:10Z",
        tool_calls: [
          { name: "edit_file", args: { Path: "/Users/dev/repos/billing-api/src/webhooks.ts" } },
        ],
        content: "Added HMAC SHA-256 verification using raw request body buffer.",
      },
    ]
      .map((l) => JSON.stringify(l))
      .join("\n") + "\n",
  );

  return root;
}

const engines: EngineName[] = ["sqlite-fts5", "memory-bm25"];

for (const engineName of engines) {
  describe(`SessionSearchService (${engineName})`, () => {
    let brainDir = "";
    let dbDir = "";
    let service: SessionSearchService;

    before(async () => {
      brainDir = createFixtureBrain();
      dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-search-db-"));
      service = await SessionSearchService.create({
        brainDirs: [brainDir],
        dbPath: path.join(dbDir, "index.db"),
        forceEngine: engineName,
        syncThrottleMs: 0,
      });
    });

    after(() => {
      service.close();
      fs.rmSync(brainDir, { recursive: true, force: true });
      fs.rmSync(dbDir, { recursive: true, force: true });
    });

    it("uses the requested engine and indexes both sessions", () => {
      assert.equal(service.engineName, engineName);
      const sessions = service.listSessions();
      assert.equal(sessions.length, 2);
      // Most recent first (billing-api on Nov 20 before search-app on Nov 10)
      assert.equal(sessions[0]?.project, "billing-api");
      assert.equal(sessions[1]?.project, "search-app");
      assert.deepEqual(sessions[1]?.artifactNames, ["implementation_plan.md"]);
    });

    it("searches messages and artifacts, excluding tool outputs by default", () => {
      const hits = service.search({ query: "filelock timeout" });
      assert.ok(hits.length >= 1);
      assert.equal(hits[0]?.sessionId, "11111111-aaaa-bbbb-cccc-000000000001");
      assert.equal(hits[0]?.project, "search-app");

      // Artifact match
      const artHits = service.search({ query: '"stale PID cleanup"' });
      assert.equal(artHits.length, 1);
      assert.equal(artHits[0]?.role, "artifact");
      assert.equal(artHits[0]?.artifactName, "implementation_plan.md");

      // Tool output excluded by default
      const defaultToolHits = service.search({ query: "RAW_TOOL_NOISE_MARKER_XYZ123" });
      assert.equal(defaultToolHits.length, 0);

      // Tool output found when includeTools=true
      const explicitToolHits = service.search({
        query: "RAW_TOOL_NOISE_MARKER_XYZ123",
        includeTools: true,
      });
      assert.equal(explicitToolHits.length, 1);
      assert.equal(explicitToolHits[0]?.role, "tool");

      // Thinking excluded by default, found when includeThinking=true
      assert.equal(service.search({ query: "Investigating nonblocking" }).length, 0);
      const thinkHits = service.search({
        query: "Investigating nonblocking",
        includeThinking: true,
      });
      assert.equal(thinkHits.length, 1);
      assert.equal(thinkHits[0]?.role, "thinking");
    });

    it("supports project, date, prefix, and excludeSession filters", () => {
      const billingHits = service.search({
        query: "webhook*",
        project: "billing",
      });
      assert.equal(billingHits.length, 1);
      assert.equal(billingHits[0]?.project, "billing-api");

      const wrongProject = service.search({
        query: "webhook*",
        project: "search-app",
      });
      assert.equal(wrongProject.length, 0);

      const excluded = service.search({
        query: "Stripe",
        excludeSession: "22222222-aaaa-bbbb-cccc-000000000002",
      });
      assert.equal(excluded.length, 0);

      const dateFiltered = service.search({
        query: "verification",
        since: "2026-11-15",
      });
      assert.equal(dateFiltered.length, 2);

      const beforeDate = service.search({
        query: "verification",
        until: "2026-11-15",
      });
      assert.equal(beforeDate.length, 0);
    });

    it("reads session slices by prefix ID and supports full transcript expansion", () => {
      const res = service.readSession({
        sessionId: "11111111",
        aroundStep: 1,
        contextSteps: 1,
        includeTools: true,
        full: true,
      });
      assert.ok(res);
      assert.equal(res.usedFullTranscript, true);
      assert.equal(res.steps.length, 3);
      assert.ok(res.steps[2]?.content.includes("FULL EXPANDED CONTENT HERE"));
    });

    it("reads artifacts safely and blocks path traversal", () => {
      const art = service.readArtifact("11111111", "implementation_plan.md");
      assert.ok(art);
      assert.ok(art.artifact.content.includes("stale PID cleanup"));

      const traversal = service.readArtifact("11111111", "../secret.md");
      assert.equal(traversal, null);
    });

    it("incrementally picks up new sessions and removes deleted ones", () => {
      const s3Dir = path.join(brainDir, "33333333-aaaa-bbbb-cccc-000000000003");
      const s3Logs = path.join(s3Dir, ".system_generated", "logs");
      fs.mkdirSync(s3Logs, { recursive: true });
      fs.writeFileSync(
        path.join(s3Logs, "transcript.jsonl"),
        JSON.stringify({
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          created_at: "2026-12-01T12:00:00Z",
          content: "<USER_REQUEST>\nQuantum banana debugger\n</USER_REQUEST>",
        }) + "\n",
      );

      const stats1 = service.sync(false);
      assert.equal(stats1.sessionsUpdated, 1);
      assert.equal(service.search({ query: "quantum banana" }).length, 1);

      // Duplicate step_index lines in a transcript must not cause UNIQUE doc_id conflicts
      fs.appendFileSync(
        path.join(s3Logs, "transcript.jsonl"),
        JSON.stringify({
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          created_at: "2026-12-01T12:01:00Z",
          content: "<USER_REQUEST>\nDuplicate step index retry payload\n</USER_REQUEST>",
        }) + "\n",
      );
      const statsDup = service.sync(false);
      assert.equal(statsDup.sessionsUpdated, 1);
      assert.equal(service.search({ query: "retry payload" }).length, 1);

      // No-op sync when nothing changed
      const stats2 = service.sync(false);
      assert.equal(stats2.sessionsUpdated, 0);

      // Delete session 3
      fs.rmSync(s3Dir, { recursive: true, force: true });
      const stats3 = service.sync(false);
      assert.equal(stats3.sessionsRemoved, 1);
      assert.equal(service.search({ query: "quantum banana" }).length, 0);
    });
  });
}
