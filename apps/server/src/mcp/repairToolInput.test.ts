import { expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";

import { toolInputRepairer } from "./repairToolInput.ts";
import { DelegateTaskTool, OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { PreviewToolkit } from "./toolkits/preview/tools.ts";

const tools = OrchestratorToolkit.tools;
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
  // A script on its own lines, and the argument names of other browser tools.
  [evaluate, { expression: "\n  document.title\n" }, { expression: "document.title" }],
  [evaluate, { function: "() => 1" }, { expression: "() => 1" }],
  [act, { action: "click", ref: "ab12-e3" }, { action: "click", locator: "ab12-e3" }],
  [
    toolInputRepairer(PreviewToolkit.tools.preview_open),
    { url: "http://localhost:3000/ " },
    { url: "http://localhost:3000/" },
  ],
])("repairs what the schema would reject: %#", (repair, sent, expected) => {
  expect(repair(sent)).toEqual(expected);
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
