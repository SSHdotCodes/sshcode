import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  OverviewOfferActionInput,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import { offerOverviewAction } from "./OverviewActions.ts";
import { overviewOfferFromToolResult } from "./overviewActionResult.ts";

const now = DateTime.makeUnsafe("2026-12-07T03:00:00Z");
const caller = ThreadId.make("overview-briefing");
const threadId = ThreadId.make("chat");
const runId = RunId.make("run");
const providerInstanceId = ProviderInstanceId.make("codex");
const chat: OrchestrationV2ThreadShell = {
  id: threadId,
  projectId: ProjectId.make("project"),
  title: "Build the app",
  providerInstanceId,
  modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  createdBy: "user",
  creationSource: "web",
  latestRunId: runId,
  activeRunId: null,
  status: "completed",
  pendingRuntimeRequest: null,
  latestVisibleMessage: null,
  latestUserMessageAt: null,
  hasActionableProposedPlan: false,
  itemCount: 0,
  visibleItemCount: 0,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  deletedAt: null,
};

const withChat = (target: OrchestrationV2ThreadShell | null) =>
  Effect.provide(
    Layer.mock(Threads.ThreadManagementService)({
      getThreadShell: () => Effect.succeed(target),
      mayHaveThreadLink: () => Effect.succeed(false),
    }),
  );

describe("overview_offer_action", () => {
  it.effect("returns a send record using only a thread read", () =>
    Effect.gen(function* () {
      const result = yield* offerOverviewAction(caller, {
        threadId,
        action: "send",
        text: " Run the tests. ",
        label: "Send",
      }).pipe(withChat(chat));
      assert.deepEqual(result, {
        threadId,
        title: chat.title,
        action: "send",
        text: "Run the tests.",
        label: "Send",
      });
    }),
  );

  it.effect("rejects other callers, missing chats, and Overview threads", () =>
    Effect.gen(function* () {
      const input = { threadId, action: "open", label: "Open" } as const;
      const wrongCaller = yield* Effect.flip(
        offerOverviewAction(threadId, input).pipe(withChat(chat)),
      );
      const missing = yield* Effect.flip(offerOverviewAction(caller, input).pipe(withChat(null)));
      const helper = yield* Effect.flip(
        offerOverviewAction(caller, { ...input, threadId: caller }).pipe(
          withChat({ ...chat, id: caller }),
        ),
      );
      assert.equal(wrongCaller.code, "capability_denied");
      assert.equal(missing.code, "thread_not_found");
      assert.equal(helper.code, "thread_not_found");
    }),
  );

  it.effect("only offers Stop and Retry against the matching run states", () =>
    Effect.gen(function* () {
      const stop = { threadId, action: "stop", label: "Stop" } as const;
      const retry = { threadId, action: "retry", label: "Retry" } as const;
      const inactive = yield* Effect.flip(offerOverviewAction(caller, stop).pipe(withChat(chat)));
      const completed = yield* Effect.flip(offerOverviewAction(caller, retry).pipe(withChat(chat)));
      assert.equal(inactive.code, "invalid_request");
      assert.equal(completed.code, "invalid_request");
      const running = yield* offerOverviewAction(caller, stop).pipe(
        withChat({ ...chat, status: "running", activeRunId: runId }),
      );
      const failed = yield* offerOverviewAction(caller, retry).pipe(
        withChat({ ...chat, status: "failed" }),
      );
      // Between two tries nothing runs, but the chat goes on by itself unless it is stopped.
      const retrying = yield* offerOverviewAction(caller, stop).pipe(
        withChat({ ...chat, status: "failed", providerRetryAt: "2026-12-07T03:05:00.000Z" }),
      );
      assert.equal(retrying.runId, runId);
      assert.equal(running.runId, runId);
      assert.equal(failed.runId, runId);
    }),
  );

  it.effect("rejects blank send text and accepts Open for archived chats", () =>
    Effect.gen(function* () {
      const blank = yield* Effect.flip(
        offerOverviewAction(caller, { threadId, action: "send", text: " ", label: "Send" }).pipe(
          withChat(chat),
        ),
      );
      const archived = { ...chat, archivedAt: now };
      const open = yield* offerOverviewAction(caller, {
        threadId,
        action: "open",
        label: "Open",
      }).pipe(withChat(archived));
      const send = yield* Effect.flip(
        offerOverviewAction(caller, {
          threadId,
          action: "send",
          text: "Hello",
          label: "Send",
        }).pipe(withChat(archived)),
      );
      assert.equal(blank.code, "invalid_request");
      assert.equal(open.action, "open");
      assert.equal(send.code, "capability_denied");
    }),
  );

  it.effect("allows only Open for linked chats and remote children", () =>
    Effect.gen(function* () {
      const open = { threadId, action: "open", label: "Open" } as const;
      const send = { threadId, action: "send", text: "Hello", label: "Send" } as const;
      const linked = {
        ...chat,
        threadLinks: [
          { id: CommandId.make("link"), anchorThreadId: threadId, memberIds: [threadId] },
        ],
      };
      const remote = {
        ...chat,
        lineage: { ...chat.lineage, parentEnvironmentId: EnvironmentId.make("remote") },
      };
      for (const target of [linked, remote]) {
        assert.equal(
          (yield* offerOverviewAction(caller, open).pipe(withChat(target))).action,
          "open",
        );
        assert.equal(
          (yield* Effect.flip(offerOverviewAction(caller, send).pipe(withChat(target)))).code,
          "capability_denied",
        );
      }
    }),
  );

  it("validates size limits and reads only structured or JSON MCP results", () => {
    const decode = Schema.decodeUnknownSync(OverviewOfferActionInput);
    const input = { threadId, action: "send", text: "a".repeat(2_001), label: "Send" };
    assert.throws(() => decode(input));
    assert.throws(() => decode({ ...input, text: "Hello", label: "a".repeat(49) }));
    const offer = { threadId, title: chat.title, action: "open", label: "Open" };
    assert.deepEqual(overviewOfferFromToolResult({ offer }), offer);
    assert.deepEqual(
      overviewOfferFromToolResult([{ type: "text", text: JSON.stringify({ offer }) }]),
      offer,
    );
    // What Claude Code 2.1.358 reports for this tool, and the same without the structured part.
    const content = JSON.stringify({ offer });
    assert.deepEqual(overviewOfferFromToolResult({ content, structuredContent: { offer } }), offer);
    assert.deepEqual(overviewOfferFromToolResult({ content }), offer);
    assert.isUndefined(overviewOfferFromToolResult("I offered an action."));
    assert.isUndefined(overviewOfferFromToolResult({ error: "Failed" }));
  });
});
