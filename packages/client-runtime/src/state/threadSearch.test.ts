import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnItemId,
  type OrchestrationSearchThreadsResult,
  type OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it } from "vite-plus/test";

import {
  createThreadSearchResultsAtomFamily,
  makeThreadSearchKey,
  matchesTimelineJump,
  mergeThreadSearchResults,
  searchJumpTarget,
  threadSearchContextTerms,
  threadSearchMatchKey,
  threadSearchNotice,
  withLoadedMoves,
  threadSearchStatusText,
} from "./threadSearch.ts";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");

it("keeps an archived message hit above workspace and meaning rows in the web and mobile list merge", () => {
  const hit = {
    threadId: ThreadId.make("redaction"),
    environmentId: envB,
    projectId: ProjectId.make("project"),
    source: "assistant" as const,
    title: "Build Prompt Based Image Cropping App",
    snippet: "Published at blur.example.dev",
    messageCreatedAt: null,
    archived: true,
    literal: true,
    matchStrength: 1,
  };
  const meaning = {
    ...hit,
    threadId: ThreadId.make("meaning"),
    literal: false,
    matchStrength: 0,
  };
  const closest = { ...meaning, threadId: ThreadId.make("closest"), closeness: 40 };
  const workspace = { title: "Notes", context: ["blur"], key: "notes" };
  const merged = mergeThreadSearchResults({
    query: "blur",
    threads: [workspace],
    matches: [meaning, closest, hit],
    keyOf: (thread) => thread.key,
    titleOf: (thread) => thread.title,
    activityAt: () => null,
    contextTerms: (thread) => thread.context,
    fromMatch: (match) => match,
  });
  expect(merged).toEqual([hit, workspace, closest, meaning]);
});

it("puts the live chat above the originals its moves left behind, and drops none", () => {
  // Mac -> Tower -> Mac: two archived originals and the chat in use.
  const chat = (environmentId: EnvironmentId, id: string) => ({
    environmentId,
    threadId: ThreadId.make(id),
  });
  const first = chat(envA, "first");
  const second = chat(envB, "second");
  const live = chat(envA, "live");
  const other = chat(envA, "other");
  const hit = (
    ref: ReturnType<typeof chat>,
    matchStrength: number,
    movedTo?: ReturnType<typeof chat>,
  ) => ({
    ...ref,
    projectId: ProjectId.make("project"),
    source: "user" as const,
    snippet: "needle",
    messageCreatedAt: null,
    about: false,
    literal: true,
    matchStrength,
    ...(movedTo === undefined ? {} : { archived: true, movedTo }),
  });
  const search = (
    matches: ReadonlyArray<ReturnType<typeof hit>>,
    threads: ReadonlyArray<ReturnType<typeof chat> & { movedFrom?: typeof second }> = [
      other,
      { ...live, movedFrom: second },
    ],
  ) =>
    mergeThreadSearchResults({
      query: "needle",
      threads,
      matches,
      keyOf: threadSearchMatchKey,
      titleOf: () => "Report",
      activityAt: () => null,
      contextTerms: () => [],
      movesOf: (thread) => thread,
      fromMatch: (match) => match,
    }).map(({ threadId }) => threadId);

  expect(
    search([hit(first, 4, second), hit(other, 3), hit(second, 2, live), hit(live, 1)]),
  ).toEqual(["live", "first", "other", "second"]);
  // The other computer is away: both chats still name the one between them.
  expect(search([hit(first, 4, second), hit(other, 3), hit(live, 1)])).toEqual([
    "live",
    "first",
    "other",
  ]);
  // A live chat already above its originals stays where it ranked.
  expect(
    search([hit(live, 4), hit(other, 3), hit(second, 2, live), hit(first, 1, second)]),
  ).toEqual(["live", "other", "second", "first"]);
  // The live chat was not found: the latest of its originals takes its place.
  expect(search([hit(first, 4, second), hit(other, 3), hit(second, 2, live)], [other])).toEqual([
    "second",
    "first",
    "other",
  ]);
  // Two answers to what a chat became: the chat itself knows best.
  expect(
    search(
      [hit(first, 4, second), hit(second, 2), hit(live, 1)],
      [other, { ...live, movedFrom: first }],
    ),
  ).toEqual(["second", "first", "live"]);
  // Found only in the old copy, or known only to servers that do not say where a chat went.
  expect(search([hit(second, 4, live), hit(other, 3)])).toEqual(["second", "other"]);
  expect(search([hit(second, 4), hit(other, 3), hit(live, 1)])).toEqual([
    "live",
    "second",
    "other",
  ]);
  // A damaged record that leads back to itself hides nothing.
  expect(search([hit(first, 4, second), hit(second, 3, first)], [])).toEqual(["first", "second"]);
});

it("says what a found chat became when only the loaded chat knows", () => {
  const live = { environmentId: envB, threadId: ThreadId.make("live") };
  const found = (id: string, movedTo?: typeof live) => ({
    environmentId: envA,
    threadId: ThreadId.make(id),
    projectId: ProjectId.make("project"),
    source: "user" as const,
    snippet: "needle",
    messageCreatedAt: null,
    ...(movedTo === undefined ? {} : { movedTo }),
  });
  const loaded = (id: string, movedTo?: typeof live) => ({
    environmentId: envA,
    id: ThreadId.make(id),
    source: movedTo === undefined ? {} : { movedTo },
  });
  const other = { ...live, threadId: ThreadId.make("other") };
  const matches = [found("original"), found("told", live), found("plain")];
  expect(
    withLoadedMoves(matches, [loaded("original", live), loaded("told", other), loaded("plain")]),
  ).toEqual([found("original", live), found("told", live), found("plain")]);
  expect(withLoadedMoves(matches, [loaded("plain")])).toBe(matches);
});

it("creates stable keys regardless of environment order", () => {
  expect(makeThreadSearchKey([envB, envA], "needle")).toBe(
    makeThreadSearchKey([envA, envB], "needle"),
  );
});

it("creates keys without array methods unavailable in Hermes", () => {
  const descriptor = Object.getOwnPropertyDescriptor(Array.prototype, "toSorted");
  Reflect.deleteProperty(Array.prototype, "toSorted");

  try {
    expect(makeThreadSearchKey([envB, envA], "needle")).toBe('[["env-a","env-b"],"needle"]');
  } finally {
    if (descriptor !== undefined) {
      Reflect.defineProperty(Array.prototype, "toSorted", descriptor);
    }
  }
});

it("encodes scoped thread keys without delimiter collisions", () => {
  const first = threadSearchMatchKey({
    environmentId: EnvironmentId.make("env\u0000thread"),
    threadId: ThreadId.make("id"),
  });
  const second = threadSearchMatchKey({
    environmentId: EnvironmentId.make("env"),
    threadId: ThreadId.make("thread\u0000id"),
  });

  expect(first).not.toBe(second);
});

it("accepts search keys at the maximum decoded query length", () => {
  const queries: string[] = [];
  const searchAtom = createThreadSearchResultsAtomFamily<Error>({
    getSearchAtom: (_environmentId, query) => {
      queries.push(query);
      return Atom.make(AsyncResult.success({ matches: [] }));
    },
    labelPrefix: "test:thread-search",
  });
  const registry = AtomRegistry.make();
  const query = "a".repeat(200);

  try {
    registry.get(searchAtom(makeThreadSearchKey([envA], query)));
    registry.get(searchAtom(makeThreadSearchKey([envA], ` ${query} `)));

    expect(queries).toEqual([query, query]);
  } finally {
    registry.dispose();
  }
});

it("ignores invalid search keys", () => {
  let searchCount = 0;
  const searchAtom = createThreadSearchResultsAtomFamily<Error>({
    getSearchAtom: () => {
      searchCount += 1;
      return Atom.make(AsyncResult.success({ matches: [] }));
    },
    labelPrefix: "test:thread-search",
  });
  const registry = AtomRegistry.make();

  try {
    const state = registry.get(searchAtom(makeThreadSearchKey([envA], "a".repeat(201))));
    const malformedState = registry.get(searchAtom("not json{{"));

    expect(state).toEqual({ matches: [], isLoading: false, failed: false });
    expect(malformedState).toEqual({ matches: [], isLoading: false, failed: false });
    expect(searchCount).toBe(0);
  } finally {
    registry.dispose();
  }
});

it("names the computer that could not be searched when nothing was found", () => {
  const done = { isPending: false, failed: false };
  const tower = { label: "Tower", phase: "connected" } as const;
  const mac = { label: "Mac", phase: "offline" } as const;
  expect(threadSearchNotice({ ...done, isPending: true }, [tower, mac])).toBe(
    "Searching chat messages…",
  );
  expect(threadSearchNotice(done, [tower])).toBeNull();
  expect(threadSearchNotice(done, [tower, mac])).toBe("No matching chats. Mac isn't connected.");
  expect(threadSearchNotice(done, [mac])).toBe("Couldn't search messages. Mac isn't connected.");
  expect(threadSearchNotice({ ...done, failed: true }, [tower])).toBe("Couldn't search messages");
  expect(threadSearchNotice(done, [tower, mac, { label: "Pi", phase: "reconnecting" }])).toBe(
    "No matching chats. 2 computers aren't connected.",
  );
  expect(threadSearchNotice(done, [tower, { label: "Mac", phase: "available" }])).toBeNull();
});

it("says how much of the chats can be searched by meaning", () => {
  const status = {
    indexedMessages: 900,
    totalMessages: 950,
    embeddedChunks: 299,
    totalChunks: 300,
    model: "small-model",
    modelStatus: "ready",
    paused: false,
  } as const;
  expect(threadSearchStatusText(status)).toBe(
    "Indexed 900 of 950 messages · small-model · Meaning search 99% ready",
  );
  expect(threadSearchStatusText({ ...status, embeddedChunks: 300 })).toMatch(
    /Meaning search ready$/,
  );
  expect(threadSearchStatusText({ ...status, modelStatus: "unavailable", paused: true })).toMatch(
    /Keyword only · Paused$/,
  );
});

it("says the search failed when nothing was found and a computer could not be searched", () => {
  const found = Atom.make(AsyncResult.success<OrchestrationSearchThreadsResult>({ matches: [] }));
  const search = createThreadSearchResultsAtomFamily<Error>({
    getSearchAtom: (environmentId) =>
      environmentId === envA
        ? found
        : Atom.make(
            AsyncResult.failure<OrchestrationSearchThreadsResult, Error>(
              Cause.fail(new Error("too slow")),
            ),
          ),
    labelPrefix: "test:thread-search-failed",
  });
  const registry = AtomRegistry.make();
  expect(registry.get(search(makeThreadSearchKey([envA], "needle"))).failed).toBe(false);
  expect(registry.get(search(makeThreadSearchKey([envA, envB], "needle"))).failed).toBe(true);
  registry.dispose();
});

it("merges successful environments and silently ignores failures", () => {
  const result: OrchestrationSearchThreadsResult = {
    matches: [
      {
        threadId: ThreadId.make("thread-a"),
        projectId: ProjectId.make("project-a"),
        source: "user",
        snippet: "needle",
        messageCreatedAt: "2026-07-30T00:00:00.000Z",
      },
    ],
  };
  const searchAtom = createThreadSearchResultsAtomFamily<Error>({
    getSearchAtom: (environmentId) =>
      environmentId === envA
        ? Atom.make(AsyncResult.success(result))
        : Atom.make(
            AsyncResult.failure<OrchestrationSearchThreadsResult, Error>(
              Cause.fail(new Error("unsupported rpc")),
            ),
          ),
    labelPrefix: "test:thread-search",
  });
  const registry = AtomRegistry.make();

  const state = registry.get(searchAtom(makeThreadSearchKey([envB, envA], "needle")));
  expect(state).toEqual({
    matches: [{ ...result.matches[0], environmentId: envA }],
    isLoading: false,
    failed: false,
  });
  expect(registry.get(searchAtom(makeThreadSearchKey([envB], "needle")))).toEqual({
    matches: [],
    isLoading: false,
    failed: true,
  });
  expect(threadSearchMatchKey(state.matches[0]!)).toBe('["env-a","thread-a"]');

  registry.dispose();
});

it("cancels the old search when its last UI subscriber leaves", async () => {
  let entered!: () => void;
  let canceled!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const finished = new Promise<void>((resolve) => {
    canceled = resolve;
  });
  const request = Atom.make(
    Effect.callback<OrchestrationSearchThreadsResult>(() => {
      entered();
      return Effect.sync(canceled);
    }),
  ).pipe(Atom.setIdleTTL(0));
  const family = createThreadSearchResultsAtomFamily({
    getSearchAtom: () => request,
    labelPrefix: "cancel-test",
  });
  const registry = AtomRegistry.make();
  try {
    const unmount = registry.mount(family(makeThreadSearchKey([envA], "old query")));
    await started;
    unmount();
    await finished;
    expect(true).toBe(true);
  } finally {
    registry.dispose();
  }
});

it("appends another page without replacing earlier results or duplicating chats", () => {
  const match = (id: string) => ({
    threadId: ThreadId.make(id),
    projectId: ProjectId.make("project"),
    source: "user" as const,
    snippet: "needle",
    messageCreatedAt: null,
  });
  const first = Atom.make(
    AsyncResult.success<OrchestrationSearchThreadsResult>({
      matches: [match("new")],
      nextCursor: { words: { before: 100 } },
    }),
  );
  const more = Atom.make<AsyncResult.AsyncResult<OrchestrationSearchThreadsResult, never>>(
    AsyncResult.initial(true),
  ).pipe(Atom.setIdleTTL(0));
  const family = createThreadSearchResultsAtomFamily({
    getSearchAtom: (_environmentId, _query, cursor) => (cursor ? more : first),
    labelPrefix: "test:search-pages",
  });
  const registry = AtomRegistry.make();
  try {
    const result = family(makeThreadSearchKey([envA], "needle"));
    const unmount = registry.mount(result);
    const ids = () => registry.get(result).matches.map((hit) => hit.threadId);
    const paginate = registry.get(result).pagination?.loadMore;
    expect(paginate).toBeDefined();
    paginate?.();
    expect(registry.get(result).pagination?.isLoading).toBe(true);
    expect(ids()).toEqual(["new"]);
    registry.set(more, AsyncResult.success({ matches: [match("new"), match("old")] }));
    expect(ids()).toEqual(["new", "old"]);
    expect(registry.get(result).pagination).toBeUndefined();
    paginate?.();
    expect(ids()).toEqual(["new", "old"]);
    unmount();
  } finally {
    registry.dispose();
  }
});

it("shows the same matches on when the last answer only says that the search is complete", () => {
  const answer = (...ids: string[]) => ({
    matches: ids.map((id) => ({
      threadId: ThreadId.make(id),
      projectId: ProjectId.make("project"),
      source: "user" as const,
      snippet: "needle",
      messageCreatedAt: null,
    })),
  });
  const request = Atom.make<AsyncResult.AsyncResult<OrchestrationSearchThreadsResult, never>>(
    AsyncResult.success(answer("one", "two"), { waiting: true }),
  );
  const result = createThreadSearchResultsAtomFamily({
    getSearchAtom: () => request,
    labelPrefix: "test:search-complete",
  })(makeThreadSearchKey([envA], "needle"));
  const registry = AtomRegistry.make();
  try {
    const unmount = registry.mount(result);
    const shown = registry.get(result);
    registry.set(request, AsyncResult.success(answer("one", "two")));
    expect(registry.get(result).isLoading).toBe(false);
    expect(registry.get(result).matches).toBe(shown.matches);
    registry.set(request, AsyncResult.success(answer("one", "two", "three")));
    expect(registry.get(result).matches).toHaveLength(3);
    unmount();
  } finally {
    registry.dispose();
  }
});

it("orders about matches and passing mentions across environments and later pages", () => {
  const hit = (id: string, about: boolean, activityAt: string) => ({
    threadId: ThreadId.make(id),
    projectId: ProjectId.make("project"),
    source: "user" as const,
    snippet: "SilverBridge",
    messageCreatedAt: null,
    about,
    activityAt,
  });
  const archivePage = {
    names: { score: 1, archived: 0, updatedAt: "", threadId: ThreadId.make("old-title") },
  };
  const envOld = Atom.make(
    AsyncResult.success<OrchestrationSearchThreadsResult>({
      matches: [hit("old-title", true, "2026-10-20T12:00:00.000Z")],
      nextCursor: archivePage,
    }),
  );
  const envRecent = Atom.make(
    AsyncResult.success<OrchestrationSearchThreadsResult>({
      matches: [
        hit("wanted", true, "2026-11-25T12:00:00.000Z"),
        hit("fifteen-minutes", false, "2026-11-27T11:45:00.000Z"),
      ],
    }),
  );
  const more = Atom.make(
    AsyncResult.success<OrchestrationSearchThreadsResult>({
      matches: [hit("nine-minutes", false, "2026-11-27T11:51:00.000Z")],
    }),
  );
  const family = createThreadSearchResultsAtomFamily({
    getSearchAtom: (id, _query, cursor) => (cursor ? more : id === envA ? envOld : envRecent),
    labelPrefix: "test:search-tiers",
  });
  const registry = AtomRegistry.make();
  try {
    const search = family(makeThreadSearchKey([envA, envB], "silverbridge"));
    const unmount = registry.mount(search);
    const ids = () => registry.get(search).matches.map((match) => match.threadId);
    expect(ids()).toEqual(["wanted", "old-title", "fifteen-minutes"]);
    registry.get(search).pagination?.loadMore();
    expect(ids()).toEqual(["wanted", "old-title", "nine-minutes", "fifteen-minutes"]);
    unmount();
  } finally {
    registry.dispose();
  }
});

it("uses scratch folder words, and project names only for a real repository", () => {
  const scratch = { title: "No project", workspaceRoot: "/Users/me/.t3/scratch" };
  expect(
    threadSearchContextTerms(
      {
        title: "Review Pi Prompt Layout Change",
        worktreePath: "/Users/me/.t3/scratch/2026-11-25-https-github-com-silverbridge-c44ee162",
      },
      scratch,
    ),
  ).toEqual(["Review Pi Prompt Layout Change", "https-github-com-silverbridge"]);
  expect(threadSearchContextTerms({ title: "New thread" }, scratch)).toEqual([
    "New chat",
    "New thread",
  ]);
  expect(
    threadSearchContextTerms(
      {
        title: "Fix search",
        worktreePath: "/Users/me/code/app-worktrees/search-order",
        branch: "t3/search",
      },
      {
        title: "sshcode",
        workspaceRoot: "/Users/me/code/sshcode",
        repositoryIdentity: {
          canonicalKey: "github.com/sshdotcodes/sshcode",
          displayName: "sshcode",
        },
      } as Parameters<typeof threadSearchContextTerms>[1],
    ),
  ).toEqual([
    "Fix search",
    "search-order",
    "t3/search",
    "sshcode",
    "sshcode",
    "github.com/sshdotcodes/sshcode",
    "sshcode",
  ]);
});

it("prefers whole words in loaded and remote titles over newer fragments", () => {
  const recent = { key: "recent", title: "Headlamp notes", at: "2026-12-03" };
  const older = { key: "older", title: "Desk lamp", at: "2026-12-01" };
  const merged = mergeThreadSearchResults({
    query: "lamp",
    threads: [recent, older],
    matches: [
      {
        environmentId: envB,
        threadId: ThreadId.make("other"),
        projectId: ProjectId.make("project"),
        title: "Lamp wiring",
        source: "user",
        snippet: "",
        messageId: null,
        messageCreatedAt: null,
        activityAt: "2026-12-02",
      },
    ],
    keyOf: (t) => t.key,
    titleOf: (t) => t.title,
    activityAt: (t) => t.at,
    contextTerms: (t) => [t.title],
    fromMatch: (match) => match,
  });
  expect(merged.map((row) => row.title)).toEqual(["Lamp wiring", "Desk lamp", "Headlamp notes"]);
});

it("keeps an exact title first as other computers supply longer title matches", () => {
  const recent = { key: "more", title: "Garden planner notes", at: "2026-11-20" };
  const exact = { key: "exact", title: "Garden planner", at: "2026-10-20" };
  for (const query of ["garden planner", "planner garden"]) {
    const merged = mergeThreadSearchResults({
      query,
      threads: [recent, exact],
      matches: [
        {
          environmentId: envB,
          threadId: ThreadId.make("other"),
          projectId: ProjectId.make("project"),
          title: "Garden planner tasks",
          source: "user",
          snippet: "",
          messageId: null,
          messageCreatedAt: null,
          activityAt: "2026-12-01",
        },
      ],
      keyOf: (t) => t.key,
      titleOf: (t) => t.title,
      activityAt: (t) => t.at,
      contextTerms: (t) => [t.title],
      fromMatch: (match) => match,
    });
    expect(merged[0]).toBe(exact);
  }
});

it("finds a message a forked chat took over from its source", () => {
  const messageId = MessageId.make("message-1");
  const target = searchJumpTarget({
    environmentId: envA,
    threadId: ThreadId.make("fork"),
    projectId: ProjectId.make("project"),
    source: "assistant",
    snippet: "",
    messageCreatedAt: null,
    messageId,
  });
  const row = (sourceThreadId: string, id: string) =>
    ({
      sourceThreadId: ThreadId.make(sourceThreadId),
      sourceItemId: TurnItemId.make("item:" + id),
      item: { type: "assistant_message", id: TurnItemId.make("item:" + id), messageId: id },
    }) as unknown as OrchestrationV2ProjectedTurnItem;
  expect(matchesTimelineJump(row("source", "message-1"), target!)).toBe(true);
  expect(matchesTimelineJump(row("fork", "message-2"), target!)).toBe(false);
});
