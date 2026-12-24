/**
 * A chat that Auto started on a light model can grow into work that suits a stronger one. When
 * the owner's newest message clearly asks for such work, the chat keeps the stronger model the
 * router would pick for it, and its model menu points at it once. The model itself never changes
 * here, the message is never held up, and a chat is only ever told once.
 */
import {
  type AutoModelRoute,
  CommandId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  type OrchestrationV2ServerCommand,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { isOwnerSession } from "../auth/ownerAccess.ts";
import type { AutoModel } from "./AutoModel.ts";

/** Still on the light model Auto picked, in a chat of the owner's own, and not told yet. */
export const mayOutgrow = (thread: OrchestrationV2AppThread | null) => {
  const auto = thread?.autoModel;
  return (
    auto?.picked === true &&
    auto.light === true &&
    auto.outgrown === undefined &&
    auto.modelSelection.model === thread?.modelSelection.model &&
    thread.lineage.relationshipToParent !== "subagent"
  );
};

export const outgrownCommand = (
  threadId: ThreadId,
  route: AutoModelRoute,
): OrchestrationV2ServerCommand => ({
  type: "thread.metadata.update",
  commandId: CommandId.make(`auto-outgrown:${threadId}`),
  threadId,
  autoModelOutgrown: route,
});

interface OutgrownInput<E2, E3> {
  readonly session: Parameters<typeof isOwnerSession>[0];
  readonly command: OrchestrationV2Command;
  readonly auto: AutoModel["Service"] | undefined;
  readonly getThread: (threadId: ThreadId) => Effect.Effect<OrchestrationV2AppThread | null, E2>;
  readonly dispatch: (command: OrchestrationV2ServerCommand) => Effect.Effect<unknown, E3>;
}

/** Looks at the message a command sent, if any. Null where there is nothing to look at. */
export const outgrownCheck = <E2, E3>({
  auto,
  command,
  ...input
}: OutgrownInput<E2, E3>): Effect.Effect<void> | null =>
  auto === undefined || command.type !== "message.dispatch" || !isOwnerSession(input.session)
    ? null
    : Effect.gen(function* () {
        const thread = yield* input.getThread(command.threadId);
        if (thread === null || !mayOutgrow(thread)) return;
        const route = yield* auto.strongerForFollowUp({
          projectId: thread.projectId,
          text: command.text,
          attachments: command.attachments,
          current: thread.modelSelection,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
        });
        if (route !== null) yield* input.dispatch(outgrownCommand(command.threadId, route));
      }).pipe(Effect.ignoreCause);

/** Runs a client's command, then the check beside its answer, never before it. */
export const withOutgrownCheck = <A, E, R, E2, E3>(
  dispatch: Effect.Effect<A, E, R>,
  input: OutgrownInput<E2, E3>,
): Effect.Effect<A, E, R> => {
  const check = outgrownCheck(input);
  return check === null
    ? dispatch
    : dispatch.pipe(Effect.tap(() => Effect.forkDetach(check, { startImmediately: true })));
};
