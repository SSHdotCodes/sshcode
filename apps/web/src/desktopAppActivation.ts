import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  ensureBrowseDirectoryPath,
  findProjectByPath,
  normalizeProjectPathForComparison,
} from "./lib/projectPaths";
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
  readonly projects: () => readonly DesktopAppActivationProject[];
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

function newestChatInFolder(
  path: string,
  projects: readonly DesktopAppActivationProject[],
  chats: readonly Chat[],
) {
  const folder = normalizeProjectPathForComparison(path);
  let root = "";
  let owner: ProjectId | null = null;
  function consider(path: string, projectId: ProjectId) {
    const candidate = normalizeProjectPathForComparison(path);
    if (!candidate || candidate.length < root.length) return;
    if (folder !== candidate && !folder.startsWith(ensureBrowseDirectoryPath(candidate))) return;
    if (root === candidate) {
      if (owner !== projectId) owner = null;
    } else {
      root = candidate;
      owner = projectId;
    }
  }

  // Pick the checkout first. An empty project or archived worktree still hides its parent.
  for (const project of projects) consider(project.workspaceRoot, project.id);
  for (const chat of chats) {
    if (chat.worktreePath) consider(chat.worktreePath, chat.projectId);
  }
  if (owner === null) return;

  const main = projects.some(
    (project) =>
      project.id === owner && normalizeProjectPathForComparison(project.workspaceRoot) === root,
  );
  let newest: Chat | undefined;
  let tied = false;
  for (const chat of chats) {
    if (chat.projectId !== owner || chat.archivedAt) continue;
    if (chat.worktreePath ? normalizeProjectPathForComparison(chat.worktreePath) !== root : !main)
      continue;
    if (!newest || chat.createdAt > newest.createdAt) {
      newest = chat;
      tied = false;
    } else if (chat.createdAt === newest.createdAt) {
      tied = true;
    }
  }
  return tied ? undefined : newest;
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

  const localProjects = () =>
    dependencies.projects().filter((project) => project.environmentId === target.environmentId);
  if (request.type === "open-chat") {
    const chats = dependencies
      .chats()
      .filter(
        (chat) =>
          !chat.deletedAt &&
          (!request.environmentId || request.environmentId === chat.environmentId) &&
          (request.threadId === null
            ? chat.environmentId === target.environmentId
            : chat.id === request.threadId),
      );
    if (request.threadId !== null && chats.length > 1)
      return failure(request.requestId, "ambiguous-chat", "Select a computer for this chat ID.");
    const selected =
      request.threadId === null
        ? newestChatInFolder(request.workspaceRoot, localProjects(), chats)
        : chats[0];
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

  let projectId = findProjectByPath(localProjects(), request.workspaceRoot)?.id ?? null;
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
