import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import { T3_MCP_TOOL_NAMES } from "@t3tools/shared/t3McpToolPresentation";
import { describe, expect, it } from "vite-plus/test";

import { readRun, replyKey, type RunFiles } from "./quietRunRules.ts";
import { repeatsWithinADay } from "./Schedule.ts";

const item = (fields: Record<string, unknown>) =>
  ({ status: "completed", ordinal: 1, ...fields }) as unknown as OrchestrationV2TurnItem;
const prompt = item({ type: "user_message", scheduledTaskId: "task" });
const says = (text: string, fields = {}) =>
  item({ type: "assistant_message", ordinal: 9, text, ...fields });
const looked = (
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  files: RunFiles = "unchanged",
  reply = "All fine.",
) => readRun([prompt, ...items, says(reply)], files).onlyLooked;
const command = (input: string, fields = {}) =>
  item({ type: "command_execution", input, ...fields });
const tool = (toolName: string | null, fields = {}) =>
  item({ type: "dynamic_tool", toolName, input: {}, ...fields });

describe("replies that say the same", () => {
  it.each([
    ["Nothing new at 3:05 PM ET.", "Nothing new at 11:35 AM EST."],
    ["Checked 2026-12-24T03:05:00Z: no new mail", "Checked 2026-12-25T14:35:10.250Z: no new mail"],
    ["Dec 24, 2026: all 12 checks pass", "January 2, 2027: all 14 checks pass"],
    ["No change this morning (took 3.2s)", "No change this afternoon (took 41 seconds)"],
    ["**All fine.**\n\n- 1,204 users", "All fine - 988 users"],
    ["Last mail came 5 minutes ago on Tuesday", "Last mail came 2h ago on Friday"],
    ["No new comments as of 9 am", "No new comments as of 10:30"],
  ])("%s = %s", (first, second) => {
    expect(replyKey(first)).toBe(replyKey(second));
  });

  it.each([
    ["All fine.", "One test fails."],
    ["0 failed", "3 failed"],
    ["No new mail", "New mail"],
    ["✅", "❌"],
    ["12:05", ""],
  ])("%s ≠ %s", (first, second) => {
    expect(replyKey(first)).not.toBe(replyKey(second));
  });

  it("knows an empty reply", () => {
    expect(replyKey(" \n")).toBe("");
    expect(readRun([prompt], "unchanged")).toEqual({ onlyLooked: true, reply: "" });
  });
});

describe("a run that only looked", () => {
  it("may read, search, think and run commands", () => {
    expect(
      looked([
        item({ type: "reasoning" }),
        item({ type: "todo_list" }),
        item({ type: "web_search" }),
        item({ type: "file_search" }),
        item({ type: "checkpoint", files: [] }),
        command("git log --oneline -5 && gh pr checks 12 && git merge-base main HEAD"),
        tool("Read"),
        tool("mcp__gmail__search_messages"),
        tool("mcp__t3-code__t3_thread_list"),
        tool("t3-code.preview_open"),
        tool("mcp__t3-code__t3_tool", { input: { name: "usage_limits", input: {} } }),
        item({ type: "file_change", status: "failed" }),
      ]),
    ).toBe(true);
  });

  it.each([
    ["changed a file", item({ type: "file_change" })],
    ["started a subagent", item({ type: "subagent" })],
    ["started a chat", item({ type: "thread_created" })],
    ["asked the user", item({ type: "user_input_request" })],
    ["asked for approval", item({ type: "approval_request" })],
    ["asked for a secret", item({ type: "secret_request" })],
    ["proposed a plan", item({ type: "proposed_plan" })],
    ["was written to", item({ type: "user_message" })],
    ["wrote to another chat", tool("mcp__t3-code__t3_thread_send")],
    [
      "wrote to it through the dispatcher",
      tool("t3_tool", { input: { name: "t3_thread_send", input: {} } }),
    ],
    ["delegated", tool("t3-code_delegate_task")],
    ["made a schedule", tool("mcp__t3-code__schedule_task")],
    ["made its own schedule", tool("CronCreate")],
    ["started a monitor", tool("mcp__t3-code__monitor_start")],
    ["started its own monitor", command("tail -f log", { monitor: true })],
    ["left a command running", command("sleep 900", { status: "running" })],
    ["opened a pull request", command('cd app && gh pr create --title "Fix"')],
    ["opened one with a tool", tool("mcp__github__create_pull_request")],
    ["committed", command("git -C app commit -am wip")],
    ["pushed", command("bash -lc 'git push origin main'")],
    ["used a tool without a name", tool(null)],
    ["did something this build does not know", item({ type: "brand_new" })],
  ])("not when it %s", (_what, did) => {
    expect(looked([did])).toBe(false);
  });

  it("not when its checkpoint lists files", () => {
    expect(looked([], "changed")).toBe(false);
  });

  it("is unsure about commands and outside tools where no checkpoint was taken", () => {
    expect(looked([command("ls")], "unknown")).toBe(false);
    expect(looked([tool("mcp__files__write")], "unknown")).toBe(false);
    expect(looked([item({ type: "web_search" }), tool("t3-code.search_x")], "unknown")).toBe(true);
  });

  it("not when its reply ends with a question or carries a file", () => {
    expect(looked([], "unchanged", "Nothing new. Should I keep looking?**")).toBe(false);
    expect(looked([], "unchanged", "Is it up? Yes.")).toBe(true);
    expect(
      readRun([prompt, says("Here", { attachments: [{ id: "a" }] })], "unchanged").onlyLooked,
    ).toBe(false);
  });

  it("knows which app tools only look", () => {
    const looks = [...T3_MCP_TOOL_NAMES].filter(
      (name) => !name.startsWith("preview_") && looked([tool(name)]),
    );
    for (const name of looks)
      expect(name).not.toMatch(
        /create|start|send|delegate|schedule_task|ask_user|request_(?:secret|api)|update|delete|council|workflow|organize|link|interrupt|cancel|respond/u,
      );
    expect(looks).toContain("monitor_list");
  });
});

it("asks only about schedules that run more than once a day", () => {
  const every = (everyMs: number) => repeatsWithinADay({ type: "interval", everyMs });
  expect([every(60_000), every(86_399_999), every(86_400_000)]).toEqual([true, true, false]);
  expect(repeatsWithinADay({ type: "fixed_time", timeOfDay: "09:00" })).toBe(false);
  expect(repeatsWithinADay({ type: "once", runAt: "2027-01-15T14:30:00.000Z" })).toBe(false);
  expect(repeatsWithinADay({ type: "webhook", signature: null })).toBe(false);
});
