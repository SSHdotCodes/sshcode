import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  handleDesktopAppActivationRequest,
  type DesktopAppActivationDependencies,
} from "./desktopAppActivation";

const environmentId = EnvironmentId.make("primary");
const existingProjectId = ProjectId.make("project-existing");
const createdProjectId = ProjectId.make("project-created");
const threadId = ThreadId.make("thread-1");
const request = {
  version: 1,
  requestId: "request-1",
  type: "open-workspace",
  workspaceRoot: "/workspace/project",
  platform: "linux",
} as const;

function dependencies(
  overrides: Partial<DesktopAppActivationDependencies> = {},
): DesktopAppActivationDependencies {
  return {
    chats: () => [],
    showChat: vi.fn(async () => undefined),
    getTarget: () => ({ environmentId, platform: "linux" }),
    projects: () => [
      { id: existingProjectId, environmentId, workspaceRoot: request.workspaceRoot },
    ],
    createProject: vi.fn(async () => createdProjectId),
    waitForProject: vi.fn(async () => undefined),
    openThread: vi.fn(async () => ({ threadId })),
    ...overrides,
  };
}

describe("desktop app activation", () => {
  it("reuses an existing project and opens a new thread", async () => {
    const deps = dependencies();

    const response = await handleDesktopAppActivationRequest(request, deps);

    expect(deps.createProject).not.toHaveBeenCalled();
    expect(deps.openThread).toHaveBeenCalledWith({ environmentId, projectId: existingProjectId });
    expect(response).toEqual({
      version: 1,
      requestId: request.requestId,
      ok: true,
      projectId: existingProjectId,
      threadId,
    });
  });

  it("waits for a created project before it opens the thread", async () => {
    const order: string[] = [];
    const deps = dependencies({
      projects: () => [],
      createProject: vi.fn(async () => {
        order.push("create");
        return createdProjectId;
      }),
      waitForProject: vi.fn(async () => {
        order.push("project-event");
      }),
      openThread: vi.fn(async () => {
        order.push("open-thread");
        return { threadId };
      }),
    });

    const response = await handleDesktopAppActivationRequest(request, deps);

    expect(order).toEqual(["create", "project-event", "open-thread"]);
    expect(response).toMatchObject({ ok: true, projectId: createdProjectId });
  });

  it("still adds the exact subfolder as its own project for t3 app", async () => {
    const workspaceRoot = request.workspaceRoot + "/src";
    const deps = dependencies();
    expect(
      await handleDesktopAppActivationRequest({ ...request, workspaceRoot }, deps),
    ).toMatchObject({ ok: true, projectId: createdProjectId });
    expect(deps.createProject).toHaveBeenCalledWith(environmentId, workspaceRoot);
  });

  it("rejects a Windows path when the primary environment is WSL", async () => {
    const response = await handleDesktopAppActivationRequest(
      { ...request, platform: "win32" },
      dependencies({ getTarget: () => ({ environmentId, platform: "linux" }) }),
    );

    expect(response).toMatchObject({ ok: false, code: "platform-mismatch" });
  });

  it("returns a project error without opening a thread", async () => {
    const openThread = vi.fn(async () => ({ threadId }));
    const response = await handleDesktopAppActivationRequest(
      request,
      dependencies({
        projects: () => [],
        createProject: vi.fn(async () => {
          throw new Error("Project path is not available.");
        }),
        openThread,
      }),
    );

    expect(response).toMatchObject({
      ok: false,
      code: "project-create-failed",
      message: "Project path is not available.",
    });
    expect(openThread).not.toHaveBeenCalled();
  });
});

describe("open an existing chat", () => {
  const open = { ...request, type: "open-chat", threadId: null } as const;
  const row = (name: string, day: number) => ({
    id: ThreadId.make(name),
    environmentId,
    projectId: existingProjectId,
    worktreePath: null,
    createdAt: `2026-01-0${day}T00:00:00Z`,
    deletedAt: null,
    archivedAt: null,
    workspaceRoot: request.workspaceRoot,
  });

  it("uses the actual checkout, newest creation date and local computer for a folder", async () => {
    const deps = dependencies({
      chats: () => [
        row("old", 1),
        row("new", 2),
        { ...row("unrelated", 4), worktreePath: "/elsewhere" },
        { ...row("other", 5), environmentId: EnvironmentId.make("remote") },
        { ...row("archive", 6), archivedAt: "2026-01-07" },
      ],
    });
    expect(await handleDesktopAppActivationRequest(open, deps)).toMatchObject({
      ok: true,
      threadId: "new",
    });
    expect(deps.showChat).toHaveBeenCalledWith({ environmentId, threadId: "new" });
    expect(
      await handleDesktopAppActivationRequest({ ...open, workspaceRoot: "/elsewhere" }, deps),
    ).toMatchObject({ ok: true, threadId: "unrelated" });
    expect(
      await handleDesktopAppActivationRequest({ ...open, workspaceRoot: "/missing" }, deps),
    ).toMatchObject({ ok: false });
    expect(deps.createProject).not.toHaveBeenCalled();
    expect(deps.openThread).not.toHaveBeenCalled();
  });

  const project = (workspaceRoot: string, id = existingProjectId) => ({
    workspaceRoot,
    id,
    environmentId,
  });
  const inside = (workspaceRoot: string) => ({ ...open, workspaceRoot });

  it("opens the newest local chat in the closest project, however new its parent's chat is", async () => {
    const child = ProjectId.make("child");
    const root = "/workspace/project/child";
    const deps = dependencies({
      projects: () => [
        project(root, child),
        project(request.workspaceRoot),
        { ...project(root), environmentId: EnvironmentId.make("other") },
      ],
      chats: () => [
        { ...row("older", 1), projectId: child },
        { ...row("newer", 2), projectId: child },
        row("parent", 5),
        { ...row("archived", 6), projectId: child, archivedAt: "2026-01-07" },
        { ...row("deleted", 7), projectId: child, deletedAt: "2026-01-08" },
      ],
    });
    expect(await handleDesktopAppActivationRequest(inside(root + "/src/lib/"), deps)).toMatchObject(
      { ok: true, threadId: "newer" },
    );
    expect(deps.showChat).toHaveBeenCalledWith({ environmentId, threadId: "newer" });
    expect(deps.createProject).not.toHaveBeenCalled();
  });

  it("opens nested worktrees separately from the project's own folder", async () => {
    const worktreePath = request.workspaceRoot + "/checkouts/feature";
    const deps = dependencies({
      chats: () => [row("parent", 6), { ...row("feature", 2), worktreePath }],
    });
    expect(
      await handleDesktopAppActivationRequest(inside(worktreePath + "/src"), deps),
    ).toMatchObject({ ok: true, threadId: "feature" });
    expect(
      await handleDesktopAppActivationRequest(inside(request.workspaceRoot + "/src"), deps),
    ).toMatchObject({ ok: true, threadId: "parent" });
  });

  it("never falls through an empty project or an archived worktree to the enclosing project", async () => {
    const root = request.workspaceRoot + "/child";
    const worktreePath = request.workspaceRoot + "/checkout";
    const deps = dependencies({
      projects: () => [project(request.workspaceRoot), project(root, ProjectId.make("child"))],
      chats: () => [
        row("parent", 6),
        { ...row("feature", 2), worktreePath, archivedAt: "2026-01-07" },
      ],
    });
    for (const folder of [
      root,
      root + "/src",
      worktreePath + "/src",
      request.workspaceRoot + "-other/src",
      "/workspace",
    ]) {
      expect(await handleDesktopAppActivationRequest(inside(folder), deps)).toMatchObject({
        ok: false,
        code: "chat-not-found",
      });
    }
    expect(deps.showChat).not.toHaveBeenCalled();
  });

  it("does not choose between two local projects with the same folder", async () => {
    const other = ProjectId.make("other");
    const deps = dependencies({
      projects: () => [project(request.workspaceRoot), project(request.workspaceRoot + "/", other)],
      chats: () => [row("first", 2), { ...row("second", 4), projectId: other }],
    });
    for (const folder of [request.workspaceRoot, request.workspaceRoot + "/src"]) {
      expect(await handleDesktopAppActivationRequest(inside(folder), deps)).toMatchObject({
        ok: false,
      });
    }
    expect(deps.showChat).not.toHaveBeenCalled();
  });

  it("does not choose between a worktree and another project at the same location", async () => {
    const worktreePath = request.workspaceRoot + "/checkout";
    const other = ProjectId.make("other");
    const deps = dependencies({
      projects: () => [project(request.workspaceRoot), project(worktreePath, other)],
      chats: () => [
        { ...row("first", 2), worktreePath },
        { ...row("second", 4), projectId: other },
      ],
    });
    expect(
      await handleDesktopAppActivationRequest(inside(worktreePath + "/src"), deps),
    ).toMatchObject({ ok: false });
    expect(deps.showChat).not.toHaveBeenCalled();
  });

  it("does not guess between chats tied for newest in a checkout", async () => {
    const deps = dependencies({ chats: () => [row("first", 2), row("second", 2)] });
    expect(
      await handleDesktopAppActivationRequest(inside(request.workspaceRoot + "/src"), deps),
    ).toMatchObject({ ok: false });
    expect(deps.showChat).not.toHaveBeenCalled();
  });

  it("respects Windows drive, case and separator rules in subfolders", async () => {
    const deps = dependencies({
      getTarget: () => ({ environmentId, platform: "windows" }),
      projects: () => [project("C:/Work/Example/")],
      chats: () => [row("local", 1)],
    });
    expect(
      await handleDesktopAppActivationRequest(
        { ...inside("c:\\WORK\\example\\lib"), platform: "win32" },
        deps,
      ),
    ).toMatchObject({ ok: true, threadId: "local" });
  });

  it("refuses an ambiguous ID and opens the selected computer even across platforms", async () => {
    const remote = EnvironmentId.make("remote");
    const deps = dependencies({
      chats: () => [row("same", 1), { ...row("same", 2), environmentId: remote }],
    });
    const byId = { ...open, threadId: ThreadId.make("same"), platform: "darwin" as const };
    expect(await handleDesktopAppActivationRequest(byId, deps)).toMatchObject({
      ok: false,
      code: "ambiguous-chat",
    });
    expect(deps.showChat).not.toHaveBeenCalled();
    expect(
      await handleDesktopAppActivationRequest({ ...byId, environmentId: remote }, deps),
    ).toMatchObject({ ok: true, threadId: "same" });
    expect(deps.showChat).toHaveBeenCalledWith({ environmentId: remote, threadId: "same" });
  });
});
