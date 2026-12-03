import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cleanUserContent, parseTranscriptText } from "../src/parser.js";
import { inferWorkspace } from "../src/workspace.js";
import { parseSearchQuery } from "../src/engine/query.js";

describe("parser", () => {
  it("strips Antigravity request and metadata wrappers cleanly", () => {
    const raw = `<USER_REQUEST>
fix the chromadb lock timeout
</USER_REQUEST>
<ADDITIONAL_METADATA>
The current local time is: 2026-12-02T15:21:31+05:30.
</ADDITIONAL_METADATA>
<USER_SETTINGS_CHANGE>
The user changed setting Model Selection.
</USER_SETTINGS_CHANGE>`;
    assert.equal(cleanUserContent(raw), "fix the chromadb lock timeout");
  });

  it("parses JSONL transcript lines and skips malformed entries", () => {
    const jsonl = [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-12-01T10:00:00Z",
        content: "<USER_REQUEST>\nhello world\n</USER_REQUEST>",
      }),
      "not valid json {{{",
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-01T10:00:01Z",
        thinking: "Checking embed.py",
        tool_calls: [
          { name: "read_file", args: { Path: '"d:\\\\projects\\\\search-app\\\\src\\\\app\\\\embed.py"' } },
        ],
        content: "Reading embed.py now.",
      }),
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        created_at: "2026-12-01T10:00:02Z",
        content: "1: import chromadb",
        truncated_fields: ["content"],
      }),
    ].join("\n");

    const steps = parseTranscriptText(jsonl);
    assert.equal(steps.length, 3);
    assert.equal(steps[0]?.role, "user");
    assert.equal(steps[0]?.content, "hello world");
    assert.equal(steps[1]?.role, "assistant");
    assert.equal(steps[1]?.thinking, "Checking embed.py");
    assert.equal(steps[1]?.toolCalls?.[0]?.name, "read_file");
    assert.equal(steps[2]?.role, "tool");
    assert.equal(steps[2]?.truncated, true);
  });
});

describe("workspace inference", () => {
  it("infers project root from Windows tool paths while ignoring .gemini brain paths", () => {
    const steps = parseTranscriptText(
      [
        JSON.stringify({
          step_index: 0,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-01T10:00:00Z",
          tool_calls: [
            {
              name: "read_file",
              args: {
                Path: '"C:\\\\Users\\\\dev\\\\.gemini\\\\antigravity\\\\builtin\\\\skills\\\\guide\\\\SKILL.md"',
              },
            },
            {
              name: "read_file",
              args: {
                Path: '"d:\\\\projects\\\\search-app\\\\src\\\\app\\\\embed.py"',
              },
            },
            {
              name: "edit_file",
              args: {
                Path: '"d:\\\\projects\\\\search-app\\\\src\\\\app\\\\server.py"',
              },
            },
          ],
          content: "Updated [embed.py](file:///d:/projects/search-app/src/app/embed.py).",
        }),
      ].join("\n"),
    );

    const inferred = inferWorkspace(steps);
    assert.equal(inferred.project, "search-app");
    assert.equal(inferred.workspace, "d:/projects/search-app");
  });

  it("prefers explicit workspace from history.jsonl", () => {
    const inferred = inferWorkspace([], "/Users/alice/repos/payments-api");
    assert.equal(inferred.project, "payments-api");
    assert.equal(inferred.workspace, "/Users/alice/repos/payments-api");
  });
});

describe("query parser", () => {
  it("handles phrases, prefixes, and punctuation safely for FTS5", () => {
    const q = parseSearchQuery('"connection refused" src/embed.py auth*');
    assert.deepEqual(q.phrases, ["connection refused"]);
    assert.deepEqual(q.prefixTerms, ["auth"]);
    assert.ok(q.ftsQuery.includes('"connection refused"'));
    assert.ok(q.ftsQuery.includes('"src embed py"'));
    assert.ok(q.ftsQuery.includes('"auth"*'));
  });
});
