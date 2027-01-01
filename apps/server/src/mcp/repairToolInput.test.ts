import { expect, it } from "vite-plus/test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";

import { toolInputReader } from "./repairToolInput.ts";
import { CardToolkit } from "./toolkits/cards/tools.ts";
import { DeviceToolkit } from "./toolkits/device/tools.ts";
import { DelegateTaskTool, OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { PreviewToolkit } from "./toolkits/preview/tools.ts";
import { ProjectListToolkit } from "./toolkits/project/tools.ts";
import { PendingRequestToolkit, ThreadSearchToolkit } from "./toolkits/thread/tools.ts";
import { XPostToolkit } from "./toolkits/xPost/tools.ts";

const tools = OrchestratorToolkit.tools;
const toolInputRepairer = (tool: Tool.Any) => {
  const read = toolInputReader(tool);
  return (sent: unknown) => read(sent).input;
};
const delegate = toolInputRepairer(DelegateTaskTool);
const read = toolInputRepairer(tools.t3_thread_read);
const evaluate = toolInputRepairer(PreviewToolkit.tools.preview_evaluate);
const act = toolInputRepairer(PreviewToolkit.tools.preview_act);

it.each([
  // What failed in real use: wrong parameter types on t3_thread_read.
  [
    read,
    { threadId: "t", limit: "20", fromEnd: "false" },
    { threadId: "t", limit: 20, fromEnd: false },
  ],
  [
    read,
    { thread_id: "t", ThreadID: "u", max_chars_per_item: 500 },
    { threadId: "t", ThreadID: "u", maxCharsPerItem: 500 },
  ],
  [
    read,
    { threadId: 42, view: "Messages", query: null, limit: "" },
    { threadId: "42", view: "messages", query: null },
  ],
  // A read asked for more than one page holds gets a full page.
  [
    read,
    { threadId: "t", limit: 500, maxCharsPerItem: "999999" },
    { threadId: "t", limit: 100, maxCharsPerItem: 50_000 },
  ],
  // delegate_task: near-miss choices, and structures sent as text.
  [
    delegate,
    { task: "x", isolation: "none", mode: "background", role: "Reviewer" },
    { task: "x", isolation: "shared", mode: "async", role: "review" },
  ],
  [
    delegate,
    { task: "x", isolation: "work-tree", withEdits: "True" },
    { task: "x", isolation: "worktree", withEdits: true },
  ],
  [
    delegate,
    { task: "x", attachmentPaths: '["/a.png"]' },
    { task: "x", attachmentPaths: ["/a.png"] },
  ],
  [
    delegate,
    { task: "x", attachmentPaths: "/a.png", role: "" },
    { task: "x", attachmentPaths: ["/a.png"] },
  ],
  [
    delegate,
    { task: "x", target: '{"model":"m","userNamedModel":"true"}' },
    { task: "x", target: { model: "m", userNamedModel: true } },
  ],
  [
    toolInputRepairer(tools.team_board),
    { post: '{"kind":"Claim","text":"mine","files":"src/a.ts"}' },
    { post: { kind: "claim", text: "mine", files: ["src/a.ts"] } },
  ],
  // The argument names of other browser tools.
  [evaluate, { function: "() => 1" }, { expression: "() => 1" }],
  [act, { action: "click", ref: "ab12-e3" }, { action: "click", locator: "ab12-e3" }],
])("repairs what the schema would reject: %#", (repair, sent, expected) => {
  expect(repair(sent)).toEqual(expected);
});

const allTools: Readonly<Record<string, Tool.Any>> = {
  ...tools,
  ...PreviewToolkit.tools,
  ...ProjectListToolkit.tools,
  ...CardToolkit.tools,
  ...DeviceToolkit.tools,
  ...XPostToolkit.tools,
  ...PendingRequestToolkit.tools,
  ...ThreadSearchToolkit.tools,
};

const decoders = Object.fromEntries(
  Object.entries(allTools).map(([name, tool]) => [
    name,
    Schema.decodeUnknownOption(tool.parametersSchema as Schema.Codec<unknown, unknown>),
  ]),
);

/** What an agent that has only seen other programs' tools sends, and the call it means. */
it.each<[string, unknown, unknown]>([
  // Names from another tool of ours, from an answer, or from another program's subagent tool.
  ["delegate_task", { description: "t", prompt: "p" }, { task: "p", title: "t" }],
  ["delegate_task", { task: "p", description: "t" }, { task: "p", title: "t" }],
  ["delegate_task", { task: "p", run_in_background: true }, { task: "p", mode: "async" }],
  ["delegate_task", { task: "p", worktree: true }, { task: "p", isolation: "worktree" }],
  [
    "delegate_task",
    { task: "p", background: true, mode: "parallel" },
    { task: "p", mode: "async" },
  ],
  [
    "monitor_start",
    { command: "make", description: "Build", requestId: "job" },
    { command: "make", description: "Build", clientRequestId: "job" },
  ],
  ["t3_pending_request_read", { request_id: "card" }, { requestId: "card" }],
  ["t3_thread_read", { taskId: "t", nextPosition: 9 }, { threadId: "t", afterPosition: 9 }],
  ["task_status", { threadId: "t", timeoutMs: 5 }, { taskId: "t", waitForChangeMs: 5 }],
  ["task_status", { team: true, cursor: 12 }, { team: 12 }],
  ["task_status", { team: true, nextCursor: "12" }, { team: 12 }],
  ["task_status", { team: "true", cursor: "12" }, { team: 12 }],
  ["t3_project_list", { nextCursor: "20" }, { cursor: 20 }],
  ["t3_thread_list", { status: "running" }, { statuses: ["running"] }],
  ["t3_thread_search", { search: "blue door" }, { query: "blue door" }],
  ["scheduled_task_runs", { scheduledTaskId: "s" }, { id: "s" }],
  ["schedule_task", { id: "s", enabled: false }, { scheduledTaskId: "s", enabled: false }],
  // A field sent beside the object it belongs in.
  [
    "delegate_task",
    { task: "p", provider: "claude", model: "m" },
    { task: "p", target: { providerInstanceId: "claude", model: "m" } },
  ],
  [
    "create_threads",
    { threads: [{ message: "p", model: "m" }] },
    { threads: [{ prompt: "p", target: { model: "m" } }] },
  ],
  ["preview_navigate", { port: 3000 }, { target: { kind: "environment-port", port: 3000 } }],
  // An entry without its list, and a word for an entry with one thing to say.
  [
    "ask_user",
    { question: "Which?", options: ["a", "b"] },
    { questions: [{ question: "Which?", options: [{ label: "a" }, { label: "b" }] }] },
  ],
  [
    "council",
    { prompt: "q", models: ["a", "b"] },
    { question: "q", members: [{ model: "a" }, { model: "b" }] },
  ],
  // One of several kinds of schedule.
  [
    "schedule_task",
    { prompt: "p", schedule: { type: "interval", everyMs: "3600000" } },
    { prompt: "p", schedule: { type: "interval", everyMs: 3_600_000 } },
  ],
  [
    "schedule_task",
    { prompt: "p", schedule: { type: "weekly", time: "09:00", days: ["Mon", "friday"] } },
    { prompt: "p", schedule: { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 5] } },
  ],
  [
    "schedule_task",
    { prompt: "p", schedule: { runAt: "2027-01-15T14:30:00-05:00" } },
    { prompt: "p", schedule: { type: "once", runAt: "2027-01-15T19:30:00.000Z" } },
  ],
  // Actions with another name.
  [
    "preview_act",
    { action: "fill", locator: "e1", text: "x" },
    { action: "type", clear: true, locator: "e1", text: "x" },
  ],
  ["preview_resize", { width: 800, height: 600 }, { mode: "freeform", width: 800, height: 600 }],
  ["preview_dialog", { action: "dismiss" }, { accept: false }],
  ["qa_sandbox", { action: "start", cwd: "/repo" }, { action: "start", repositoryPath: "/repo" }],
  ["qa_sandbox", { action: "stop", sandboxId: "one" }, { action: "stop", id: "one" }],
  ["device_open", { udid: "sim" }, { deviceId: "sim" }],
  ["device_screenshot", { id: "sim", hostId: "host" }, { deviceId: "sim", hostId: "host" }],
  [
    "device_close",
    { serial: "emulator", shutdown: "true" },
    { deviceId: "emulator", shutdown: true },
  ],
])("reads %s %j", (name, sent, meant) => {
  const tool = allTools[name]!;
  expect(toolInputReader(tool)(sent)).toEqual({ input: meant });
  expect(Option.isSome(decoders[name]!(meant))).toBe(true);
});

it("takes fields a model filled in with nothing as not sent", () => {
  for (const [name, sent] of [
    ["delegate_task", { task: "p", priority: null, subagent_type: "", tags: [], extra: {} }],
    ["qa_sandbox", { action: "start", repositoryPath: "/repo", id: "" }],
    ["qa_sandbox", { action: "status", id: "", repositoryPath: "/repo", seed: "" }],
  ] as const) {
    const { input, problem } = toolInputReader(allTools[name]!)(sent);
    expect(problem).toBeUndefined();
    expect(Option.isSome(decoders[name]!(input))).toBe(true);
  }
});

it("never turns a scoped QA stop into stopping all sandboxes", () => {
  const stop = (target: object) => decoders.qa_sandbox!({ action: "stop", ...target });
  expect(Option.isSome(stop({}))).toBe(true);
  expect(Option.isNone(stop({ repositoryPath: "/repo" }))).toBe(true);
  expect(Option.isNone(stop({ seed: "chat" }))).toBe(true);
  expect(Option.isNone(stop({ id: " " }))).toBe(true);
});

it("accepts explicit catch-up for one-shot schedules and keeps the fixed-time choice", () => {
  const scheduleTask = toolInputReader(tools.schedule_task);
  const once = { type: "once", runAt: "2027-01-15T14:30:00Z" };
  expect(scheduleTask({ schedule: { ...once, runMissed: true } })).toEqual({
    input: { schedule: once },
  });
  expect(scheduleTask({ schedule: { ...once, runMissed: false } }).note).toContain("runMissed");
  for (const runMissed of [false, true]) {
    const schedule = { type: "fixed_time", timeOfDay: "09:00", runMissed };
    expect(scheduleTask({ schedule })).toEqual({ input: { schedule } });
  }
});

it.each<[string, unknown, string]>([
  ["delegate_task", { task: "p", isolation: "shared", worktree: true }, "isolation"],
  ["delegate_task", { task: "p", background: false, mode: "async" }, "mode"],
  ["delegate_task", { task: "p", wait: true, background: true }, "mode"],
  ["preview_act", { action: "fill", selector: "input", text: "x", clear: false }, "clear"],
  ["preview_dialog", { action: "dismiss", accept: true }, "accept"],
])("refuses conflicting shortcuts for %s %j", (name, sent, field) => {
  expect(toolInputReader(allTools[name]!)(sent).problem).toContain(field);
});

it("names what a call sent in vain, once, with what is taken there", () => {
  const note = (name: string, sent: unknown) => toolInputReader(allTools[name]!)(sent).note;
  expect(note("search_x", { query: "x", since: "2027", max: 5 })).toBe(
    "Not an argument: since, max. search_x takes query, deep.",
  );
  const option = { label: "a", value: "1" };
  expect(note("ask_user", { questions: [{ question: "q", options: [option, option] }] })).toBe(
    "Not an argument: value. ask_user.questions.options takes label, description, image.",
  );
  // Answers by question id, and what agent programs add for themselves.
  expect(
    note("t3_pending_request_respond", { threadId: "t", requestId: "r", answers: { q: "a" } }),
  ).toBeUndefined();
  expect(note("task_status", { taskId: "t", toolSummary: "Looking", _meta: {} })).toBeUndefined();
});

it("leaves a card as it was sent, because the app draws it from that", () => {
  const card = toolInputReader(allTools.show_card!);
  expect(card({ Title: "a" }).input).toEqual({ Title: "a" });
  expect(card({ title: "a", text: "b" }).note).toContain("Not an argument: text.");
});

it("leaves input alone when it is valid or its meaning is not certain", () => {
  for (const [repair, input] of [
    [read, { threadId: "123", query: "true" }],
    [read, { threadId: "t", limit: "many", view: "everything", fromEnd: "yes" }],
    [delegate, { task: '{"goal":"x"}', role: "wizard", attachmentPaths: "/a.png, /b.png" }],
    [delegate, "not an object"],
    [evaluate, { expression: " " }],
    [evaluate, { expression: "1", script: "2" }],
    [act, { action: "type", text: " spaced ", locator: "#a", ref: "ab12-e3" }],
    [delegate, undefined],
    [delegate, { task: "x", prompt: "y" }],
    [delegate, { task: "x", target: { model: "a" }, model: "b" }],
    [toolInputRepairer(tools.schedule_task), { prompt: "x", schedule: { every: "hour" } }],
    // A date that does not exist must not become one that does.
    [
      toolInputRepairer(tools.schedule_task),
      { prompt: "x", schedule: { type: "once", runAt: "2027-02-31T14:30:00Z" } },
    ],
    [
      toolInputRepairer(tools.schedule_task),
      { prompt: "x", schedule: { type: "once", runAt: "2027-02-31T14:30:00-05:00" } },
    ],
    // A time without its zone is not ours to guess.
    [
      toolInputRepairer(tools.schedule_task),
      { prompt: "x", schedule: { type: "once", runAt: "2027-01-15T14:30:00" } },
    ],
  ] as const)
    expect(repair(input)).toEqual(input);
});

it("caps only page sizes and waits, never a number that sets what the work does", () => {
  const command = { command: "make", description: "build", timeoutMs: 90_000_000 };
  expect(toolInputRepairer(tools.monitor_start)(command)).toEqual(command);
  const Write = Tool.make("write", {
    parameters: Schema.Struct({ everyMs: Schema.Int.check(Schema.isLessThanOrEqualTo(10)) }),
  });
  expect(toolInputRepairer(Write)({ everyMs: 50 })).toEqual({ everyMs: 50 });
});

it("cannot be steered into an object's prototype", () => {
  const repaired = delegate(JSON.parse('{"task":"x","__proto__":{"role":"review"}}')) as object;
  expect(Object.getPrototypeOf(repaired)).toBe(Object.prototype);
  expect((repaired as { role?: string }).role).toBeUndefined();

  // Synonym lookups must never resolve Object.prototype properties like "constructor".
  expect(delegate({ task: "x", role: "constructor", mode: "constructor" })).toEqual({
    task: "x",
    role: "constructor",
    mode: "constructor",
  });

  // Malformed object values without a callable toString must pass through without throwing.
  const badObject = JSON.parse('{"toString":null}');
  expect(delegate({ task: "x", role: badObject })).toEqual({ task: "x", role: badObject });
  expect(read({ threadId: "t", view: badObject })).toEqual({ threadId: "t", view: badObject });
});
