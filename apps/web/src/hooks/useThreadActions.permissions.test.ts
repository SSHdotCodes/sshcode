import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  EnvironmentAuthorizationError,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

const state = vi.hoisted(() => ({
  scopes: new Map<string, Set<string>>(),
  threads: [] as {
    environmentId: EnvironmentId;
    id: ThreadId;
    projectId: ProjectId;
    title: string;
    source: object;
    worktreePath: string | null;
    lineage: { parentThreadId: ThreadId | null; relationshipToParent: "subagent" | null };
    session: { status: "ready" | "stopped" } | null;
    latestTurn: null;
  }[],
  requests: [] as {
    action: string;
    environmentId: string;
    input: { threadId?: string; force?: boolean };
  }[],
  uncommitted: 2 as number | null,
  localEffects: [] as string[],
  clearedDrafts: [] as string[],
  confirm: vi.fn<(message: string) => Promise<boolean>>(),
  choose: vi.fn<(message: string) => Promise<string | null>>(),
  toasts: [] as string[],
  afterRequest: undefined as ((action: string) => unknown) | undefined,
  sessionLookupFails: false,
  occupants: undefined as
    | (() => {
        threadIds: ThreadId[];
        subagentParents: Record<string, ThreadId>;
        looseCommits?: number;
        nestedRepositories?: { paths: string[]; more: boolean } | null;
        keptPath?: string;
      } | null)
    | undefined,
  isPrivate: false,
  hasFallback: false,
  open: null as ScopedThreadRef | null,
  pathname: "/",
  walk: undefined as
    | { subagentResults: ScopedThreadRef[]; subagentLead: ScopedThreadRef }
    | undefined,
  navigations: [] as unknown[],
}));

vi.mock("react", () => ({
  useCallback: (callback: unknown) => callback,
  useMemo: (factory: () => unknown) => factory(),
  useRef: (current: unknown) => ({ current }),
}));
vi.mock("@tanstack/react-router", () => ({
  useRouter: () => ({
    history: { back: () => state.navigations.push("back") },
    state: {
      matches: [],
      get location() {
        return { pathname: state.pathname, state: state.walk ?? {} };
      },
    },
    navigate: async (to: unknown) => {
      state.navigations.push(to);
    },
  }),
}));
vi.mock("../state/session", () => ({
  environmentSession: { sessionStateAtom: "session" },
  readEnvironmentScope: (environmentId: string, scope: string) =>
    state.scopes.get(environmentId)?.has(scope) === true,
  readOperateRefusal: () => "This connection cannot change chats.",
}));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand:
    (action: string) =>
    async (request: { environmentId: string; input: { threadId?: string } }) => {
      state.requests.push({ action, ...request });
      const scope =
        action === "removeWorktree" ? AuthSourceControlWriteScope : AuthOrchestrationOperateScope;
      if (!state.scopes.get(request.environmentId)?.has(scope)) {
        return AsyncResult.failure(Cause.fail(new Error("Server denied the request")));
      }
      state.afterRequest?.(action);
      if (action === "refreshStatus" && state.uncommitted === null)
        return AsyncResult.failure(Cause.fail(new Error("Status unavailable")));
      return AsyncResult.success(
        action === "refreshStatus"
          ? { workingTree: { files: Array.from({ length: state.uncommitted ?? 0 }, () => ({})) } }
          : undefined,
      );
    },
}));
vi.mock("../state/orchestration", () => ({
  orchestrationEnvironment: { worktreeThreadIds: "worktreeThreadIds" },
}));
vi.mock("../state/server", async (original) => {
  const { Atom } = await import("effect/reactivity");
  const configs = {
    get: () => (state.occupants === undefined ? undefined : { shellThreadFamilies: true }),
  };
  return {
    ...(await original<typeof import("../state/server")>()),
    environmentServerConfigsAtom: Atom.make(configs),
  };
});
vi.mock("../state/use-atom-query-runner", () => ({
  useAtomQueryRunner: (query: string) => async (environmentId: string) =>
    query === "worktreeThreadIds"
      ? ((occupants) =>
          occupants === null
            ? AsyncResult.failure(Cause.fail(new Error("The connection dropped")))
            : AsyncResult.success(occupants))(state.occupants!())
      : state.sessionLookupFails
        ? AsyncResult.failure(Cause.fail(new Error("Session lookup failed")))
        : AsyncResult.success({
            authenticated: true,
            scopes: [...(state.scopes.get(environmentId) ?? [])],
            auth: { serverUpdateScope: "environment:maintain" },
          }),
}));
vi.mock("../state/threads", () => ({
  threadEnvironment: Object.fromEntries(
    [
      "archive",
      "unarchive",
      "delete",
      "settle",
      "unsettle",
      "pin",
      "unpin",
      "reorderPin",
      "snooze",
      "unsnooze",
      "stopSession",
    ].map((action) => [action, action]),
  ),
}));
vi.mock("../state/vcs", () => ({
  vcsEnvironment: { removeWorktree: "removeWorktree", refreshStatus: "refreshStatus" },
}));
vi.mock("../state/entities", () => ({
  readEnvironmentSupportsPinning: () => true,
  readEnvironmentSupportsPinReorder: () => true,
  readEnvironmentSupportsSettlement: () => true,
  readEnvironmentSupportsSnooze: () => true,
  readThreadShell: (ref: ScopedThreadRef) =>
    state.threads.find(
      (thread) => thread.environmentId === ref.environmentId && thread.id === ref.threadId,
    ) ?? null,
  readThreadShells: () => state.threads,
  readEnvironmentThreadRefs: (environmentId: EnvironmentId) =>
    state.threads
      .filter((thread) => thread.environmentId === environmentId)
      .map((thread) => ({ environmentId, threadId: thread.id })),
  readProject: () => ({ workspaceRoot: "/project" }),
}));
vi.mock("../components/Sidebar.logic", () => ({
  getFallbackThreadIdAfterDelete: (input: {
    threads: { id: ThreadId }[];
    deletedThreadId: ThreadId;
    deletedThreadIds: ReadonlySet<ThreadId>;
  }) =>
    (state.hasFallback &&
      input.threads.find(
        ({ id }) => id !== input.deletedThreadId && !input.deletedThreadIds.has(id),
      )?.id) ||
    null,
  pinOrderKeyBetween: () => "a",
}));
vi.mock("../lib/forgetUnsentTexts", () => ({
  forgetUnsentTextsOfChat: ({ threadId }: { threadId: string }) =>
    state.localEffects.push(`forget-texts:${threadId}`),
}));
vi.mock("../composerDraftStore", () => ({
  useComposerDraftStore: (select: (store: unknown) => unknown) =>
    select({
      clearDraftThread: ({ threadId }: { threadId: string }) => {
        state.localEffects.push("clear-draft");
        state.clearedDrafts.push(threadId);
      },
      clearProjectDraftThreadById: () => state.localEffects.push("clear-project-draft"),
    }),
}));
vi.mock("../terminalUiStateStore", () => ({
  useTerminalUiStateStore: (select: (store: unknown) => unknown) =>
    select({
      clearTerminalUiState: () => state.localEffects.push("clear-terminal-ui"),
    }),
}));
vi.mock("../uiStateStore", () => ({
  useUiStateStore: (select: (store: unknown) => unknown) =>
    select({
      markThreadVisited: () => state.localEffects.push("mark-visited"),
    }),
}));
vi.mock("../lib/archivedThreadsState", () => ({
  refreshArchivedThreadsForEnvironment: () => state.localEffects.push("refresh-archive"),
}));
vi.mock("../lib/composerDraftUploads", () => ({
  releaseComposerDraftUploads: () => state.localEffects.push("release-uploads"),
}));
vi.mock("../localApi", () => ({
  readLocalApi: () => ({ dialogs: { confirm: state.confirm } }),
}));
vi.mock("../confirmDialog", () => ({
  requestChoiceDialog: (message: string) => state.choose(message),
}));
vi.mock("../threadRoutes", () => ({
  resolveThreadRouteRef: () => state.open,
  buildThreadRouteParams: (ref: ScopedThreadRef) => ref,
}));
vi.mock("../components/ui/toast", () => ({
  stackedThreadToast: (toast: unknown) => toast,
  toastManager: {
    add: (toast: { title?: string }) => {
      if (toast.title) state.toasts.push(toast.title);
    },
  },
}));
vi.mock("./useHandleNewThread", () => ({ useNewThreadHandler: () => async () => {} }));
vi.mock("./useSettings", () => ({
  useClientSettingsHydrated: () => true,
  useClientSettings: (select: (settings: unknown) => unknown) =>
    select({
      sidebarThreadSortOrder: "createdAt",
      confirmThreadDelete: true,
      confirmThreadUnpin: true,
      screenRecordingPrivacy: state.isPrivate,
    }),
}));

import { useSplitChatStore } from "../splitChatStore";
import { useThreadActions } from "./useThreadActions";

const primary = EnvironmentId.make("primary");
const secondary = EnvironmentId.make("secondary");
const target = { environmentId: secondary, threadId: ThreadId.make("thread") };
type ThreadActions = ReturnType<typeof useThreadActions>;
const operations = [
  {
    name: "archive",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.archiveThread(ref),
  },
  {
    name: "unarchive",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.unarchiveThread(ref),
  },
  {
    name: "settle",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.settleThread(ref),
  },
  {
    name: "unsettle",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.unsettleThread(ref),
  },
  {
    name: "snooze",
    run: (actions: ThreadActions, ref: ScopedThreadRef) =>
      actions.snoozeThread(ref, "2099-01-01T00:00:00Z"),
  },
  {
    name: "unsnooze",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.unsnoozeThread(ref),
  },
  { name: "pin", run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.pinThread(ref) },
  {
    name: "unpin",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.unpinThread(ref),
  },
  {
    name: "reorderPin",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.reorderPinnedThread(ref, "b"),
  },
] as const;

beforeEach(() => {
  state.scopes = new Map([
    [primary, new Set([AuthOrchestrationOperateScope])],
    [secondary, new Set<string>()],
  ]);
  state.threads = [
    {
      environmentId: secondary,
      id: target.threadId,
      projectId: ProjectId.make("project"),
      title: "Thread",
      source: {},
      worktreePath: null,
      lineage: { parentThreadId: null, relationshipToParent: null },
      session: null,
      latestTurn: null,
    },
  ];
  state.requests = [];
  state.uncommitted = 2;
  state.localEffects = [];
  state.clearedDrafts = [];
  state.confirm.mockReset().mockResolvedValue(true);
  state.choose.mockReset().mockResolvedValue("delete");
  state.toasts = [];
  state.afterRequest = undefined;
  state.sessionLookupFails = false;
  state.occupants = undefined;
  state.isPrivate = false;
  state.hasFallback = false;
  state.open = null;
  state.pathname = "/";
  state.walk = undefined;
  state.navigations = [];
  useSplitChatStore.setState({ split: null });
});

describe("the chat's name in a question", () => {
  it.each([
    ["Fix login", false, /“Fix login”/u, /"Fix login"/u],
    ["New thread", false, /“New chat”/u, /"New chat"/u],
    ["Fix login", true, /“Chat \w{7}”/u, /"Chat \w{7}"/u],
  ])("is the one the list shows for %s, private: %s", async (title, isPrivate, remove, unpin) => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    state.threads[0]!.title = title;
    state.isPrivate = isPrivate;
    const actions = useThreadActions();
    await actions.confirmAndUnpinThread(target);
    await actions.confirmAndDeleteThread(target);
    expect(state.confirm.mock.calls[0]![0]).toMatch(unpin);
    expect(state.confirm.mock.calls[1]![0]).toMatch(remove);
  });
});

describe.each(["settleThread", "archiveThread", "deleteThread"] as const)(
  "%s while reading a team",
  (action) => {
    const next = { environmentId: primary, threadId: ThreadId.make("next") };
    const lead = { environmentId: primary, threadId: ThreadId.make("lead") };
    beforeEach(() => {
      state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
      state.open = target;
      state.pathname = "/secondary/thread";
      state.threads.push({ ...state.threads[0]!, environmentId: primary, id: next.threadId });
      state.walk = { subagentResults: [target, next], subagentLead: lead };
    });

    it("opens the next result on its own computer", async () => {
      await useThreadActions()[action](target);
      expect(state.navigations).toMatchObject([
        {
          params: next,
          replace: true,
          state: { subagentResults: action === "deleteThread" ? [next] : [target, next] },
        },
      ]);
    });
    it("goes back to where the walk began after the last result", async () => {
      state.walk!.subagentResults.reverse();
      await useThreadActions()[action](target);
      expect(state.navigations).toEqual(["back"]);
    });
    it("leaves a different chat opened in the meantime alone", async () => {
      state.afterRequest = () => {
        state.open = next;
      };
      await useThreadActions()[action](target);
      expect(state.navigations).toEqual([]);
    });
  },
);

describe("where deleting the open chat leads", () => {
  const beside = { environmentId: secondary, threadId: ThreadId.make("beside") };
  const open = (
    ref: ScopedThreadRef | null,
    pathname = `/${ref?.environmentId}/${ref?.threadId}`,
  ) => {
    state.open = ref;
    state.pathname = pathname;
  };

  beforeEach(() => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    state.threads.push({ ...state.threads[0]!, id: beside.threadId });
    open(target);
  });

  it("keeps the walk and leaves out the other results being deleted together", async () => {
    const last = { ...target, threadId: ThreadId.make("last") };
    state.threads.push({ ...state.threads[0]!, id: last.threadId });
    state.walk = {
      subagentResults: [target, beside, last],
      subagentLead: { ...target, threadId: ThreadId.make("lead") },
    };
    await useThreadActions().deleteThread(target, {
      leavingThreadKeys: new Set([target, beside].map(scopedThreadKey)),
    });
    expect(state.navigations).toMatchObject([
      { params: last, state: { subagentResults: [last] }, replace: true },
    ]);
  });

  it("moves on when a result has already left the active list", async () => {
    state.threads.shift();
    state.walk = {
      subagentResults: [target, beside],
      subagentLead: { ...target, threadId: ThreadId.make("lead") },
    };
    await useThreadActions().deleteThread(target);
    expect(state.navigations).toMatchObject([
      { params: beside, state: { subagentResults: [beside] } },
    ]);
  });

  it("deletes once across two menus and runs the local cleanup once", async () => {
    const sidebar = useThreadActions();
    const header = useThreadActions();
    const results = await Promise.all([sidebar.deleteThread(target), header.deleteThread(target)]);
    expect(results.map((result) => result._tag)).toEqual(["Success", "Success"]);
    expect(state.requests.filter(({ action }) => action === "delete")).toHaveLength(1);
    expect(state.clearedDrafts).toEqual([target.threadId]);
    expect(state.navigations).toHaveLength(1);
  });

  it("allows a new delete after a refusal", async () => {
    const actions = useThreadActions();
    state.scopes.get(secondary)!.clear();
    expect((await actions.deleteThread(target))._tag).toBe("Failure");
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    expect((await actions.deleteThread(target))._tag).toBe("Success");
    expect(state.clearedDrafts).toEqual([target.threadId]);
  });

  it("does not switch to a subagent beside the chat when both are being deleted", async () => {
    state.threads[1]!.lineage = {
      parentThreadId: target.threadId,
      relationshipToParent: "subagent",
    };
    state.occupants = () => ({ threadIds: [], subagentParents: {} });
    useSplitChatStore.getState().openBeside(target, beside);
    await useThreadActions().deleteThread(target);
    expect(state.navigations).toEqual([{ to: "/", replace: true }]);
  });

  it("leads to the chat beside it in split view", async () => {
    useSplitChatStore.getState().openBeside(target, beside);
    // The news of the deletion can come first, and lead the page of the chat to the start page.
    state.afterRequest = (action) => action === "delete" && open(null, "/");
    await useThreadActions().deleteThread(target);
    expect(state.navigations).toEqual([
      { to: "/$environmentId/$threadId", params: beside, replace: true },
    ]);
  });

  it.each([
    ["the split moved on to the chat beside it", beside, undefined],
    ["its reader opened the settings", null, "/settings/general"],
  ])("leads nowhere when %s meanwhile", async (_, ref, pathname) => {
    state.afterRequest = (action) => action === "delete" && open(ref, pathname);
    await useThreadActions().deleteThread(target);
    expect(state.navigations).toEqual([]);
  });

  it("leads past the chats that are deleted next", async () => {
    // Bug covered: deleting several chats opened one after another before it went as well.
    state.hasFallback = true;
    const last = ThreadId.make("last");
    state.threads.push({ ...state.threads[0]!, id: last });
    useSplitChatStore.getState().openBeside(target, beside);
    await useThreadActions().deleteThread(target, {
      deletedThreadKeys: new Set(),
      leavingThreadKeys: new Set([target, beside].map(scopedThreadKey)),
    });
    expect(state.navigations).toEqual([
      {
        to: "/$environmentId/$threadId",
        params: { environmentId: secondary, threadId: last },
        replace: true,
      },
    ]);
  });

  it("leads to the start page when no other chat is known", async () => {
    await useThreadActions().deleteThread(target);
    expect(state.navigations).toEqual([{ to: "/", replace: true }]);
  });
});

describe("thread action permissions", () => {
  it.each(operations)("$name requires the target environment's grant", async ({ run }) => {
    const result = await run(useThreadActions(), target);
    expect(result._tag).toBe("Failure");
    expect(state.requests).toEqual([]);
    expect(state.localEffects).toEqual([]);
  });

  it.each(operations)("$name rechecks a retained callback after revocation", async ({ run }) => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    const actions = useThreadActions();
    state.scopes.get(secondary)!.clear();
    await run(actions, target);
    expect(state.requests).toEqual([]);
  });

  it.each(operations)(
    "$name works after the target gains only task permission",
    async ({ name, run }) => {
      const actions = useThreadActions();
      state.scopes.get(primary)!.clear();
      state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
      expect((await run(actions, target))._tag).toBe("Success");
      expect(state.requests).toEqual([
        expect.objectContaining({ action: name, environmentId: secondary }),
      ]);
    },
  );

  it.each(["confirmAndDeleteThread", "confirmAndUnpinThread"] as const)(
    "%s blocks a forbidden confirmation",
    async (action) => {
      await useThreadActions()[action](target);
      expect(state.confirm).not.toHaveBeenCalled();
      expect(state.requests).toEqual([]);
    },
  );

  it.each(["confirmAndDeleteThread", "confirmAndUnpinThread"] as const)(
    "%s rechecks after the confirmation",
    async (action) => {
      state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
      const confirmation = deferred<boolean>();
      state.confirm.mockReturnValue(confirmation.promise);
      const result = useThreadActions()[action](target);
      expect(state.confirm).toHaveBeenCalledOnce();
      state.scopes.get(secondary)!.clear();
      confirmation.resolve(true);
      await result;
      expect(state.requests).toEqual([]);
      expect(state.localEffects).toEqual([]);
    },
  );

  it("identifies the missing task scope when thread deletion is denied", async () => {
    const result = await useThreadActions().deleteThread(target);

    expect(result._tag).toBe("Failure");
    if (result._tag !== "Failure") throw new Error("Expected permission denial");
    const error = Cause.squash<unknown>(result.cause);
    expect(error).toBeInstanceOf(EnvironmentAuthorizationError);
    expect(error).toMatchObject({ requiredScope: AuthOrchestrationOperateScope });
    expect(state.requests).toEqual([]);
    expect(state.localEffects).toEqual([]);
  });

  it("uses the archive row's title in the destructive confirmation", async () => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    state.confirm.mockResolvedValue(false);
    await useThreadActions().confirmAndDeleteThread(target, "Preserved conversation");
    expect(state.confirm).toHaveBeenCalledWith(
      expect.stringContaining("Delete chat “Preserved conversation”?"),
      { variant: "destructive" },
    );
    expect(state.requests).toEqual([]);
  });

  it("deletes an archived thread only with its own environment's grant", async () => {
    state.threads = [];
    const actions = useThreadActions();
    await actions.deleteThread(target);
    expect(state.requests).toEqual([]);
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    expect((await actions.deleteThread(target))._tag).toBe("Success");
    expect(state.requests).toEqual([
      expect.objectContaining({ action: "delete", environmentId: secondary }),
    ]);
    expect(state.localEffects).toContain(`forget-texts:${target.threadId}`);
    expect(state.clearedDrafts).toEqual([target.threadId]);
  });

  it("stops before delete and local cleanup when permission is revoked during session stop", async () => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    state.threads[0]!.session = { status: "ready" };
    state.afterRequest = () => state.scopes.get(secondary)!.clear();
    expect((await useThreadActions().deleteThread(target))._tag).toBe("Failure");
    expect(state.requests.map((request) => request.action)).toEqual(["stopSession"]);
    expect(state.localEffects).toEqual([]);
  });

  it.each([
    { reason: "without source-control permission", sessionLookupFails: false },
    { reason: "when the permission lookup fails", sessionLookupFails: true },
  ])("deletes a worktree thread and keeps its worktree $reason", async ({ sessionLookupFails }) => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    state.threads[0]!.worktreePath = "/worktrees/thread";
    state.sessionLookupFails = sessionLookupFails;
    expect((await useThreadActions().deleteThread(target))._tag).toBe("Success");
    expect(state.confirm).not.toHaveBeenCalled();
    expect(state.requests.map((request) => request.action)).toEqual(["stopSession", "delete"]);
    expect(state.localEffects).toContain("clear-terminal-ui");
    expect(state.localEffects).toContain(`forget-texts:${target.threadId}`);
  });

  it.each([
    { choice: null, requests: ["refreshStatus"] },
    { choice: "keep", requests: ["refreshStatus", "stopSession", "delete"] },
    {
      choice: "delete",
      requests: ["refreshStatus", "stopSession", "delete", "removeWorktree", "refreshStatus"],
    },
  ])("answers the worktree question with $choice", async ({ choice, requests }) => {
    state.scopes
      .get(secondary)!
      .add(AuthOrchestrationOperateScope)
      .add(AuthSourceControlWriteScope);
    state.threads[0]!.worktreePath = "/worktrees/thread";
    // Cancel, Escape and the backdrop all answer no to a yes-or-no question.
    state.confirm.mockResolvedValue(choice === "delete");
    state.choose.mockResolvedValue(choice);
    await useThreadActions().deleteThread(target);
    expect(state.requests.map((request) => request.action)).toEqual(requests);
    expect(state.choose.mock.lastCall?.[0]).toContain("2 files with uncommitted changes");
  });

  it("does not request worktree removal after its grant is revoked during delete", async () => {
    state.scopes
      .get(secondary)!
      .add(AuthOrchestrationOperateScope)
      .add(AuthSourceControlWriteScope);
    state.threads[0]!.worktreePath = "/worktrees/thread";
    state.afterRequest = (action) => {
      if (action !== "refreshStatus")
        state.scopes.get(secondary)!.delete(AuthSourceControlWriteScope);
    };
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // The thread is already gone, so cleanup reports itself in a toast
      // instead of failing the deletion.
      const result = await useThreadActions().deleteThread(target);
      expect(result._tag).toBe("Success");
      expect(state.requests.map((request) => request.action)).toEqual([
        "refreshStatus",
        "stopSession",
        "delete",
      ]);
      expect(state.toasts).toContain("Could not delete worktree");
      expect(state.localEffects).toContain("clear-terminal-ui");
    } finally {
      consoleError.mockRestore();
    }
  });
});

describe("deleting a thread's worktree", () => {
  it.each([false, true])(
    "warns about repositories and confirms the folders shown without forcing a clean checkout (privacy %s)",
    async (isPrivate) => {
      state.scopes
        .get(secondary)!
        .add(AuthOrchestrationOperateScope)
        .add(AuthSourceControlWriteScope);
      state.threads[0]!.worktreePath = "/worktrees/thread";
      state.isPrivate = isPrivate;
      state.uncommitted = 0;
      const nestedRepositories = { paths: ["ignored/my-repo", "ignored/nested-wt"], more: true };
      state.occupants = () => ({
        threadIds: [target.threadId],
        subagentParents: {},
        nestedRepositories,
      });
      state.choose.mockResolvedValue("delete");
      await useThreadActions().deleteThread(target);
      const question = state.choose.mock.lastCall?.[0];
      expect(question).toContain("Git repositories");
      expect(question).toContain("and more");
      if (isPrivate) {
        expect(question).not.toContain("ignored/");
        expect(question).toContain("Folder ");
      } else {
        expect(question).toContain('"ignored/my-repo", "ignored/nested-wt"');
      }
      expect(state.requests.find(({ action }) => action === "removeWorktree")?.input).toMatchObject(
        {
          force: false,
          confirmedRepositories: nestedRepositories,
        },
      );
    },
  );

  it.each([0, null, 2])(
    "only discards changes the question warned about (reported files: %s)",
    async (count) => {
      state.scopes
        .get(secondary)!
        .add(AuthOrchestrationOperateScope)
        .add(AuthSourceControlWriteScope);
      state.threads[0]!.worktreePath = "/worktrees/thread";
      state.uncommitted = count;
      state.choose.mockImplementation(async () => {
        // A new draft arrives after the question opened. Git must have its
        // usual chance to refuse if the user did not agree to discard work.
        state.uncommitted = 1;
        return "delete";
      });
      await useThreadActions().deleteThread(target);
      expect(state.requests.find(({ action }) => action === "removeWorktree")?.input.force).toBe(
        count === 2,
      );
    },
  );

  it("keeps the worktree even if a stale dialog answers delete for a kept file", async () => {
    state.scopes
      .get(secondary)!
      .add(AuthOrchestrationOperateScope)
      .add(AuthSourceControlWriteScope);
    state.threads[0]!.worktreePath = "/worktrees/thread";
    state.occupants = () => ({
      threadIds: [target.threadId],
      subagentParents: {},
      keptPath: ".env",
    });
    state.choose.mockResolvedValue("delete");
    await useThreadActions().deleteThread(target);
    expect(state.choose.mock.lastCall?.[0]).toContain(".env");
    expect(state.requests.some(({ action }) => action === "removeWorktree")).toBe(false);
  });

  it("keeps the worktree when the server could not inspect the repositories inside", async () => {
    state.scopes
      .get(secondary)!
      .add(AuthOrchestrationOperateScope)
      .add(AuthSourceControlWriteScope);
    state.threads[0]!.worktreePath = "/worktrees/thread";
    state.occupants = () => ({
      threadIds: [target.threadId],
      subagentParents: {},
      nestedRepositories: null,
    });
    state.choose.mockResolvedValue("delete");
    await useThreadActions().deleteThread(target);
    expect(state.choose.mock.lastCall?.[0]).toContain("could not check");
    expect(state.requests.some(({ action }) => action === "removeWorktree")).toBe(false);
  });

  it("says which commits go with the worktree because they are on no branch", async () => {
    state.scopes
      .get(secondary)!
      .add(AuthOrchestrationOperateScope)
      .add(AuthSourceControlWriteScope);
    state.threads[0]!.worktreePath = "/worktrees/thread";
    state.occupants = () => ({
      threadIds: [target.threadId],
      subagentParents: {},
      looseCommits: 3,
    });
    state.choose.mockResolvedValue(null);
    await useThreadActions().deleteThread(target);
    expect(state.choose.mock.lastCall?.[0]).toContain(
      "3 commits that are on no branch are lost with it.",
    );
  });

  // upstream #49599: a thread that moved onto the worktree while the dialog was open lost it.
  it("keeps the worktree another thread joined while the confirmation was open", async () => {
    state.scopes
      .get(secondary)!
      .add(AuthOrchestrationOperateScope)
      .add(AuthSourceControlWriteScope);
    state.threads[0]!.worktreePath = "/worktrees/thread";
    state.choose.mockImplementation(async () => {
      if (state.threads.length === 1) {
        state.threads.push({ ...state.threads[0]!, id: ThreadId.make("late-arrival") });
      }
      return "delete";
    });

    expect((await useThreadActions().deleteThread(target))._tag).toBe("Success");

    expect(state.requests.map((request) => request.action)).toEqual([
      "refreshStatus",
      "stopSession",
      "delete",
    ]);
    expect(state.toasts).toEqual(["The worktree was kept"]);
  });

  it.each([
    { line: "comes back", failures: 2, removed: true },
    { line: "stays away", failures: Infinity, removed: false },
  ])("is not forgotten when the line drops after the deletion and $line", async (row) => {
    // Bug covered: one failed look at who uses the worktree kept it, and nobody was told.
    vi.useFakeTimers();
    try {
      state.scopes
        .get(secondary)!
        .add(AuthOrchestrationOperateScope)
        .add(AuthSourceControlWriteScope);
      const child = ThreadId.make("child");
      state.threads[0]!.worktreePath = "/worktrees/thread";
      let failures = 0;
      let deleted = false;
      state.afterRequest = (action) => {
        if (action === "delete") deleted = true;
      };
      state.occupants = () => {
        if (deleted && failures++ < row.failures) return null;
        return {
          threadIds: deleted ? [] : [target.threadId, child],
          subagentParents: { [child]: target.threadId },
        };
      };
      const result = useThreadActions().deleteThread(target);
      await vi.runAllTimersAsync();
      expect((await result)._tag).toBe("Success");
      expect(state.requests.some((request) => request.action === "removeWorktree")).toBe(
        row.removed,
      );
      expect(state.toasts).toEqual(row.removed ? [] : ["The worktree was kept"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves a restored chat running when an archive deletion question is answered", async () => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    const restored = state.threads[0]!;
    const archived = { ...restored, archivedAt: "2026-12-01T10:00:00.000Z" };
    state.threads = [];
    state.confirm.mockImplementationOnce(async () => {
      state.threads = [restored];
      return true;
    });
    const result = await useThreadActions().confirmAndDeleteThread(
      target,
      archived.title,
      archived as never,
    );
    expect(result._tag).toBe("Failure");
    expect(state.requests).toEqual([]);
    expect(state.clearedDrafts).toEqual([]);
  });

  it("deletes from the archive while the chat list still shows this app's own guess of the time", async () => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    const archived = { ...state.threads[0]!, archivedAt: "2026-12-01T10:00:00.000Z" };
    // threadCommands.ts puts this app's clock on the row until the list has caught up.
    state.threads = [{ ...archived, archivedAt: "2026-12-01T09:59:59.870Z" } as never];
    const result = await useThreadActions().confirmAndDeleteThread(
      target,
      archived.title,
      archived as never,
    );
    expect(result._tag).toBe("Success");
  });

  it("deletes only the archived copy shown, without sending a separate stop", async () => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    const archived = { ...state.threads[0]!, archivedAt: "2026-12-01T10:00:00.000Z" };
    state.threads = [];
    const result = await useThreadActions().confirmAndDeleteThread(
      target,
      archived.title,
      archived as never,
    );
    expect(result._tag).toBe("Success");
    expect(state.requests).toEqual([
      {
        action: "delete",
        environmentId: secondary,
        input: { threadId: target.threadId, expectedArchivedAt: archived.archivedAt },
      },
    ]);
  });

  it("is asked about for an archived chat, which the chat list leaves out", async () => {
    state.scopes
      .get(secondary)!
      .add(AuthOrchestrationOperateScope)
      .add(AuthSourceControlWriteScope);
    const archived = { ...state.threads[0]!, worktreePath: "/worktrees/thread" };
    state.threads = [];

    const result = await useThreadActions().confirmAndDeleteThread(
      target,
      archived.title,
      archived as never,
    );

    expect(result._tag).toBe("Success");
    expect(state.choose).toHaveBeenCalledOnce();
    expect(state.requests.map((request) => request.action)).toEqual([
      "refreshStatus",
      "stopSession",
      "delete",
      "removeWorktree",
      "refreshStatus",
    ]);
  });

  it.each([
    { reason: "waits for its subagents to be deleted", other: false },
    { reason: "stays when another chat's subagent uses it", other: true },
  ])("a worktree the chat's own subagents used $reason", async ({ other }) => {
    vi.useFakeTimers();
    try {
      state.scopes
        .get(secondary)!
        .add(AuthOrchestrationOperateScope)
        .add(AuthSourceControlWriteScope);
      const [child, grandchild, foreign] = ["child", "grandchild", "foreign"].map((id) =>
        ThreadId.make(id),
      ) as [ThreadId, ThreadId, ThreadId];
      state.threads[0]!.worktreePath = "/worktrees/thread";
      state.threads.push({
        ...state.threads[0]!,
        id: child,
        lineage: { parentThreadId: target.threadId, relationshipToParent: "subagent" },
      });
      // The list leaves the grandchild out; the server knows it. Each lookup after the
      // deletion finds one subagent fewer, parents first.
      let left = [target.threadId, child, grandchild];
      let deleted = false;
      state.afterRequest = (action) => {
        if (action === "delete") deleted = true;
        if (action === "removeWorktree") expect(left).toEqual([]);
      };
      state.occupants = () => {
        if (deleted) left = left.slice(1);
        return {
          threadIds: [...left, ...(other ? [foreign] : [])],
          subagentParents: {
            ...(left.includes(child) ? { [child]: target.threadId } : {}),
            ...(left.includes(grandchild) ? { [grandchild]: child } : {}),
            ...(other ? { [foreign]: ThreadId.make("someone-else") } : {}),
          },
        };
      };

      const result = useThreadActions().deleteThread(target);
      await vi.runAllTimersAsync();
      expect((await result)._tag).toBe("Success");

      expect(state.choose).toHaveBeenCalledTimes(other ? 0 : 1);
      expect(state.requests.map((request) => request.action)).toEqual(
        other
          ? ["stopSession", "delete"]
          : ["refreshStatus", "stopSession", "delete", "removeWorktree", "refreshStatus"],
      );
      expect(state.toasts).toEqual([]);
      // What was typed to them goes with them.
      expect(state.clearedDrafts).toEqual([target.threadId, child, grandchild]);
    } finally {
      vi.useRealTimers();
    }
  });
});
