// @effect-diagnostics nodeBuiltinImport:off -- synchronous instruction lookup at provider-process launch.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { T3_PROJECT_FILE_NAME } from "@t3tools/contracts";
import type { OrchestrationV2AppThread } from "@t3tools/contracts";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import { registerHeavyOptIn } from "@t3tools/provider-core/server/orchestrationInstructions";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../project/ProjectService.ts";

const cwdByThreadId = new Map<string, string>();

/** ThreadLaunch records the exact cwd before provider instructions are built. */
export function rememberHeavyThreadCwd(threadId: string, cwd: string): void {
  cwdByThreadId.set(threadId, cwd);
}

export function forgetHeavyThreadCwd(threadId: string): void {
  cwdByThreadId.delete(threadId);
}

/** Synchronous by design: provider instruction builders are synchronous. */
export function heavyThreadOptedIn(threadId: string | undefined): boolean {
  if (threadId === undefined) return false;
  if ((process.env.T3CODE_CLI_PATH ?? "").trim() === "") return false;
  const cwd = cwdByThreadId.get(threadId);
  if (cwd === undefined) return false;
  try {
    return (
      parseT3ProjectFile(NodeFS.readFileSync(NodePath.join(cwd, T3_PROJECT_FILE_NAME), "utf8"))
        ?.heavy === true
    );
  } catch {
    return false;
  }
}

registerHeavyOptIn(heavyThreadOptedIn);

const rememberThread = (
  thread: Pick<OrchestrationV2AppThread, "id" | "projectId" | "worktreePath">,
  workspaceRootByProject: ReadonlyMap<string, string>,
) => {
  const cwd = thread.worktreePath ?? workspaceRootByProject.get(thread.projectId);
  if (cwd !== undefined) rememberHeavyThreadCwd(thread.id, cwd);
};

const trackProjects = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const initial = yield* Effect.option(
    Effect.all({ projectSnapshot: projects.snapshot, threads: projections.getThreadWorkspaces() }),
  );
  if (Option.isSome(initial)) {
    const workspaceRootByProject = new Map(
      initial.value.projectSnapshot.projects.map((project) => [project.id, project.workspaceRoot]),
    );
    for (const thread of initial.value.threads) {
      rememberThread(thread, workspaceRootByProject);
    }
  }

  const events = Orchestrator.streamDomainEventsFiltered(orchestrator, {
    eventTypes: ["thread.deleted", "thread.created", "thread.metadata-updated"],
  });
  yield* events.pipe(
    Stream.runForEach((event) =>
      Effect.gen(function* () {
        if (event.type === "thread.deleted") {
          forgetHeavyThreadCwd(event.payload.id);
          return;
        }
        if (event.type !== "thread.created" && event.type !== "thread.metadata-updated") return;
        if (event.payload.worktreePath !== null) {
          rememberHeavyThreadCwd(event.payload.id, event.payload.worktreePath);
          return;
        }
        const project = yield* Effect.option(projects.getById(event.payload.projectId));
        if (Option.isSome(project) && Option.isSome(project.value)) {
          rememberHeavyThreadCwd(event.payload.id, project.value.value.workspaceRoot);
        }
      }),
    ),
    Effect.catchCause((cause) =>
      Effect.logWarning("heavy instruction project tracking stopped", { cause }),
    ),
    Effect.forkScoped,
  );
});

/** Keeps project opt-in lookups populated across server restarts; it carries no queue state. */
export const layer = Layer.effectDiscard(trackProjects);
