import { describe, expect, it } from "vite-plus/test";

import {
  claudeSkillInvocation,
  classifyToolActivity,
  collectToolFilePaths,
  deriveToolActivityPresentation,
  dynamicToolTitle,
  dynamicToolSurface,
  formatReadToolLabel,
  formatSearchToolLabel,
  mergeToolActivityData,
} from "./toolActivity.ts";

describe("toolActivity", () => {
  it("normalizes command tools to a stable ran-command label", () => {
    expect(
      deriveToolActivityPresentation({
        itemType: "command_execution",
        title: "Terminal",
        detail: "Terminal",
        data: {
          command: "bun run lint",
        },
        fallbackSummary: "Terminal",
      }),
    ).toEqual({
      summary: "Ran command",
      detail: "bun run lint",
    });
  });

  it("uses structured file paths for read-file tools when available", () => {
    expect(
      deriveToolActivityPresentation({
        itemType: "dynamic_tool_call",
        title: "Read File",
        detail: "Read File",
        data: {
          kind: "read",
          locations: [{ path: "/tmp/app.ts" }],
        },
        fallbackSummary: "Read File",
      }),
    ).toEqual({
      summary: "Read /tmp/app.ts",
    });
  });

  it("drops duplicated generic read-file detail when no path is available", () => {
    expect(
      deriveToolActivityPresentation({
        itemType: "dynamic_tool_call",
        title: "Read File",
        detail: "Read File",
        data: {
          kind: "read",
          rawInput: {},
        },
        fallbackSummary: "Read File",
      }),
    ).toEqual({
      summary: "Read file",
    });
  });

  it("classifies from kind and toolName without sniffing titles", () => {
    expect(classifyToolActivity({ data: { kind: "read" } })).toBe("read");
    expect(classifyToolActivity({ data: { toolName: "Grep" } })).toBe("search");
    expect(classifyToolActivity({ data: { toolName: "Read" } })).toBe("read");
    for (const toolName of ["github.read_file", "mongodb.find", "mcp__github__read_file"]) {
      expect(classifyToolActivity({ data: { toolName } })).toBe("other");
    }
    expect(classifyToolActivity({ title: "Find", data: {} })).toBe("other");
  });

  it("classifies Claude search tools ahead of their broad file-read request kind", () => {
    for (const toolName of ["Glob", "Grep", "LS"]) {
      expect(classifyToolActivity({ requestKind: "file-read", data: { toolName } })).toBe("search");
    }
    expect(classifyToolActivity({ requestKind: "file-read", data: { toolName: "Read" } })).toBe(
      "read",
    );
  });

  it("formats read and search labels from structured input", () => {
    expect(formatReadToolLabel("src/env.ts")).toBe("Read src/env.ts");
    expect(formatReadToolLabel("src/env.ts", 2)).toBe("Read src/env.ts +2 more");
    expect(formatReadToolLabel("")).toBe("Read file");
    expect(
      formatSearchToolLabel({
        input: { pattern: "TODO", path: "apps/web" },
      }),
    ).toBe("Searched TODO in web");
    expect(
      formatSearchToolLabel({
        input: { glob: "*.ts", path: "/tmp/t3chat-new" },
      }),
    ).toBe("Searched files *.ts in t3chat-new");
    expect(
      formatSearchToolLabel({ rawInput: {}, input: { pattern: "TODO", path: "apps/web" } }),
    ).toBe("Searched TODO in web");
    expect(formatSearchToolLabel({ input: { globPattern: "*.tsx", path: "apps/web" } })).toBe(
      "Searched files *.tsx in web",
    );
    expect(
      formatSearchToolLabel({ input: { pattern: "TODO", glob: "*.ts", path: "apps/web" } }),
    ).toBe("Searched TODO in web");
  });

  it("keeps bare filenames from explicit path fields", () => {
    expect(collectToolFilePaths({ input: { file_path: "README" } })).toEqual(["README"]);
  });

  it("keeps the previous rawInput when a later update is empty and replaces it otherwise", () => {
    expect(
      mergeToolActivityData({ rawInput: { path: "src/a.ts" } }, { rawInput: {}, kind: "read" }),
    ).toEqual({
      rawInput: { path: "src/a.ts" },
      kind: "read",
    });
    expect(
      mergeToolActivityData({ rawInput: { path: "src/a.ts" } }, { rawInput: { startLine: 4 } }),
    ).toEqual({ rawInput: { startLine: 4 } });
    expect(
      mergeToolActivityData(
        { rawInput: { path: "src/a.ts" }, title: "Read" },
        { rawInput: null, title: null },
      ),
    ).toEqual({});
  });

  it.each([
    ["ToolSearch", { query: "select:WebFetch,Monitor" }, "Looked up tools: WebFetch, Monitor"],
    ["ToolSearch", { query: "+slack send" }, "Looked up tools: +slack send"],
    [
      "ScheduleWakeup",
      { delaySeconds: 1200, reason: "Waiting for\nthe tests" },
      "Wakes up in 20 min: Waiting for the tests",
    ],
    ["ScheduleWakeup", { delaySeconds: 60 }, "Wakes up in 60 s"],
    ["ScheduleWakeup", { stop: true }, "Stopped waking up again"],
    ["ReportFindings", { findings: [{ file: "a.ts" }] }, "Reported 1 finding"],
    ["ReportFindings", { findings: [] }, "Reported no findings"],
    ["EnterWorktree", { path: "/tmp/fix" }, "Moved to a worktree: /tmp/fix"],
    ["EnterWorktree", {}, "Moved to a new worktree"],
    ["SendMessage", { to: "a1", summary: "Rerun the tests" }, "Sent a message: Rerun the tests"],
    ["SubagentHandback", { message: "The whole report" }, "Handed over its report"],
    ["CronCreate", { prompt: "x".repeat(300) }, `Scheduled a prompt: ${"x".repeat(119)}…`],
    ["TaskStop", undefined, "Stopped background work"],
    ["ExitPlanMode", {}, "Handed in its plan"],
    ["toString", {}, undefined],
    ["Workflow", {}, undefined],
  ])("says what Claude's %s did with %o", (toolName, input, expected) => {
    expect(dynamicToolTitle(toolName, input)).toBe(expected);
  });

  it("replaces raw tool names in lists without inputs", () => {
    expect(dynamicToolTitle("ExitPlanMode", undefined, "ExitPlanMode")).toBe("Handed in its plan");
    expect(dynamicToolTitle("ToolSearch", null, " toolsearch ")).toBe("Looked up tools");
  });

  it("keeps the title made from an input that a list leaves out", () => {
    expect(dynamicToolTitle("ToolSearch", undefined, "Looked up tools: Monitor")).toBe(
      "Looked up tools: Monitor",
    );
  });

  it.each(["cua_repl.js", "node_repl.js", "js"])("uses the action title for %s", (toolName) => {
    expect(dynamicToolTitle(toolName, { title: " Read the current T3 desktop window " })).toBe(
      "Read the current T3 desktop window",
    );
    const fallback = toolName === "cua_repl.js" ? "Computer use" : "Run JavaScript";
    expect(dynamicToolTitle(toolName, { title: " " })).toBe(fallback);
    expect(dynamicToolTitle(toolName, { title: 123 })).toBe(fallback);
    expect(dynamicToolTitle(toolName, {})).toBe(fallback);
    expect(dynamicToolTitle(toolName, { code: "await sky.get_app_state(app);" })).toBe(
      "Computer use",
    );
  });

  it("keeps a retained action title but replaces raw REPL names", () => {
    expect(dynamicToolTitle("js", {}, "Read the window")).toBe("Read the window");
    expect(dynamicToolTitle("js", { title: "Inspect the window" }, "Read the window")).toBe(
      "Inspect the window",
    );
    expect(dynamicToolTitle("js", { code: "await sky.click(app);" }, "Js")).toBe("Computer use");
    expect(dynamicToolTitle("node_repl.js", {}, "Node_repl.js")).toBe("Run JavaScript");
  });

  it("recognizes computer-use REPL calls before result metadata exists", () => {
    expect(dynamicToolSurface("cua_repl.js", {})).toBe("computer");
    for (const name of ["node_repl.js", "js"]) {
      expect(dynamicToolSurface(name, { code: "await sky.get_app_state(app);" })).toBe("computer");
      expect(dynamicToolSurface(name, { code: "const sky = await import('@oai/sky');" })).toBe(
        "computer",
      );
      expect(dynamicToolSurface(name, { code: "await fs.readFile(path);" })).toBeUndefined();
    }
    expect(dynamicToolSurface("github.js", { code: "await sky.click(app);" })).toBeUndefined();
  });

  it("leaves ordinary tool titles in their arguments", () => {
    expect(dynamicToolTitle("github.create_issue", { title: "Issue title" })).toBeUndefined();
  });

  it("titles Claude skill calls with the skill they load", () => {
    expect(dynamicToolTitle("Skill", { skill: "full-send" })).toBe("Skill: full-send");
    expect(claudeSkillInvocation("Skill", { skill: "claude-api", args: " pricing " })).toEqual({
      name: "claude-api",
      args: "pricing",
    });
    expect(dynamicToolTitle("Skill", { skill: " " })).toBeUndefined();
    expect(dynamicToolTitle("Read", { skill: "full-send" })).toBeUndefined();
  });

  it("extracts Antigravity Path and absolute_path tool inputs", () => {
    expect(collectToolFilePaths({ input: { Path: "/repo/src/app.ts", StartLine: 1 } })).toEqual([
      "/repo/src/app.ts",
    ]);
    expect(collectToolFilePaths({ input: { absolute_path: "/repo/src/view.tsx" } })).toEqual([
      "/repo/src/view.tsx",
    ]);
  });
});
