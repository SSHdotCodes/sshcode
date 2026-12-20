import {
  OrchestratorMcpFailure,
  type ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import type { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import type { ProjectService } from "../project/ProjectService.ts";
import { privateCommandChat } from "../bots/botsRuntime.ts";
import type { ProjectCommands, ProjectCaller } from "./ProjectCommands.ts";
import { repositoryAt } from "./ProjectWorkspace.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";

export const commandDenied = () =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: "Use these keys in a private chat.",
  });

export function makeChatKeyScope(
  threads: ThreadManagementService["Service"],
  projects: ProjectService["Service"],
  commands: ProjectCommands | undefined,
  sharing: (thread: OrchestrationV2ThreadShell) => Effect.Effect<"shared" | "unreadable" | "clear">,
) {
  const read = (id: ThreadId) =>
    Effect.gen(function* () {
      const shell = yield* threads.getThreadShell(id).pipe(Effect.mapError(commandDenied));
      if (!shell || shell.archivedAt || shell.deletedAt || shell.id !== id)
        return yield* commandDenied();
      return shell;
    });

  // A fork is its own chat. Only actual subagent edges inherit an approval.
  const inspect = (thread: ThreadId) =>
    Effect.gen(function* () {
      if (!commands) return yield* commandDenied();
      const shell = yield* read(thread);
      if ((yield* sharing(shell)) !== "clear") return yield* commandDenied();
      const ancestors: ThreadId[] = [];
      let edge = shell;
      for (let depth = 0; edge.lineage.relationshipToParent === "subagent"; depth++) {
        const { parentThreadId, parentEnvironmentId } = edge.lineage;
        if (
          depth >= 63 ||
          !parentThreadId ||
          parentThreadId === thread ||
          parentEnvironmentId !== undefined ||
          ancestors.includes(parentThreadId)
        )
          return yield* commandDenied();
        ancestors.push(parentThreadId);
        edge = yield* read(parentThreadId);
      }
      const privateNow = () => privateCommandChat(thread);
      if (!privateNow()) return yield* commandDenied();
      const project = yield* projects.getById(shell.projectId).pipe(Effect.mapError(commandDenied));
      if (Option.isNone(project)) return yield* commandDenied();
      const { title, id, workspaceRoot, repositoryIdentity } = project.value;
      const live = yield* threads.getThreadRecords(thread, []).pipe(Effect.mapError(commandDenied));
      if (
        live.thread.projectId !== shell.projectId ||
        live.thread.worktreePath !== shell.worktreePath
      )
        return yield* commandDenied();
      const repo = live.thread.worktreePending
        ? undefined
        : yield* Effect.promise(() => repositoryAt(shell.worktreePath ?? workspaceRoot));
      const chat = {
        device: commands.machine,
        id: thread,
        title:
          shell.title
            .slice(0, 256)
            .replace(/\p{Cc}/gu, " ")
            .trim() || "Untitled chat",
      };
      return {
        chat,
        project: { id, name: title },
        repo,
        repositoryIdentity,
        ancestors,
        privateNow,
      };
    });

  const caller = (
    scope: McpInvocationScope,
  ): Effect.Effect<ProjectCaller, OrchestratorMcpFailure> =>
    Effect.gen(function* () {
      if (!scope.thread || scope.client || scope.arrivedThroughProxy) return yield* commandDenied();
      const thread = scope.thread.threadId;
      const local = yield* inspect(thread);
      const { privateNow, project, repo, chat, ancestors } = local;
      const current = () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const live = yield* inspect(thread);
            if (
              !privateNow() ||
              !Equal.equals(ancestors, live.ancestors) ||
              project.id !== live.project.id ||
              repo?.root !== live.repo?.root
            )
              return false;
            return true;
          }).pipe(Effect.orElseSucceed(() => false)),
        );
      return {
        thread,
        chat,
        ancestors,
        privateNow,
        project,
        current,
        peerRoot: () => Promise.resolve(undefined),
        ...(repo ? { repo } : {}),
      };
    });

  return { caller };
}
