import { assert, describe, it } from "@effect/vitest";

import { plainDispatchFailure, userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";

describe("userFacingDispatchErrorMessage", () => {
  it("returns the deepest actionable domain error instead of generic dispatch wrappers", () => {
    const message = userFacingDispatchErrorMessage({
      message: "Failed to dispatch orchestration command checkpoint.rollback (command-1).",
      cause: {
        message: "Provider adapter failed while dispatching orchestration command command-1.",
        cause: {
          message:
            "claudeAgent cannot satisfy rollback for command command-1: provider conversation rollback is unavailable",
        },
      },
    });

    assert.equal(
      message,
      "claudeAgent cannot satisfy rollback for command command-1: provider conversation rollback is unavailable",
    );
  });

  it("translates policy capability rejections into provider-named prose", () => {
    assert.equal(
      userFacingDispatchErrorMessage({
        message: "Failed to dispatch orchestration command checkpoint.rollback (command-1).",
        cause: {
          _tag: "CommandPolicyCapabilityUnsupportedError",
          commandId: "command-1",
          threadId: "thread-1",
          providerInstanceId: "pi",
          capability: "rollback_snapshot",
          detail: "rollback must return a provider thread snapshot",
          message:
            "pi cannot satisfy rollback_snapshot for command command-1: rollback must return a provider thread snapshot",
        },
      }),
      "Pi did not confirm the rewind, so nothing was restored.",
    );
    assert.equal(
      userFacingDispatchErrorMessage({
        message: "Failed to dispatch orchestration command checkpoint.rollback (command-2).",
        cause: {
          _tag: "CommandPolicyCapabilityUnsupportedError",
          commandId: "command-2",
          threadId: "thread-1",
          providerInstanceId: "grok",
          capability: "rollback",
          detail: "provider conversation rollback is unavailable",
        },
      }),
      "Grok cannot rewind, so this chat cannot go back to that point.",
    );
  });

  it("uses explicit detail fields as user-facing messages", () => {
    assert.equal(
      userFacingDispatchErrorMessage({
        message: "Failed to dispatch orchestration command message.dispatch (command-1).",
        cause: {
          detail: "Claude provider thread provider-thread-1 has no live query.",
        },
      }),
      "Claude provider thread provider-thread-1 has no live query.",
    );
  });
});

describe("plainDispatchFailure", () => {
  const FALLBACK = "fallback";
  const said = (cause: unknown) =>
    plainDispatchFailure(
      { message: "Failed to dispatch orchestration command thread.pin (command-1).", cause },
      FALLBACK,
    );
  const chat = "b86ef1c1-8220-466f-9cc2-cc3a729a6aea";

  it("says what happened when another window was faster, without an internal id", () => {
    const texts = [
      `No orchestration projection exists for thread ${chat}.`,
      `Run run:${chat}:1 is not interruptible.`,
      `Run run:${chat}:1 is not queued.`,
      `Runtime request runtime-request:ask-user:${chat} was not found.`,
      `Checkpoint checkpoint:${chat} was not found.`,
    ].map((message) => said({ message }));
    assert.equal(new Set(texts).size, texts.length);
    for (const text of texts) {
      assert.notEqual(text, FALLBACK);
      assert.notInclude(text, chat);
    }
    // A replayed command answers with the refusal it got the first time.
    assert.equal(
      said({
        message: `Command ${chat} was previously rejected: Run run:${chat}:1 is not queued.`,
      }),
      texts[2],
    );
    assert.equal(
      said({ message: "A later turn came in before the rollback." }),
      "A newer message is in this chat by now. Look at it, then try again.",
    );
  });

  it("recognizes a repeated Stop that had nothing left to interrupt, also from its receipt", () => {
    const empty = "Command produced no domain events.";
    for (const cause of [
      { cause: empty },
      { message: `Command stop-1 was previously rejected: ${empty}` },
    ]) {
      assert.equal(
        plainDispatchFailure({ commandType: "run.interrupt", ...cause }, FALLBACK),
        "The agent had already stopped.",
      );
      assert.equal(
        plainDispatchFailure({ commandType: "message.dispatch", ...cause }, FALLBACK),
        FALLBACK,
      );
    }
  });

  it("keeps the words installed phones use to drop an answer that is no longer needed", () => {
    // isClosedRuntimeRequestMessage in apps/mobile/src/state/pending-send-model.ts
    const closed = /(?:This was already answered|This no longer needs an answer)\.$/;
    assert.match(said({ message: "Runtime request r was not found." }), closed);
    assert.match(said({ message: "Runtime request r is resolved." }), closed);
    assert.notMatch(said({ message: "Runtime request r is pending." }), closed);
  });

  it("names a full disk, and never shows SQL", () => {
    const failed = (errcode: number) => ({
      message: "Failed to write 1 orchestration V2 event(s).",
      cause: {
        message: "Failed to execute statement: INSERT INTO orchestration_events",
        cause: Object.assign(new Error("database or disk is full"), { errcode }),
      },
    });
    assert.include(said(failed(13)), "disk");
    assert.notEqual(said(failed(5)), said(failed(13)));
    assert.notEqual(said(failed(5)), FALLBACK);
    assert.equal(said({ message: "Failed to execute statement" }), FALLBACK);
  });

  it("shows the words around a file error, not the file system's own", () => {
    assert.equal(
      said({
        message: '"a.png" was not sent: its upload is gone. Attach it again.',
        cause: new Error("NotFound: FileSystem.stat (/home/me/attachments/a.png)"),
      }),
      '"a.png" was not sent: its upload is gone. Attach it again.',
    );
  });

  it("keeps a reason written for people", () => {
    const reason = "Tools can change once the chat's current work finishes.";
    assert.equal(said(reason), reason);
  });

  it.each([
    [
      "Thread 0b9f4c1e-7d is still running. Stop it before settling.",
      "This chat is still running. Stop it before settling.",
    ],
    [
      "Thread thread:one has background work. Wait or press Stop.",
      "This chat has background work. Wait or press Stop.",
    ],
    ["Stop the current turn first.", "Stop the current turn first."],
  ])("names no chat ID: %s", (cause, shown) => {
    assert.equal(said(cause), shown);
  });

  it.each([
    [
      "Enabling a chat tool requires settings:write.",
      "This connection cannot turn on tools. Do it in the owner's own window.",
    ],
    [
      `Thread ${chat} snooze wake time 2026-12-24T10:00:00.000Z is not in the future.`,
      "That time has already passed. Pick a later one.",
    ],
    [
      "Automatic completion deliveries cannot be edited.",
      "This is a subagent's result. It cannot be changed or moved.",
    ],
    [
      `Queued run run:${chat}:2 cannot be edited to an empty message.`,
      "Write something first, or remove the message.",
    ],
    [
      "No active provider thread exists for rollback.",
      "There is no saved point to go back to here. Nothing was changed.",
    ],
    [
      'Base ref "feature/gone" does not resolve to a commit in project "Shop" (/work/shop).',
      'The branch "feature/gone" is not in this project. Pick another branch to start from.',
    ],
    [
      "This subagent is run by its provider and cannot take messages. Message the parent thread instead.",
      "This subagent is run by its provider and cannot take messages. Message the parent chat instead.",
    ],
  ])("rewords a refusal written for agents: %s", (cause, shown) => {
    assert.equal(said(cause), shown);
  });

  it.each([
    "Command produced no domain events.",
    "SQL error in ProjectionStore.get: near SELECT",
    "Project store operation 'get' failed.",
    "Source provider thread does not expose a strong native thread ref.",
    "Uploaded attachments need a thread id at launch.",
    "This run does not support native notice delivery.",
    "NotFound: FileSystem.stat (/home/me/attachments/a.png)",
    "ENOENT: no such file or directory, open '/home/me/a.png'",
    "Cannot read properties of undefined (reading 'id')",
  ])("keeps the server's own terms to itself: %s", (cause) => {
    assert.equal(said(cause), FALLBACK);
  });
});
