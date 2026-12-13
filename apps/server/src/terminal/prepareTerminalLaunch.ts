import {
  AuthOrchestrationReadScope,
  AuthSourceControlWriteScope,
  AuthTerminalOperateScope,
  ThreadId,
  type AuthEnvironmentScope,
  type TerminalAttachInput,
  type TerminalCwdNotFoundError,
} from "@t3tools/contracts";
import { isUncPath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import {
  makeManagedWorktreeRestore,
  type WorktreeThread,
} from "../workspace/restoreMissingWorktree.ts";
import { isInsideRealRoot } from "../workspace/WorkspaceScope.ts";
import { TerminalCwdRecovery } from "./Manager.ts";

export const makePrepareTerminalLaunch = Effect.fn("prepareTerminalLaunch.make")(function* <E>(
  getThreadShell: (threadId: ThreadId) => Effect.Effect<WorktreeThread | null, E>,
  scopes: ReadonlyArray<AuthEnvironmentScope>,
) {
  const path = yield* Path.Path;
  const restore = yield* makeManagedWorktreeRestore;
  const permitted =
    scopes.includes(AuthTerminalOperateScope) &&
    scopes.includes(AuthOrchestrationReadScope) &&
    scopes.includes(AuthSourceControlWriteScope);
  return Effect.fnUntraced(function* <Input extends TerminalAttachInput>(input: Input) {
    const unchanged = { input, recover: TerminalCwdRecovery.defaultValue() };
    if (!permitted || !input.cwd || isUncPath(input.cwd) || path.resolve(input.cwd) !== input.cwd)
      return unchanged;
    const currentThread = () =>
      getThreadShell(ThreadId.make(input.threadId)).pipe(Effect.orElseSucceed(() => null));
    // An ordinary attach already supplies a lease root and needs no database read.
    const root = input.worktreePath ?? (yield* currentThread())?.worktreePath;
    if (
      !root ||
      isUncPath(root) ||
      path.resolve(root) !== root ||
      !isInsideRealRoot(root, input.cwd, path)
    )
      return unchanged;
    // The request can suggest a lease, never which checkout to recreate. Recheck
    // the server's binding after acquiring the lease and finding a missing cwd.
    return {
      input: { ...input, worktreePath: root },
      recover: (error: TerminalCwdNotFoundError) =>
        Effect.gen(function* () {
          const thread = yield* currentThread();
          if (!thread || thread.worktreePath !== root || !thread.branch) return yield* error;
          yield* restore(thread).pipe(Effect.mapError(() => error));
        }),
    };
  });
});
