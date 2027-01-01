import {
  BOT_NAME_MAX,
  BOT_PERSONALITY_MAX,
  BotsError,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2DispatchCommandError,
  type WorkflowId,
  WorkflowsError,
  WS_METHODS,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type {
  EnvironmentRpcFailure,
  EnvironmentRpcInput,
  EnvironmentUnaryRpcTag,
} from "./client.ts";
import type { RpcSession } from "./session.ts";

// Only the server can check at the instant of the write. Older computers discard these
// fields, so read again on the very socket about to send it, including on a replay.
const checksEdits = (
  session: RpcSession,
  capability: "checkedEdits" | "checkedSettleUndo" = "checkedEdits",
) =>
  session.initialConfig.pipe(
    Effect.map((config) => config.environment.capabilities[capability] === true),
    Effect.orElseSucceed(() => false),
  );

const checkWorkflow = Effect.fnUntraced(function* (
  session: RpcSession,
  id: WorkflowId,
  expected: string | undefined,
) {
  if (expected === undefined || (yield* checksEdits(session))) return;
  const result = yield* session.client[WS_METHODS.workflowsSubscribe]({}).pipe(Stream.runHead);
  if (Option.isNone(result))
    return yield* new WorkflowsError({
      reason: "read",
      message: "Could not check the workflow. Try again.",
    });
  if (result.value.workflows.find((workflow) => workflow.id === id)?.updatedAt !== expected)
    return yield* new WorkflowsError({
      reason: "invalid",
      changed: true,
      message: "This workflow changed. Check it and try again.",
    });
});

const MAX_SENT_UNSETTLE_COMMANDS = 200;
// Remember unsettle Undo commands that already passed the check, so a replay after a
// lost reply can still reach the server receipt while a fresh Undo of an already-unsettled
// chat is refused before restoring pins or snoozes.
const sentUnsettleCommands = new Set<string>();
function noteSentUnsettleCommand(commandId: string) {
  if (sentUnsettleCommands.has(commandId)) return;
  sentUnsettleCommands.add(commandId);
  if (sentUnsettleCommands.size > MAX_SENT_UNSETTLE_COMMANDS) {
    const oldest = sentUnsettleCommands.values().next().value;
    if (oldest !== undefined) sentUnsettleCommands.delete(oldest);
  }
}

export const legacyEditChecks: {
  readonly [Tag in EnvironmentUnaryRpcTag]?: (
    session: RpcSession,
    input: EnvironmentRpcInput<Tag>,
  ) => Effect.Effect<void, EnvironmentRpcFailure<Tag>>;
} = {
  [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: Effect.fnUntraced(function* (session, input) {
    const refused = (message: string) =>
      new OrchestrationV2DispatchCommandError({
        commandId: input.commandId,
        commandType: input.type,
        message,
      });
    if (
      input.type !== "thread.delete" &&
      input.type !== "thread.unarchive" &&
      input.type !== "thread.unsettle"
    )
      return;
    const undoSettle = input.type === "thread.unsettle";
    const expected = undoSettle ? input.expectedSettledAt : input.expectedArchivedAt;
    if (
      expected === undefined ||
      (yield* checksEdits(session, undoSettle ? "checkedSettleUndo" : "checkedEdits"))
    )
      return;
    const row = yield* session.client[ORCHESTRATION_V2_WS_METHODS.getThreadShell]({
      threadId: input.threadId,
    }).pipe(
      Effect.catchTags({
        OrchestrationV2GetShellSnapshotError: () =>
          Effect.fail(
            refused(
              undoSettle
                ? "Could not check the chat. Try again."
                : "Could not check the archive. Try again.",
            ),
          ),
      }),
    );
    // A retry must reach the command receipt even when the first send already took effect.
    if (!row || row.deletedAt !== null) return;
    const current = undoSettle ? row.settledAt : row.archivedAt;
    if (!current) {
      if (input.type === "thread.unarchive") return;
      if (undoSettle && sentUnsettleCommands.has(input.commandId)) return;
      return yield* refused(
        undoSettle
          ? "This chat changed. Check it and try again."
          : "This chat changed. Check the archive and try again.",
      );
    }
    if (DateTime.toEpochMillis(current) !== DateTime.toEpochMillis(expected))
      return yield* refused(
        undoSettle
          ? "This chat changed. Check it and try again."
          : "This chat changed. Check the archive and try again.",
      );
    if (undoSettle) noteSentUnsettleCommand(input.commandId);
  }),
  [WS_METHODS.botsMutate]: Effect.fnUntraced(function* (session, input) {
    if (input.type !== "update" && input.type !== "delete") return;
    if (
      input.expectedName === undefined &&
      (input.type === "delete" ? input.expectedThreadId : input.expectedPersonality) === undefined
    )
      return;
    if (yield* checksEdits(session)) return;
    const settings = yield* session.client[WS_METHODS.serverGetSettings]({}).pipe(
      Effect.catchTags({
        ServerSettingsError: () =>
          Effect.fail(
            new BotsError({
              reason: "unavailable",
              message: "Could not check the bot. Try again.",
            }),
          ),
      }),
    );
    const bot = settings.bots.list.find((saved) => saved.id === input.botId);
    // Compare a possible retry with the words BotService actually stores.
    if (
      !bot ||
      (input.expectedName !== undefined &&
        input.expectedName !== bot.name &&
        (input.type === "delete" ||
          input.name?.replace(/\s+/gu, " ").trim().slice(0, BOT_NAME_MAX) !== bot.name)) ||
      (input.type === "delete" &&
        input.expectedThreadId !== undefined &&
        input.expectedThreadId !== bot.threadId) ||
      (input.type === "update" &&
        input.expectedPersonality !== undefined &&
        input.expectedPersonality !== (bot.personality ?? "") &&
        (input.personality?.trim().slice(0, BOT_PERSONALITY_MAX) ?? "") !== (bot.personality ?? ""))
    )
      return yield* new BotsError({
        reason: "invalid",
        message: "This bot changed. Check it and try again.",
      });
  }),
  [WS_METHODS.workflowsMutate]: (session, input) =>
    input.type === "save" || input.type === "delete"
      ? checkWorkflow(
          session,
          input.type === "save" ? input.workflow.id : input.id,
          input.expectedUpdatedAt,
        )
      : Effect.void,
  [WS_METHODS.workflowsStart]: (session, input) =>
    checkWorkflow(session, input.workflowId, input.expectedUpdatedAt),
};
