import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { after, before, describe, it } from "node:test";
import { getDefaultBrainRoots, getDefaultDbPath } from "../src/discovery.js";
import { SessionSearchService } from "../src/service.js";
import { parseTranscriptText } from "../src/parser.js";
import { dateBound } from "../src/dates.js";
import type { EngineName } from "../src/types.js";

describe("release regressions", () => {
  it("skips JSON primitives, arrays, and unrelated objects in transcripts", () => {
    const text = [null, 42, true, [], {}, "hello", { content: "valid", type: "USER_INPUT" }]
      .map((value) => JSON.stringify(value)).join("\n");
    assert.deepEqual(parseTranscriptText(text).map((s) => s.content), ["valid"]);
  });

  it("normalizes inclusive date bounds and rejects invalid dates", () => {
    assert.equal(dateBound("2026-12-02", true), "2026-12-02T23:59:59.999Z");
    assert.equal(dateBound("2026-12-02T10:30:00+05:30"), "2026-12-02T05:00:00.000Z");
    assert.throws(() => dateBound("2026-02-30"), /Invalid ISO/);
    assert.throws(() => dateBound("yesterday"), /Invalid ISO/);
  });

  it("isolates default cache paths for different configured roots", () => {
    // Explicit DB overrides deliberately take precedence over root scoping.
    if (process.env.AGY_SESSION_SEARCH_DB) return;
    const roots = getDefaultBrainRoots(["one", "two"]);
    assert.notEqual(getDefaultDbPath(roots), getDefaultDbPath(getDefaultBrainRoots(["three"])));
    assert.equal(getDefaultDbPath(roots), getDefaultDbPath([...roots].reverse()));
  });

  it("rejects invalid CLI numeric and enum arguments before opening a database", () => {
    for (const args of [
      ["--limit", "NaN"],
      ["--offset", "-1"],
      ["--offset", ""],
      ["--around", "1.5"],
      ["--around", ""],
      ["--role", "typo"],
      ["--role", ""],
      ["--surface", "typo"],
      ["--surface", ""],
      ["--db", ""],
      ["--dir", "--json"],
    ]) {
      const result = spawnSync(process.execPath, [path.resolve("dist/cli.js"), "list", ...args], { encoding: "utf8" });
      assert.equal(result.status, 1, args.join(" "));
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /agy-session-search error:/);
    }
  });
});

for (const engine of ["sqlite-fts5", "memory-bm25"] as EngineName[]) {
  describe(`search and cache regressions (${engine})`, () => {
    let root: string;
    let service: SessionSearchService;
    let sessionDir: string;
    let historyFile: string;
    const sessionId = "abcdef12-1111-2222-3333-444444444444";

    before(async () => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-regressions-"));
      sessionDir = path.join(root, sessionId);
      const logs = path.join(sessionDir, ".system_generated", "logs");
      fs.mkdirSync(logs, { recursive: true });
      const contents = ["alpha", "beta gamma", "beta delta", "auth service", "alpha beta gamma", "foobar", "src other file py", "src/file.py", ...Array<string>(150).fill("filler")];
      fs.writeFileSync(path.join(logs, "transcript.jsonl"), "null\n" + contents.map((content, step_index) => JSON.stringify({
        step_index, type: "USER_INPUT", content, created_at: "2026-12-02T10:30:00+05:30",
      })).join("\n"));
      historyFile = path.join(root, "history.jsonl");
      fs.writeFileSync(historyFile, JSON.stringify({ sessionId, workspace: "/repos/old-project", display: "Old title" }));
      service = await SessionSearchService.create({ roots: [{ dir: root, surface: "custom", historyFile }], dbPath: path.join(root, "index.db"), forceEngine: engine, syncThrottleMs: 0 });
    });

    after(() => {
      service?.close();
      if (root) fs.rmSync(root, { recursive: true, force: true });
    });

    const stepsFor = (query: string) => service.search({ query }).map((h) => h.stepIndex).sort((a, b) => a! - b!);

    it("preserves OR branches with phrases, prefixes, and repeated operators", () => {
      assert.deepEqual(stepsFor('alpha OR "beta gamma"'), [0, 1, 4]);
      assert.deepEqual(stepsFor('auth* OR "beta gamma"'), [1, 3, 4]);
      assert.deepEqual(stepsFor("alpha OR OR delta OR"), [0, 2, 4]);
      assert.deepEqual(stepsFor('"OR" alpha'), []);
      assert.deepEqual(stepsFor('"foo"'), []);
      assert.deepEqual(stepsFor("src/file.py"), [7]);
      assert.deepEqual(stepsFor('"!!!"'), []);
    });

    it("includes the entire until day and compares timezone offsets correctly", () => {
      assert.equal(service.search({ query: "alpha", since: "2026-12-02T05:00:00Z", until: "2026-12-02" }).length, 2);
      assert.equal(service.search({ query: "alpha", since: "2026-12-02T05:00:01Z" }).length, 0);
      assert.equal(service.listSessions({ until: "2026-12-02" }).length, 1);
      assert.throws(() => service.search({ query: "???", since: "not-a-date" }), /Invalid ISO/);
    });

    it("treats SQL wildcard characters as literal filter and session prefix text", () => {
      assert.deepEqual(service.listSessions({ project: "%" }), []);
      assert.deepEqual(service.search({ query: "alpha", project: "_" }), []);
      assert.equal(service.getSession("abcdef%"), null);
    });

    it("bounds omitted and oversized read windows", () => {
      assert.equal(service.readSession({ sessionId })?.steps.length, 11);
      assert.equal(service.readSession({ sessionId, startStep: 20 })?.steps[0]?.stepIndex, 20);
      assert.equal(service.readSession({ sessionId, startStep: 0, endStep: 9999 })?.steps.length, 101);
      assert.equal(service.readSession({ sessionId, aroundStep: 15, contextSteps: 2 })?.steps.length, 5);
      assert.equal(service.readSession({ sessionId, aroundStep: 70, contextSteps: 999 })?.steps[0]?.stepIndex, 20);
    });

    it("refreshes history hints, metadata sidecars, and newly available full transcripts", () => {
      fs.writeFileSync(historyFile, JSON.stringify({ sessionId, workspace: "/repos/new-project", display: "New title" }));
      assert.equal(service.listSessions({ project: "new-project" })[0]?.title, "New title");
      fs.writeFileSync(path.join(sessionDir, "task.md"), "Task body");
      service.sync();
      fs.writeFileSync(path.join(sessionDir, "task.md.metadata.json"), JSON.stringify({ summary: "sidecarneedle", updatedAt: "2026-12-02T05:00:00Z" }));
      assert.equal(service.search({ query: "sidecarneedle" }).length, 1);
      fs.writeFileSync(path.join(sessionDir, ".system_generated", "logs", "transcript_full.jsonl"), JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "expandedneedle" }));
      assert.equal(service.readSession({ sessionId, full: true })?.steps[0]?.content, "expandedneedle");
    });

    it("reopens a cache and preserves indexed results", async () => {
      service.close();
      service = await SessionSearchService.create({ roots: [{ dir: root, surface: "custom", historyFile }], dbPath: path.join(root, "index.db"), forceEngine: engine, syncThrottleMs: 0 });
      assert.equal(service.listSessions({ project: "new-project" })[0]?.title, "New title");
      assert.equal(service.search({ query: "sidecarneedle" }).length, 1);
      assert.equal(service.sync().sessionsUpdated, 0);
      if (engine === "sqlite-fts5" && process.platform !== "win32") {
        assert.equal(fs.statSync(path.join(root, "index.db")).mode & 0o777, 0o600);
      }
    });
  });
}
