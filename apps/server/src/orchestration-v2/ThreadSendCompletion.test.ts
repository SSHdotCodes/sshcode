import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Command,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { deliverThreadSendCompletion } from "./ThreadSendCompletion.ts";

const now = DateTime.makeUnsafe("2026-12-04T05:30:00.000Z");

describe("deliverThreadSendCompletion", () => {
  it.effect(
    "skips zombie completion wakes for a lead-managed subagent whose cleaned-up workspace no longer exists, while still delivering for existing workspaces, shared subagents, and root chats",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const existingDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-thread-send-completion-",
        });
        const missingDir = `${existingDir}/already-cleaned-up`;
        const targetId = ThreadId.make("thread:peer-target");
        const runId = RunId.make("run:peer-target:1");
        const msgId = MessageId.make("msg:peer-send:1");

        const runCase = (sender: OrchestrationV2ThreadShell) =>
          Effect.gen(function* () {
            const dispatched: OrchestrationV2Command[] = [];
            const threads = yield* ThreadManagementService.ThreadManagementService.pipe(
              Effect.provide(
                Layer.mock(ThreadManagementService.ThreadManagementService)({
                  getThreadShell: (id) =>
                    Effect.succeed(
                      id === sender.id
                        ? sender
                        : id === targetId
                          ? { ...liveThreadShell(targetId), title: "Fix the login page" }
                          : null,
                    ),
                  getThreadRecords: (_id, fields) =>
                    Effect.succeed(
                      (fields as ReadonlyArray<string>).includes("runs")
                        ? ({
                            messages: [
                              {
                                id: msgId,
                                threadId: targetId,
                                runId,
                                role: "user",
                                text: "check status",
                              },
                            ],
                            runs: [
                              {
                                id: runId,
                                threadId: targetId,
                                ordinal: 1,
                                status: "completed",
                                userMessageId: msgId,
                                rootNodeId: NodeId.make("root:1"),
                                providerInstanceId: ProviderInstanceId.make("codex"),
                                driver: ProviderDriverKind.make("codex"),
                                projectId: ProjectId.make("project:1"),
                                requestedAt: now,
                                startedAt: now,
                                completedAt: now,
                              },
                            ],
                          } as never)
                        : ({
                            messages: [
                              {
                                id: MessageId.make("msg:asst:1"),
                                threadId: targetId,
                                runId,
                                nodeId: NodeId.make("root:1"),
                                role: "assistant",
                                text: "All good.",
                                createdAt: now,
                                updatedAt: now,
                              },
                            ],
                            turnItems: [],
                          } as never),
                    ),
                  dispatch: (command) =>
                    Effect.sync(() => {
                      dispatched.push(command as unknown as OrchestrationV2Command);
                      return { sequence: dispatched.length, storedEvents: [] };
                    }),
                }),
              ),
            );

            yield* deliverThreadSendCompletion(
              threads,
              targetId,
              CommandId.make(`cmd:complete:${sender.id}`),
              {
                type: "thread-send.complete",
                runId,
                assignedRunId: runId,
                messageId: msgId,
                senderThreadId: sender.id,
              },
              () => Effect.succeed(true),
              fs,
            );
            return dispatched;
          });

        const subagentBase = {
          creationSource: "server" as const,
          lineage: {
            rootThreadId: ThreadId.make("thread:lead"),
            parentThreadId: ThreadId.make("thread:lead"),
            relationshipToParent: "subagent" as const,
          },
        };

        // 1. Positive: Tower/local subagent whose isolated workspace folder was already cleaned up.
        const missingSubagent: OrchestrationV2ThreadShell = {
          ...liveThreadShell(ThreadId.make("tower-00ee78aacdc8464b788cd65d")),
          ...subagentBase,
          worktreePath: missingDir,
        };
        assert.equal((yield* runCase(missingSubagent)).length, 0);

        // 2. Negative: subagent whose workspace folder still exists MUST still receive the wake.
        const liveSubagent: OrchestrationV2ThreadShell = {
          ...liveThreadShell(ThreadId.make("tower-11ee78aacdc8464b788cd65d")),
          ...subagentBase,
          worktreePath: existingDir,
        };
        assert.equal((yield* runCase(liveSubagent)).length, 1);

        // 3. Negative: shared-workspace subagent (worktreePath: null) MUST still receive the wake.
        const sharedSubagent: OrchestrationV2ThreadShell = {
          ...liveThreadShell(ThreadId.make("thread:subagent-shared")),
          ...subagentBase,
          worktreePath: null,
        };
        assert.equal((yield* runCase(sharedSubagent)).length, 1);

        // 4. Negative: root user chat with missing worktreePath MUST still receive the wake so
        // the user sees the missing-workspace error instead of silent drop.
        const missingRootChat: OrchestrationV2ThreadShell = {
          ...liveThreadShell(ThreadId.make("thread:root-user-chat")),
          worktreePath: missingDir,
        };
        const wakes = yield* runCase(missingRootChat);
        assert.equal(wakes.length, 1);
        // The row in the chat names the other chat; the agent's own text keeps the id it needs.
        const wake = wakes[0] as Extract<OrchestrationV2Command, { type: "message.dispatch" }>;
        assert.equal(wake.notification?.summary, "“Fix the login page” completed");
        assert.equal(wake.text, `Thread ${targetId} run 1 completed\nAll good.`);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
