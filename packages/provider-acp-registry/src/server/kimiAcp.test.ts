import type * as AcpSchema from "effect-acp/compat";
import { describe, expect, it } from "vite-plus/test";

import { kimiToolInput } from "./kimiAcp.ts";

// The updates of one command in Kimi Code 2.11, recorded from the real program.
const text = (value: string) => [
  { type: "content" as const, content: { type: "text" as const, text: value } },
];
const read = (update: AcpSchema.SessionNotification["update"]) =>
  kimiToolInput({ sessionId: "session-1", update }).update;

describe("kimiToolInput", () => {
  it("reads a command from the growing text once it is complete, never as output", () => {
    const first = { sessionUpdate: "tool_call", toolCallId: "0:call_1", title: "Bash" } as const;
    expect(
      read({ ...first, kind: "execute", status: "pending", content: text('{"command": "ls') }),
    ).toEqual({ ...first, kind: "execute", status: "pending" });
    const more = { sessionUpdate: "tool_call_update", toolCallId: "0:call_1" } as const;
    expect(
      read({ ...more, status: "in_progress", content: text('{"command": "ls {a,b}') }),
    ).toEqual({ ...more, status: "in_progress" });
    expect(
      read({ ...more, status: "in_progress", content: text('{"command": "ls {a,b}"}') }),
    ).toEqual({ ...more, status: "in_progress", rawInput: { command: "ls {a,b}" } });
  });

  it("keeps the input Kimi names itself, and the change it wants to make", () => {
    const rawInput = { path: "a.txt", old_string: "a", new_string: "b" };
    const diff = { type: "diff" as const, path: "/w/a.txt", oldText: "a", newText: "b" };
    const update = {
      sessionUpdate: "tool_call_update",
      toolCallId: "0:call_2",
      title: "Editing a.txt",
      status: "in_progress",
      rawInput,
    } as const;
    expect(read({ ...update, content: [diff, ...text(JSON.stringify(rawInput))] })).toEqual({
      ...update,
      content: [diff],
    });
  });

  it("leaves live output and results alone", () => {
    const update = { sessionUpdate: "tool_call_update", toolCallId: "0:call_1" } as const;
    const output = { ...update, content: text('{"looks": "like input"}') };
    const result = { ...output, status: "completed" } as const;
    expect(read(output)).toBe(output);
    expect(read(result)).toBe(result);
  });
});
