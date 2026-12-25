import {
  ORCHESTRATION_V2_WS_METHODS,
  type EnvironmentId,
  type OrchestrationV2ThreadShell,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import type * as EnvironmentRegistry from "../connection/registry.ts";
import { AsyncResult, Atom } from "effect/reactivity";
import type { EnvironmentShellState } from "./shell.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { request } from "../rpc/client.ts";
import { createEnvironmentQueryAtomFamily } from "./runtime.ts";

/** Missing cards read one shell, once per connection generation or removal, never a transcript. */
export function createCreatedChatShellAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
  shellState: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellState>,
  shellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>,
) {
  const query = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:created-chat-shell",
    execute: (input: {
      readonly threadId: ScopedThreadRef["threadId"];
      readonly generation: number;
      readonly removedAt: number;
    }) => request(ORCHESTRATION_V2_WS_METHODS.getThreadShell, { threadId: input.threadId }),
    staleTimeMs: Number.POSITIVE_INFINITY,
    idleTtlMs: 60_000,
  });
  const family = Atom.family((key: string) => {
    const [environmentId, threadId] = key.split("\n") as [
      EnvironmentId,
      ScopedThreadRef["threadId"],
    ];
    const ref = { environmentId, threadId };
    return Atom.make((get): OrchestrationV2ThreadShell | null | undefined => {
      const live = get(shellAtom(ref));
      if (live !== null) return live.source;
      // Until a lookup answers, the last known row stands: a finished chat never goes back to
      // "Starting" because the connection dropped or came back.
      const lastKnown = Option.getOrUndefined(
        get.self<OrchestrationV2ThreadShell | null | undefined>(),
      );
      const state = get(shellState(environmentId));
      if (state.generation === 0) return lastKnown;
      const result = get(
        query({
          environmentId,
          input: {
            threadId,
            generation: state.generation,
            removedAt: state.removedAt.get(threadId) ?? 0,
          },
        }),
      );
      return Option.getOrElse(AsyncResult.value(result), () => lastKnown);
    });
  });
  return (ref: ScopedThreadRef) => family(`${ref.environmentId}\n${ref.threadId}`);
}
