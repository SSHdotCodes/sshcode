import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import type {
  DesktopAppActivationFailure,
  DesktopAppActivationRequest,
  DesktopAppActivationResponse,
  EnvironmentId,
  ExecutionEnvironmentPlatformOs,
  ProjectId,
  ScopedProjectRef,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";

export interface DesktopAppActivationProject {
  readonly id: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
}

export interface DesktopAppActivationTarget {
  readonly environmentId: EnvironmentId;
  readonly platform: ExecutionEnvironmentPlatformOs;
}

type Chat = Pick<
  EnvironmentThreadShell,
  "id" | "projectId" | "environmentId" | "worktreePath" | "createdAt" | "deletedAt" | "archivedAt"
>;

export interface DesktopAppActivationDependencies {
  readonly chats: () => readonly Chat[];
  readonly showChat: (ref: ScopedThreadRef) => Promise<void>;
  readonly getTarget: () => DesktopAppActivationTarget | null;
  readonly findProject: (
    environmentId: EnvironmentId,
    workspaceRoot: string,
  ) => DesktopAppActivationProject | null;
  readonly createProject: (
    environmentId: EnvironmentId,
    workspaceRoot: string,
  ) => Promise<ProjectId>;
  readonly waitForProject: (projectRef: ScopedProjectRef) => Promise<void>;
  readonly openThread: (
    projectRef: ScopedProjectRef,
  ) => Promise<{ readonly threadId: ThreadId } | null>;
}

function failure(
  requestId: string,
  code: DesktopAppActivationFailure["code"],
  message: string,
): DesktopAppActivationFailure {
  return { version: 1, requestId, ok: false, code, message };
}

function desktopPlatformToEnvironmentOs(
  platform: DesktopAppActivationRequest["platform"],
): ExecutionEnvironmentPlatformOs {
  return platform === "win32" ? "windows" : platform;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim().length > 0 ? error.message : fallback;
}

export async function handleDesktopAppActivationRequest(
  request: DesktopAppActivationRequest,
  dependencies: DesktopAppActivationDependencies,
): Promise<DesktopAppActivationResponse> {
  const target = dependencies.getTarget();
  if (target === null) {
    return failure(request.requestId, "environment-unavailable", "This computer is not connected.");
  }

  const requestPlatform = desktopPlatformToEnvironmentOs(request.platform);
  if (
    requestPlatform !== target.platform &&
    (request.type === "open-workspace" || request.threadId === null)
  ) {
    return failure(
      request.requestId,
      "platform-mismatch",
      `The command path is for ${requestPlatform}, but the desktop app's main computer uses ${target.platform}. Cross-platform path mapping is not supported.`,
    );
  }

  if (request.type === "open-chat") {
    let selected: Chat | undefined;
    const folder = normalizeProjectPathForComparison(request.workspaceRoot);
    const project =
      request.threadId === null ? dependencies.findProject(target.environmentId, folder) : null;
    for (const chat of dependencies.chats()) {
      if (chat.deletedAt || (request.environmentId && request.environmentId !== chat.environmentId))
        continue;
      if (request.threadId !== null) {
        if (request.threadId !== chat.id) continue;
        if (selected)
          return failure(
            request.requestId,
            "ambiguous-chat",
            "Select a computer for this chat ID.",
          );
      } else {
        if (
          chat.environmentId !== target.environmentId ||
          chat.archivedAt ||
          (chat.worktreePath
            ? normalizeProjectPathForComparison(chat.worktreePath) !== folder
            : chat.projectId !== project?.id) ||
          (selected && selected.createdAt >= chat.createdAt)
        )
          continue;
      }
      selected = chat;
    }
    if (!selected)
      return failure(request.requestId, "chat-not-found", "No matching chat was found.");
    try {
      await dependencies.showChat({ environmentId: selected.environmentId, threadId: selected.id });
      return {
        version: 1,
        requestId: request.requestId,
        ok: true,
        projectId: selected.projectId,
        threadId: selected.id,
      };
    } catch {
      return failure(request.requestId, "thread-open-failed", "SSHCode could not open this chat.");
    }
  }

  let projectId = dependencies.findProject(target.environmentId, request.workspaceRoot)?.id ?? null;
  if (projectId === null) {
    try {
      projectId = await dependencies.createProject(target.environmentId, request.workspaceRoot);
      await dependencies.waitForProject({ environmentId: target.environmentId, projectId });
    } catch (error) {
      return failure(
        request.requestId,
        "project-create-failed",
        errorMessage(error, "SSHCode could not add the project."),
      );
    }
  }

  try {
    const opened = await dependencies.openThread({
      environmentId: target.environmentId,
      projectId,
    });
    if (opened === null) {
      return failure(
        request.requestId,
        "thread-open-failed",
        "SSHCode could not open a new chat for the project.",
      );
    }
    return {
      version: 1,
      requestId: request.requestId,
      ok: true,
      projectId,
      threadId: opened.threadId,
    };
  } catch (error) {
    return failure(
      request.requestId,
      "thread-open-failed",
      errorMessage(error, "SSHCode could not open a new chat for the project."),
    );
  }
}
