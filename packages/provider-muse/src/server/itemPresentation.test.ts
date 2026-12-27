import { describe, expect, it } from "@effect/vitest";

import type { MuseItem } from "./protocol.ts";
import { museItemStatus, museToolPresentation } from "./itemPresentation.ts";

const item = (fields: Partial<MuseItem>): MuseItem => ({
  itemId: "native-item",
  kind: "toolCall",
  status: "completed",
  revision: 1,
  ...fields,
});

describe("Muse item presentation", () => {
  it("renders a dispatched MCP call as the target with its arguments and result", () => {
    expect(
      museToolPresentation(
        item({
          tool: "mcp__t3_code__t3_tool",
          args: JSON.stringify({ name: "preview_open", input: { reuseExistingTab: false } }),
          visibleOutput: '{"tabId":"test-tab"}',
        }),
      ),
    ).toMatchObject({
      type: "dynamic_tool",
      toolName: "t3-code.preview_open",
      input: { reuseExistingTab: false },
      output: '{"tabId":"test-tab"}',
    });
  });

  it("preserves an edit's file and exact old/new text for the shared diff UI", () => {
    expect(
      museToolPresentation(
        item({
          tool: "edit_file",
          args: JSON.stringify({ file_path: "src/index.ts", old_string: "old\n", new_string: "" }),
        }),
      ),
    ).toMatchObject({
      type: "file_change",
      status: "completed",
      fileName: "src/index.ts",
      oldStr: "old\n",
      newStr: "",
    });
  });

  it("preserves write content and provider-supplied patches", () => {
    expect(
      museToolPresentation(
        item({
          tool: "write_file",
          args: JSON.stringify({ path: "README.md", content: "Hello\n" }),
        }),
      ),
    ).toMatchObject({ type: "file_change", newStr: "Hello\n" });
    expect(
      museToolPresentation(
        item({
          tool: "apply_patch",
          args: JSON.stringify({ path: "README.md", patch: "@@ -1 +1 @@\n-old\n+new" }),
        }),
      ),
    ).toMatchObject({ type: "file_change", diffStr: "@@ -1 +1 @@\n-old\n+new" });
  });

  it.each(["rejected", "timedOut", "handedOff"])(
    "does not report native %s activity as successful",
    (status) => {
      const native = item({ tool: "search_files", status, fallbackText: "Native explanation" });
      expect(museItemStatus(native)).toBe("failed");
      expect(museToolPresentation(native)).toMatchObject({
        status: "failed",
        output: `Muse reported ${status}.\nNative explanation`,
      });
    },
  );

  it("preserves failure details and a known cancelled status", () => {
    expect(
      museToolPresentation(
        item({
          status: "failed",
          failureReason: "Permission denied",
          visibleOutput: "Partial output",
        }),
      ),
    ).toMatchObject({ status: "failed", output: "Permission denied\nPartial output" });
    expect(museItemStatus(item({ status: "cancelled" }))).toBe("cancelled");
  });

  it("shows what a command printed, not the JSON Muse wraps it in", () => {
    // Recorded from Muse Code 1.5.5.
    const ended = (more: object) =>
      JSON.stringify({ chunk_id: "exec-1-1", command: "make", description: "build", ...more });
    const shell = { tool: "bash", args: JSON.stringify({ command: "make" }) };
    expect(
      museToolPresentation(
        item({
          ...shell,
          visibleOutput: ended({
            exit_code: 0,
            terminal_status: "completed",
            output: "built\n",
            original_output_bytes: 6,
            truncated: false,
          }),
        }),
      ),
    ).toEqual({
      status: "completed",
      title: "bash",
      type: "command_execution",
      input: "make",
      output: "built\n",
      exitCode: 0,
    });
    expect(
      museToolPresentation(
        item({
          ...shell,
          status: "failed",
          failureReason: "process exited with status 3",
          visibleOutput: ended({ exit_code: 3, terminal_status: "failed", output: "no rule\n" }),
        }),
      ),
    ).toMatchObject({ output: "process exited with status 3\nno rule\n", exitCode: 3 });
    // While it runs, and a command that itself prints JSON.
    for (const printed of ["built\n", '{"output":"mine"}'])
      expect(museToolPresentation(item({ ...shell, visibleOutput: printed }))).toMatchObject({
        output: printed,
      });
  });

  it.each([
    ["update_goal", { status: "complete" }, "Marked the goal complete"],
    ["report_progress", { percent_complete: 40, current_work: "Tests" }, "Goal 40% done: Tests"],
    ["cron_create", { cron: "0 9 * * *", prompt: "Check it" }, "Scheduled a prompt: Check it"],
    ["bash_input", { session_id: 1, chars: "y\n" }, "Typed into a running command: y"],
    ["toString", {}, "toString"],
  ])("says what Muse's %s did with %o", (tool, args, title) => {
    expect(museToolPresentation(item({ tool, args: JSON.stringify(args) }))).toMatchObject({
      type: "dynamic_tool",
      toolName: tool,
      title,
    });
  });

  it("names a tool of Muse that failed", () => {
    expect(
      museToolPresentation(item({ tool: "get_goal", status: "failed", failureReason: "No goal" })),
    ).toMatchObject({ title: "get_goal: No goal" });
  });

  it("keeps the plain name of a call cut off by a lost connection", () => {
    const cut = item({ tool: "bash", status: "inProgress", visibleOutput: "half" });
    expect(museToolPresentation(cut, "failed")).toMatchObject({ title: "bash", output: "half" });
  });

  it("lists each web search hit and links a fetched page", () => {
    const search = item({
      tool: "web_search",
      args: JSON.stringify({ query: "node lts" }),
      visibleOutput: JSON.stringify({
        query: "node lts",
        results: [
          { url: "https://nodejs.org/", title: "Node.js", snippet: "Node 24 is LTS", extra: 1 },
          { url: "", title: "", snippet: "No link" },
        ],
      }),
    });
    expect(museToolPresentation(search)).toEqual({
      status: "completed",
      title: "web_search",
      type: "web_search",
      patterns: ["node lts"],
      results: [
        { url: "https://nodejs.org/", title: "Node.js", snippet: "Node 24 is LTS" },
        { snippet: "No link" },
      ],
    });
    const fetch = item({
      tool: "web_fetch",
      args: JSON.stringify({ url: "https://nodejs.org/en/about" }),
      visibleOutput: "About Node.js",
    });
    expect(museToolPresentation(fetch)).toMatchObject({
      type: "web_search",
      results: [{ url: "https://nodejs.org/en/about", snippet: "About Node.js" }],
    });
  });

  it("shows a settled workflow's result instead of its generic label", () => {
    expect(
      museToolPresentation(
        item({
          kind: "workflow",
          fallbackText: "Workflow: model-chosen generated workflow",
          finalSummary: "Both checks passed",
        }),
      ),
    ).toMatchObject({ type: "dynamic_tool", output: "Both checks passed" });
  });

  it.each(["failed", "noop"])(
    "keeps %s compaction outcomes from appearing completed",
    (outcome) => {
      expect(museItemStatus(item({ kind: "compaction", outcome }))).toBe("failed");
    },
  );
});
