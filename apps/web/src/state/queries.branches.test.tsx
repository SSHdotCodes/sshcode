import { EnvironmentId, type VcsListRefsResult } from "@t3tools/contracts";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";

const server = vi.hoisted(() => ({
  online: true,
  asked: [] as number[],
  answers: new Map<string, unknown>(),
}));
vi.mock("./vcs", () => {
  const pages = new Map<number, unknown>();
  return {
    vcsEnvironment: {
      listRefs: ({ input }: { input: { cwd: string; query?: string; cursor?: number } }) => {
        const answer =
          server.answers.get(`${input.cwd} ${input.query ?? ""}:${input.cursor ?? 0}`) ??
          server.answers.get(`${input.cwd} ${input.query ?? ""}`);
        if (answer) return answer;
        const { cursor = 0 } = input;
        const page = pages.get(cursor) ?? Atom.make(Effect.suspend(() => read(cursor)));
        pages.set(cursor, page);
        return page;
      },
    },
  };
});

class Offline extends Data.TaggedError("Offline")<{ readonly message: string }> {}

function read(cursor: number): Effect.Effect<VcsListRefsResult, Offline> {
  server.asked.push(cursor);
  if (!server.online) return Effect.fail(new Offline({ message: "Tower isn't connected." }));
  return Effect.succeed({
    refs: [{ name: `branch-${cursor}`, current: false, isDefault: false, worktreePath: null }],
    isRepo: true,
    hasPrimaryRemote: true,
    nextCursor: cursor === 0 ? 100 : null,
    totalCount: 200,
  });
}

import { appAtomRegistry, AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { usePaginatedBranches } from "./queries";

const target = { environmentId: EnvironmentId.make("tower"), cwd: "/repo", query: "" };
let branches: ReturnType<typeof usePaginatedBranches>;
let renderer: ReactTestRenderer | undefined;
function Probe(props: { cwd?: string; query?: string }) {
  branches = usePaginatedBranches({ ...target, ...props });
  return null;
}
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  server.answers.clear();
  vi.unstubAllGlobals();
});

it("asks once more for a page of branches that failed when someone scrolls on", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await act(async () => {
    renderer = create(
      <AppAtomRegistryProvider>
        <Probe />
      </AppAtomRegistryProvider>,
    );
  });
  expect(branches.refs).toHaveLength(1);
  server.online = false;
  await act(async () => branches.loadNext());
  expect(branches.error).toBe("Tower isn't connected.");

  server.online = true;
  await act(async () => branches.loadNext());
  expect(server.asked).toEqual([0, 100, 100]);
  expect(branches.error).toBeNull();
  expect(branches.refs.map((ref) => ref.name)).toEqual(["branch-0", "branch-100"]);
});

it("keeps the branches that still match on screen while the next search is answered", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const show = async (query: string, cwd = "/repo") => {
    const answer = Atom.make<AsyncResult.AsyncResult<VcsListRefsResult, Offline>>(
      AsyncResult.initial(true),
    ).pipe(Atom.keepAlive);
    server.answers.set(`${cwd} ${query}`, answer);
    const element = (
      <AppAtomRegistryProvider>
        <Probe cwd={cwd} query={query} />
      </AppAtomRegistryProvider>
    );
    await act(async () => {
      if (renderer) renderer.update(element);
      else renderer = create(element);
    });
    return (...names: string[]) =>
      act(async () =>
        appAtomRegistry.set(
          answer,
          AsyncResult.success({
            refs: names.map((name) => ({
              name,
              current: false,
              isDefault: false,
              worktreePath: null,
            })),
            isRepo: true,
            hasPrimaryRemote: true,
            nextCursor: null,
            totalCount: names.length,
          }),
        ),
      );
  };
  const names = () => branches.refs.map((ref) => ref.name);

  const answerAll = await show("");
  expect(names()).toEqual([]);
  await answerAll("main", "Fix/one", "fix/two", "next");
  const answerFix = await show("fix");
  // Nobody takes them for the whole answer: "new branch" and Enter still wait for it.
  expect([names(), branches.data, branches.isPending]).toEqual([
    ["Fix/one", "fix/two"],
    null,
    true,
  ]);
  await answerFix("Fix/one", "fix/two", "old/fix-three");
  expect(names()).toEqual(["Fix/one", "fix/two", "old/fix-three"]);
  await show("fix", "/other");
  expect(names()).toEqual([]);
});

it("deduplicates kept branches across pages while the next search loads", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const page0 = Atom.make<AsyncResult.AsyncResult<VcsListRefsResult, Offline>>(
    AsyncResult.success({
      refs: [
        { name: "fix/one", current: false, isDefault: false, worktreePath: null },
        { name: "fix/two", current: false, isDefault: false, worktreePath: null },
      ],
      isRepo: true,
      hasPrimaryRemote: true,
      nextCursor: 2,
      totalCount: 3,
    }),
  ).pipe(Atom.keepAlive);
  const page2 = Atom.make<AsyncResult.AsyncResult<VcsListRefsResult, Offline>>(
    AsyncResult.success({
      refs: [
        { name: "fix/two", current: false, isDefault: false, worktreePath: null },
        { name: "fix/three", current: false, isDefault: false, worktreePath: null },
      ],
      isRepo: true,
      hasPrimaryRemote: true,
      nextCursor: null,
      totalCount: 3,
    }),
  ).pipe(Atom.keepAlive);
  const pending = Atom.make<AsyncResult.AsyncResult<VcsListRefsResult, Offline>>(
    AsyncResult.initial(true),
  ).pipe(Atom.keepAlive);
  server.answers.set("/repo :0", page0);
  server.answers.set("/repo :2", page2);
  server.answers.set("/repo fix:0", pending);

  const element = (query: string) => (
    <AppAtomRegistryProvider>
      <Probe cwd="/repo" query={query} />
    </AppAtomRegistryProvider>
  );
  await act(async () => {
    renderer = create(element(""));
  });
  await act(async () => branches.loadNext());
  expect(branches.refs.map((ref) => ref.name)).toEqual(["fix/one", "fix/two", "fix/three"]);
  await act(async () => renderer!.update(element("fix")));
  expect(branches.refs.map((ref) => ref.name)).toEqual(["fix/one", "fix/two", "fix/three"]);
});
