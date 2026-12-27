import {
  DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
  DEFAULT_TERMINAL_ID,
  TERMINAL_WRITE_MAX_LENGTH,
  type TerminalSummary,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { Atom } from "effect/reactivity";

import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
  createEnvironmentSubscriptionAtomFamily,
} from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { requestGuarded, subscribe, type EnvironmentRpcInput } from "../rpc/client.ts";
import {
  applyTerminalAttachStreamEvent,
  applyTerminalMetadataStreamEvent,
  nextTerminalAttachSeedState,
} from "./terminalSession.ts";

/** Pieces short enough for one write each, never splitting a character made of two code units. */
function terminalWritePieces(data: string): ReadonlyArray<string> {
  const pieces: Array<string> = [];
  for (let start = 0; start < data.length;) {
    let end = Math.min(start + TERMINAL_WRITE_MAX_LENGTH, data.length);
    const last = data.charCodeAt(end - 1);
    if (end < data.length && last >= 0xd800 && last < 0xdc00) end -= 1;
    pieces.push(data.slice(start, end));
    start = end;
  }
  return pieces;
}

export function createTerminalEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  options?: { readonly streamIdleTtlMs?: number },
) {
  const lifecycleScheduler = createAtomCommandScheduler();
  const resizeScheduler = createAtomCommandScheduler();
  const terminalThreadKey = ({
    environmentId,
    input,
  }: {
    readonly environmentId: string;
    readonly input: { readonly threadId: string; readonly terminalId?: string | undefined };
  }) => JSON.stringify([environmentId, input.threadId]);
  const terminalSessionKey = ({
    environmentId,
    input,
  }: {
    readonly environmentId: string;
    readonly input: { readonly threadId: string; readonly terminalId?: string | undefined };
  }) => JSON.stringify([environmentId, input.threadId, input.terminalId ?? null]);
  const lifecycleConcurrency = { mode: "serial" as const, key: terminalThreadKey };
  const openCommand = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:terminal:open",
    tag: WS_METHODS.terminalOpen,
    scheduler: lifecycleScheduler,
    concurrency: lifecycleConcurrency,
  });
  // An attach that reaches the server ahead of a pending open is answered from the session that
  // open replaces. If its shell has ended, the window would close the terminal it just opened.
  const pendingOpens = new Map<string, Set<Promise<unknown>>>();
  const openKey = (
    environmentId: string,
    input: {
      readonly threadId: string;
      readonly terminalId?: string | undefined;
    },
  ) => JSON.stringify([environmentId, input.threadId, input.terminalId ?? DEFAULT_TERMINAL_ID]);
  const open: typeof openCommand = {
    ...openCommand,
    run: (registry, target) => {
      const key = openKey(target.environmentId, target.input);
      const opened = openCommand.run(registry, target);
      const pending = pendingOpens.get(key) ?? new Set();
      pendingOpens.set(key, pending.add(opened));
      const done = () => {
        pending.delete(opened);
        if (pending.size === 0) pendingOpens.delete(key);
      };
      opened.then(done, done);
      return opened;
    },
  };
  return {
    observe: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:terminal:observe",
      idleTtlMs: options?.streamIdleTtlMs ?? 0,
      subscribe: (input: EnvironmentRpcInput<typeof WS_METHODS.terminalObserve>) =>
        Stream.suspend(() =>
          subscribe(WS_METHODS.terminalObserve, {
            ...input,
            maxHistoryBytes: input.maxHistoryBytes ?? DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
          }).pipe(Stream.scan(nextTerminalAttachSeedState, applyTerminalAttachStreamEvent)),
        ),
    }),
    attach: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:terminal:attach",
      // A writable stream tells the server someone can answer program queries.
      // Never leave a closed window in charge of replies.
      idleTtlMs: options?.streamIdleTtlMs ?? 0,
      subscribe: (input: EnvironmentRpcInput<typeof WS_METHODS.terminalAttach>) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const attach = subscribe(WS_METHODS.terminalAttach, {
              ...input,
              maxHistoryBytes: input.maxHistoryBytes ?? DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
            }).pipe(Stream.scan(nextTerminalAttachSeedState, applyTerminalAttachStreamEvent));
            const supervisor = yield* EnvironmentSupervisor;
            const opens = pendingOpens.get(openKey(supervisor.target.environmentId, input));
            if (opens !== undefined) {
              // Interruptible wait so closing or switching chats cancels the attach immediately.
              yield* Effect.callback<void>((resume) => {
                void Promise.allSettled(opens).then(() => {
                  resume(Effect.void);
                });
              });
            }
            return attach;
          }),
        ),
    }),
    events: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:terminal:events",
      idleTtlMs: options?.streamIdleTtlMs ?? 5 * 60_000,
      tag: WS_METHODS.subscribeTerminalEvents,
    }),
    /** Every terminal of the computer. Without a value until it has said which there are. */
    metadata: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:terminal:metadata",
      subscribe: (_input: null) =>
        subscribe(WS_METHODS.subscribeTerminalMetadata, {}).pipe(
          Stream.scan((): ReadonlyArray<TerminalSummary> => [], applyTerminalMetadataStreamEvent),
          // The list to start from, which reads as "no terminal is running".
          Stream.drop(1),
        ),
    }),
    open,
    write: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:terminal:write",
      tag: WS_METHODS.terminalWrite,
      // All pieces of a long paste leave at once, in order, so a key typed next comes after them.
      execute: ({ data, ...terminal }: EnvironmentRpcInput<typeof WS_METHODS.terminalWrite>) =>
        Effect.forEach(
          terminalWritePieces(data),
          (piece) => requestGuarded(WS_METHODS.terminalWrite, { ...terminal, data: piece }),
          { concurrency: "unbounded", discard: true },
        ),
    }),
    resize: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:terminal:resize",
      tag: WS_METHODS.terminalResize,
      scheduler: resizeScheduler,
      concurrency: { mode: "latest", key: terminalSessionKey },
    }),
    clear: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:terminal:clear",
      tag: WS_METHODS.terminalClear,
      scheduler: lifecycleScheduler,
      concurrency: lifecycleConcurrency,
    }),
    restart: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:terminal:restart",
      tag: WS_METHODS.terminalRestart,
      scheduler: lifecycleScheduler,
      concurrency: lifecycleConcurrency,
    }),
    close: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:terminal:close",
      tag: WS_METHODS.terminalClose,
      scheduler: lifecycleScheduler,
      concurrency: lifecycleConcurrency,
    }),
  };
}

export * from "./terminalSession.ts";
