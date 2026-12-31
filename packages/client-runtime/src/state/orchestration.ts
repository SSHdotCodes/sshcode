import { type EnvironmentId, ORCHESTRATION_V2_WS_METHODS, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { HttpClient } from "effect/http";
import { Atom } from "effect/reactivity";

import { applyCommandOutputFrame, EMPTY_COMMAND_OUTPUT } from "./commandOutput.ts";
import { restoreArchivedThreads } from "./archivedThreads.ts";

import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
  createEnvironmentCommand,
} from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as ManagedRelayDpopSigner from "../relay/managedRelay.ts";
import { subscribe, request, EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import { fetchEnvironmentThreadTranscript } from "./threadTranscriptHttp.ts";

export function createOrchestrationEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | HttpClient.HttpClient | R, E>,
  options: {
    /** From `createArchiveChangesAtomFamily`: re-reads the archive when a chat leaves the list. */
    readonly archiveChangesAtom?: (environmentId: EnvironmentId) => Atom.Atom<unknown>;
  } = {},
) {
  return {
    threadTranscript: createEnvironmentCommand(runtime, {
      label: "environment-data:orchestration:thread-transcript",
      execute: (input: { readonly threadId: ThreadId; readonly forExport?: true }) =>
        Effect.gen(function* () {
          const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
          const prepared = yield* SubscriptionRef.get(supervisor.prepared);
          if (Option.isNone(prepared)) {
            return yield* new EnvironmentRpcUnavailableError({
              environmentId: supervisor.target.environmentId,
              message: "The source computer is not connected.",
            });
          }
          return yield* fetchEnvironmentThreadTranscript({
            prepared: prepared.value,
            threadId: input.threadId,
            signer: yield* Effect.serviceOption(ManagedRelayDpopSigner.ManagedRelayDpopSigner),
            forExport: input.forExport === true,
            remoteAuthorization: yield* Effect.serviceOption(
              RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
            ),
          });
        }),
    }),
    v2: {
      dispatchCommand: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:orchestration-v2:dispatch-command",
        tag: ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
      }),
      threadProjection: createEnvironmentRpcQueryAtomFamily(runtime, {
        label: "environment-data:orchestration-v2:thread-projection",
        tag: ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
        staleTimeMs: 0,
        idleTtlMs: 0,
      }),
      shell: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
        label: "environment-data:orchestration-v2:shell",
        tag: ORCHESTRATION_V2_WS_METHODS.subscribeShell,
      }),
      thread: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
        label: "environment-data:orchestration-v2:thread",
        tag: ORCHESTRATION_V2_WS_METHODS.subscribeThread,
        idleTtlMs: 0,
      }),
      // One expanded command row's output. Mounted only while the row is open,
      // and released as soon as it closes, so hidden rows receive nothing.
      commandOutput: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
        label: "environment-data:orchestration-v2:command-output",
        tag: ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput,
        idleTtlMs: 0,
        // `scan` emits its seed first; skipping it keeps the row "loading" until the first frame.
        transform: (frames) =>
          frames.pipe(
            Stream.scan(() => EMPTY_COMMAND_OUTPUT, applyCommandOutputFrame),
            Stream.filter((view) => view !== EMPTY_COMMAND_OUTPUT),
          ),
      }),
    },
    turnNotebook: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:orchestration:turn-notebook",
      tag: ORCHESTRATION_V2_WS_METHODS.getTurnDiff,
    }),
    turnDiff: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:turn-diff",
      tag: ORCHESTRATION_V2_WS_METHODS.getTurnDiff,
    }),
    workflowScript: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:workflow-script",
      tag: ORCHESTRATION_V2_WS_METHODS.getWorkflowScript,
      // Scripts are immutable per run: cache generously.
      staleTimeMs: 300_000,
      idleTtlMs: 300_000,
    }),
    monitors: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:orchestration:monitors",
      tag: ORCHESTRATION_V2_WS_METHODS.subscribeMonitors,
      idleTtlMs: 0,
    }),
    stopMonitor: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:orchestration:stop-monitor",
      tag: ORCHESTRATION_V2_WS_METHODS.stopMonitor,
    }),
    stopWorkflow: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:orchestration:stop-workflow",
      tag: ORCHESTRATION_V2_WS_METHODS.stopWorkflow,
    }),
    // "Take over subagents": read when the menu opens, so no list is kept up to date.
    subagentTakeoverSources: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:orchestration:subagent-takeover-sources",
      tag: ORCHESTRATION_V2_WS_METHODS.subagentTakeoverSources,
    }),
    takeOverSubagents: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:orchestration:take-over-subagents",
      tag: ORCHESTRATION_V2_WS_METHODS.takeOverSubagents,
    }),
    backgroundToolCall: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:orchestration:background-tool-call",
      tag: ORCHESTRATION_V2_WS_METHODS.backgroundToolCall,
    }),
    // Keyed by the item revision, so a live row refetches as its output grows.
    turnItem: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:turn-item",
      tag: ORCHESTRATION_V2_WS_METHODS.getTurnItem,
      staleTimeMs: 60_000,
      idleTtlMs: 60_000,
    }),
    fullThreadDiff: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:full-thread-diff",
      tag: ORCHESTRATION_V2_WS_METHODS.getFullThreadDiff,
    }),
    threadFind: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:thread-find",
      tag: ORCHESTRATION_V2_WS_METHODS.searchThread,
      staleTimeMs: 0,
      idleTtlMs: 0,
    }),
    threadFindProgressive: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:orchestration:thread-find-progressive",
      tag: ORCHESTRATION_V2_WS_METHODS.searchThreadStream,
      completeWhen: (result) => result.complete !== false,
      idleTtlMs: 0,
    }),
    threadSearch: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:thread-search",
      tag: ORCHESTRATION_V2_WS_METHODS.searchThreads,
      staleTimeMs: 30_000,
      idleTtlMs: 0,
      execute: (input, emit) =>
        Effect.gen(function* () {
          const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
          const session = yield* SubscriptionRef.get(supervisor.session);
          const config = Option.isSome(session)
            ? yield* session.value.initialConfig.pipe(Effect.orElseSucceed(() => null))
            : null;
          if (config?.threadSearchProgressive !== true)
            return yield* request(ORCHESTRATION_V2_WS_METHODS.searchThreads, input);
          return yield* subscribe(ORCHESTRATION_V2_WS_METHODS.searchThreadsStream, input).pipe(
            Stream.takeUntil((result) => result.complete !== false),
            Stream.tap(emit),
            Stream.runFold(
              () =>
                ({ matches: [] }) as import("@t3tools/contracts").OrchestrationSearchThreadsResult,
              (_, result) => result,
            ),
          );
        }),
    }),
    searchIndexStatus: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:search-index-status",
      tag: ORCHESTRATION_V2_WS_METHODS.searchIndexStatus,
      staleTimeMs: 0,
      idleTtlMs: 0,
      refreshIntervalMs: 3000,
    }),
    rebuildSearchIndex: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rebuild-search-index",
      tag: ORCHESTRATION_V2_WS_METHODS.rebuildSearchIndex,
    }),
    archivedShellSnapshot: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:archived-shell-snapshot",
      tag: ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot,
      refreshTrigger: ({ environmentId }) => options.archiveChangesAtom?.(environmentId),
      execute: (_input, _emit, previous) => {
        const held = Option.getOrUndefined(previous);
        return request(ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot, {
          knownThreadsDigest: held?.threadsDigest ?? null,
        }).pipe(Effect.map((snapshot) => restoreArchivedThreads(held, snapshot)));
      },
    }),
    // Read right before deleting a worktree, so never served from cache.
    worktreeThreadIds: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:worktree-thread-ids",
      tag: ORCHESTRATION_V2_WS_METHODS.getWorktreeThreadIds,
      staleTimeMs: 0,
      idleTtlMs: 0,
    }),
  };
}
