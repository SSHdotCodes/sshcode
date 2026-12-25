import {
  type EnvironmentId,
  type OrchestrationV2ThreadProjection,
  type RunId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import {
  canForkProjectedAssistantItem,
  deriveThreadQueueWorkflowState,
  getUserQueuedThreadRuns,
  isActiveThreadRunStopping,
  type ThreadQueueWorkflowState,
} from "./threadWorkflows.ts";
import { resolveV2ItemSupport } from "./itemSupport.ts";
import { sameData } from "./sameData.ts";
import type { ThreadHistoryLoadEarlierResult } from "./threadHistoryController.ts";
import {
  findProjectedMessage,
  interruptRevision,
  requestRevision,
} from "./orchestrationV2Projection.ts";
import { deriveThreadTurnSubagents, type ThreadTurnSubagents } from "./threadSubagents.ts";
import type { EnvironmentThread } from "./models.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE, type EnvironmentThreadState } from "./threadState.ts";
import {
  createQuestionHistoryProjector,
  derivePendingThreadRequests,
  type PendingThreadRequests,
} from "./threadRequests.ts";
import { arrayElementsEqual, parseThreadKey, threadKey } from "./entities.ts";

const EMPTY_VISIBLE_TURN_ITEMS: OrchestrationV2ThreadProjection["visibleTurnItems"] = Object.freeze(
  [],
);

export const FORK_UNAVAILABLE = "Cannot fork from the last reply.";

/** History can load after navigation or another edit. Only consume the original command. */
export type ForkLatest = (consumeCommand: () => boolean) => Promise<void>;

export type LatestForkTarget =
  | {
      readonly kind: "fork";
      readonly sourceThreadId: ThreadId;
      readonly runId: RunId;
    }
  | {
      readonly kind: "load-earlier";
      readonly cursor: string;
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
    };

const NO_FORK: Atom.Atom<LatestForkTarget | null> = Atom.make<LatestForkTarget | null>(null);

export function createEnvironmentThreadDetailAtoms<E>(
  threadStateAtom: (
    environmentId: ScopedThreadRef["environmentId"],
    threadId: ScopedThreadRef["threadId"],
  ) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentThreadState, E>>,
) {
  const threadStateValueAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get) =>
      Option.getOrElse(
        AsyncResult.value(get(threadStateAtom(ref.environmentId, ref.threadId))),
        () => EMPTY_ENVIRONMENT_THREAD_STATE,
      ),
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-state-value:${key}`));
  });

  const threadAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    let previousProjection: OrchestrationV2ThreadProjection | null = null;
    let previousValue: EnvironmentThread | null = null;
    return Atom.make((get) => {
      const projection = Option.getOrNull(get(threadStateValueAtomFamily(key)).data);
      if (projection === previousProjection) return previousValue;
      previousProjection = projection;
      previousValue = projection === null ? null : { environmentId: ref.environmentId, projection };
      return previousValue;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread:${key}`));
  });

  const boundedWindowSequenceAtomFamily = Atom.family((key: string) =>
    Atom.make((get) => {
      const state = get(threadStateValueAtomFamily(key));
      return Option.isSome(state.data) &&
        (state.history.hasMoreHistory || state.history.historyCursor !== null)
        ? (state.appliedSequence ?? null)
        : null;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-window-sequence:${key}`)),
  );
  const visibleTurnItemsAtomFamily = Atom.family((key: string) => {
    const projectQuestionHistory = createQuestionHistoryProjector();
    return Atom.make((get): OrchestrationV2ThreadProjection["visibleTurnItems"] => {
      const projection = Option.getOrNull(get(threadStateValueAtomFamily(key)).data);
      return projection === null ? EMPTY_VISIBLE_TURN_ITEMS : projectQuestionHistory(projection);
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-visible-turn-items:${key}`));
  });

  // Only the messages referenced by queued runs can affect their text, attachments or
  // visibility. Reuse the selection while an assistant streams, even across batched updates.
  const queueMessagesAtomFamily = Atom.family((key: string) => {
    let runs: OrchestrationV2ThreadProjection["runs"] | undefined;
    let queued: OrchestrationV2ThreadProjection["runs"] = [];
    let source: OrchestrationV2ThreadProjection["messages"] | undefined;
    let selected: OrchestrationV2ThreadProjection["messages"] = [];
    return Atom.make((get) => {
      const projection = Option.getOrNull(get(threadStateValueAtomFamily(key)).data);
      if (runs === projection?.runs && source === projection?.messages) return selected;
      if (runs !== projection?.runs) {
        runs = projection?.runs;
        queued = runs?.filter((run) => run.status === "queued") ?? [];
      }
      source = projection?.messages;
      if (queued.length === 0 || source === undefined) {
        if (selected.length > 0) selected = [];
        return selected;
      }
      const next: Array<OrchestrationV2ThreadProjection["messages"][number]> = [];
      for (const run of queued) {
        const message = findProjectedMessage(source, run.userMessageId);
        if (message) next.push(message);
      }
      if (!arrayElementsEqual(selected, next)) selected = next;
      return selected;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-queue-messages:${key}`));
  });
  const queueWorkflowAtomFamily = Atom.family((key: string) => {
    let previous:
      | (Pick<
          OrchestrationV2ThreadProjection,
          "thread" | "runs" | "messages" | "providerThreads" | "providerSessions" | "providerTurns"
        > & { readonly stopping: boolean })
      | null = null;
    let interrupts: object | undefined;
    let value: ThreadQueueWorkflowState | null = null;
    return Atom.make((get) => {
      const projection = Option.getOrNull(get(threadStateValueAtomFamily(key)).data);
      if (projection === null) {
        previous = null;
        value = null;
      } else {
        const messages = get(queueMessagesAtomFamily(key));
        const revision = interruptRevision(projection.turnItems);
        const stopping =
          previous?.runs === projection.runs && interrupts === revision
            ? previous.stopping
            : isActiveThreadRunStopping(projection);
        interrupts = revision;
        if (
          previous === null ||
          stopping !== previous.stopping ||
          projection.thread !== previous.thread ||
          projection.runs !== previous.runs ||
          messages !== previous.messages ||
          projection.providerThreads !== previous.providerThreads ||
          projection.providerSessions !== previous.providerSessions ||
          projection.providerTurns !== previous.providerTurns
        ) {
          value = deriveThreadQueueWorkflowState({ ...projection, messages });
          const { thread, runs, providerThreads, providerSessions, providerTurns } = projection;
          previous = {
            thread,
            runs,
            messages,
            providerThreads,
            providerSessions,
            providerTurns,
            stopping,
          };
        }
      }
      return value;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-queue:${key}`));
  });
  const queuedCountAtomFamily = Atom.family((key: string) => {
    let previous: Pick<OrchestrationV2ThreadProjection, "runs" | "messages"> | null = null;
    let count = 0;
    return Atom.make((get) => {
      const projection = Option.getOrNull(get(threadStateValueAtomFamily(key)).data);
      if (projection === null) {
        previous = null;
        count = 0;
      } else {
        const messages = get(queueMessagesAtomFamily(key));
        if (projection.runs !== previous?.runs || messages !== previous?.messages) {
          previous = { runs: projection.runs, messages };
          count = getUserQueuedThreadRuns(previous).length;
        }
      }
      return count;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-queue-count:${key}`));
  });
  const queueHeldAtomFamily = Atom.family((key: string) =>
    Atom.make((get) => get(queueWorkflowAtomFamily(key))?.isHeld === true).pipe(Atom.setIdleTTL(0)),
  );

  const turnSubagentsAtomFamily = Atom.family((key: string) => {
    let previous: Pick<OrchestrationV2ThreadProjection, "runs" | "subagents"> | null = null;
    let value: ThreadTurnSubagents | null = null;
    return Atom.make((get) => {
      const projection = Option.getOrNull(get(threadStateValueAtomFamily(key)).data);
      if (projection === null) {
        previous = null;
        value = null;
      } else if (
        projection.runs !== previous?.runs ||
        projection.subagents !== previous?.subagents
      ) {
        const { runs, subagents } = projection;
        previous = { runs, subagents };
        value = deriveThreadTurnSubagents(previous);
      }
      return value;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-turn-subagents:${key}`));
  });

  const worktreePathAtomFamily = Atom.family((key: string) =>
    Atom.make(
      (get) =>
        Option.getOrNull(get(threadStateValueAtomFamily(key)).data)?.thread.worktreePath ?? null,
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-worktree:${key}`)),
  );
  const pendingRequestsAtomFamily = Atom.family((key: string) => {
    let previous: Pick<OrchestrationV2ThreadProjection, "runtimeRequests" | "turnItems"> | null =
      null;
    let source: OrchestrationV2ThreadProjection["runtimeRequests"] | undefined;
    let prompts: object | undefined;
    let value: PendingThreadRequests | null = null;
    return Atom.make((get) => {
      const projection = Option.getOrNull(get(threadStateValueAtomFamily(key)).data);
      if (projection === null) {
        previous = null;
        source = undefined;
        prompts = undefined;
        value = null;
        return value;
      }
      const revision = requestRevision(projection.turnItems);
      if (source === projection.runtimeRequests && prompts === revision) return value;
      source = projection.runtimeRequests;
      prompts = revision;
      const runtimeRequests = projection.runtimeRequests.filter(
        (request) => request.status === "pending",
      );
      const ids = new Set(runtimeRequests.map((request) => request.id));
      const turnItems =
        ids.size === 0
          ? []
          : projection.turnItems.filter(
              (item) =>
                (item.type === "approval_request" || item.type === "user_input_request") &&
                ids.has(item.requestId),
            );
      if (
        previous === null ||
        !arrayElementsEqual(previous.runtimeRequests, runtimeRequests) ||
        !arrayElementsEqual(previous.turnItems, turnItems)
      ) {
        previous = { runtimeRequests, turnItems };
        // A card kept open changes only its time, which must not redraw it under the user's hands.
        const requests = derivePendingThreadRequests(previous);
        if (value === null || !sameData(value, requests)) value = requests;
      }
      return value;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-pending-requests:${key}`));
  });

  const statusAtomFamily = Atom.family((key: string) =>
    Atom.make((get) => get(threadStateValueAtomFamily(key)).status).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`environment-thread-status:${key}`),
    ),
  );
  const errorAtomFamily = Atom.family((key: string) =>
    Atom.make((get) => Option.getOrNull(get(threadStateValueAtomFamily(key)).error)).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`environment-thread-error:${key}`),
    ),
  );
  const historyAtomFamily = Atom.family((key: string) =>
    Atom.make((get) => get(threadStateValueAtomFamily(key)).history).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`environment-thread-history:${key}`),
    ),
  );

  const latestForkTargetAtomFamily = Atom.family((key: string) => {
    const { environmentId, threadId } = parseThreadKey(key);
    return Atom.make((get): LatestForkTarget | null => {
      const projectedItem = get(visibleTurnItemsAtomFamily(key)).findLast(
        ({ item }) => item.type === "assistant_message" && item.status === "completed",
      );
      if (!projectedItem) {
        const history = get(historyAtomFamily(key));
        return history.hasMoreHistory && history.historyCursor !== null
          ? {
              kind: "load-earlier",
              cursor: history.historyCursor,
              environmentId,
              threadId,
            }
          : null;
      }
      if (projectedItem.item.runId === null) return null;
      // An inherited reply belongs to its original thread, including its provider session.
      const source = get(
        threadAtomFamily(threadKey({ environmentId, threadId: projectedItem.sourceThreadId })),
      )?.projection;
      const support = source ? resolveV2ItemSupport(source, projectedItem.sourceItemId) : null;
      return canForkProjectedAssistantItem({
        projectedItem,
        capabilities: support?.providerSession?.capabilities,
      })
        ? {
            kind: "fork",
            sourceThreadId: projectedItem.sourceThreadId,
            runId: projectedItem.item.runId,
          }
        : null;
    }).pipe(
      Atom.withEquality(sameData),
      Atom.setIdleTTL(0),
      Atom.withLabel(`environment-latest-fork-target:${key}`),
    );
  });

  return {
    worktreePathAtom: (ref: ScopedThreadRef) => worktreePathAtomFamily(threadKey(ref)),
    pendingRequestsAtom: (ref: ScopedThreadRef) => pendingRequestsAtomFamily(threadKey(ref)),
    queueWorkflowAtom: (ref: ScopedThreadRef) => queueWorkflowAtomFamily(threadKey(ref)),
    queuedCountAtom: (ref: ScopedThreadRef) => queuedCountAtomFamily(threadKey(ref)),
    queueHeldAtom: (ref: ScopedThreadRef) => queueHeldAtomFamily(threadKey(ref)),
    turnSubagentsAtom: (ref: ScopedThreadRef) => turnSubagentsAtomFamily(threadKey(ref)),
    boundedWindowSequenceAtom: (ref: ScopedThreadRef) =>
      boundedWindowSequenceAtomFamily(threadKey(ref)),
    stateAtom: (ref: ScopedThreadRef) => threadStateValueAtomFamily(threadKey(ref)),
    threadAtom: (ref: ScopedThreadRef) => threadAtomFamily(threadKey(ref)),
    latestForkTargetAtom: (ref: ScopedThreadRef | null) =>
      ref === null ? NO_FORK : latestForkTargetAtomFamily(threadKey(ref)),
    visibleTurnItemsAtom: (ref: ScopedThreadRef) => visibleTurnItemsAtomFamily(threadKey(ref)),
    statusAtom: (ref: ScopedThreadRef) => statusAtomFamily(threadKey(ref)),
    errorAtom: (ref: ScopedThreadRef) => errorAtomFamily(threadKey(ref)),
    historyAtom: (ref: ScopedThreadRef) => historyAtomFamily(threadKey(ref)),
  };
}

export async function resolveLatestForkTarget(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<LatestForkTarget | null>,
  loadEarlier: (input: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly threadId: ThreadId };
  }) => Promise<ThreadHistoryLoadEarlierResult | null>,
): Promise<{ readonly sourceThreadId: ThreadId; readonly runId: RunId } | null> {
  let target = registry.get(atom);
  while (target?.kind === "load-earlier") {
    const { cursor, environmentId, threadId } = target;
    const result = await loadEarlier({ environmentId, input: { threadId } });
    if (result?._tag !== "loaded") return null;
    target = registry.get(atom);
    if (target?.kind === "load-earlier" && target.cursor === cursor) return null;
  }
  return target;
}
