import * as NodeTls from "node:tls";
import { CommandId, MessageId, type OrchestrationV2Run } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { unreadMidTurnMessages, withUnreadMessages } from "./MidTurnMessageReplay.ts";

export const RETRY_PROMPT =
  "Continue where you left off. The previous turn ended with a transient provider failure. Preserve completed work and resume unfinished work from the existing conversation.";

/** Retries a failed run, re-sending the mid-turn messages it may not have read. */
export function providerRetryCommand(
  run: OrchestrationV2Run,
  unread: Effect.Success<ReturnType<typeof unreadMidTurnMessages>> = [],
) {
  const identity = `provider-retry:${run.id}:${run.automaticProviderRetry?.attempt}`;
  const { text, attachments, context } = withUnreadMessages(RETRY_PROMPT, unread);
  return {
    type: "message.dispatch" as const,
    commandId: CommandId.make(identity),
    messageId: MessageId.make(identity),
    threadId: run.threadId,
    ...(unread.length > 0 ? { midTurnReplay: { prompt: RETRY_PROMPT, messages: unread } } : {}),
    providerRetryContinuationOfRunId: run.id,
    text,
    ...(context === undefined ? {} : { context }),
    notification: {
      source: { kind: "system" as const },
      outcome: "updated" as const,
      summary: "Automatically retrying the same model",
    },
    attachments,
    modelSelection: run.modelSelection,
    dispatchMode: { type: "start_immediately" as const },
    createdBy: "agent" as const,
    creationSource: "server" as const,
  };
}

// Instance ids carry an account suffix (claudeAgent_work, codex_work, antigravity_pro).
function providerHost(instanceId: string) {
  if (instanceId.startsWith("claude")) return "api.anthropic.com";
  if (instanceId.startsWith("codex")) return "chatgpt.com";
  if (instanceId.startsWith("antigravity")) return "cloudcode-pa.googleapis.com";
  if (instanceId.startsWith("grok")) return "cli-chat-proxy.grok.com";
  if (instanceId.includes("mistral")) return "api.mistral.ai";
  return "one.one.one.one";
}

function reachable(host: string) {
  return Effect.callback<boolean>((resume) => {
    const socket = NodeTls.connect({ host, port: 443, servername: host, rejectUnauthorized: true });
    socket.once("secureConnect", () => {
      socket.destroy();
      resume(Effect.succeed(true));
    });
    socket.once("error", () => resume(Effect.succeed(false)));
    socket.once("close", () => resume(Effect.succeed(false)));
    return Effect.sync(() => socket.destroy()).pipe(Effect.asVoid);
  }).pipe(
    Effect.timeoutOption("3 seconds"),
    Effect.map((result) => result._tag === "Some" && result.value),
  );
}

export const sweep = Effect.fn("ProviderRetryWorker.sweep")(function* (
  probe: (host: string) => Effect.Effect<boolean> = reachable,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const candidates = yield* projections.getProviderRetryCandidates(yield* DateTime.now);
  const checks = new Map<string, boolean>();
  for (const run of candidates) {
    const deadline = run.automaticProviderRetry?.networkDeadline;
    if (deadline !== undefined) {
      if (DateTime.toEpochMillis(yield* DateTime.now) >= Date.parse(deadline)) {
        yield* threads
          .dispatch({
            type: "provider-retry.cancel",
            commandId: CommandId.make(`provider-retry-exhausted:${run.id}`),
            threadId: run.threadId,
            runId: run.id,
            exhausted: true,
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not expire network retry", cause),
            ),
          );
        continue;
      }
      const host = providerHost(run.modelSelection.instanceId);
      const online = checks.get(host) ?? (yield* probe(host));
      checks.set(host, online);
      if (!online) continue;
    }
    yield* unreadMidTurnMessages(threads, run.threadId, run).pipe(
      Effect.flatMap((unread) => threads.dispatch(providerRetryCommand(run, unread))),
      Effect.catchTags({
        ThreadManagementProviderInstanceDisabledError: () =>
          threads.dispatch({
            type: "provider-retry.cancel",
            commandId: CommandId.make(`provider-retry-cancel:${run.id}`),
            threadId: run.threadId,
            runId: run.id,
          }),
      }),
      Effect.catchCause((cause) =>
        Effect.logWarning("Provider retry dispatch failed", {
          threadId: run.threadId,
          runId: run.id,
          cause,
        }),
      ),
    );
  }
});

// Due times and attempt counts are persisted with the terminal failure. The
// shared scheduler can recover them after restart without replaying a prompt.
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("provider-retry", sweep());
  }),
);
