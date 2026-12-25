import { EnvironmentId, type VcsListRefsResult } from "@t3tools/contracts";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";

const server = vi.hoisted(() => ({ online: true, asked: [] as number[] }));
vi.mock("./vcs", () => {
  const pages = new Map<number, unknown>();
  return {
    vcsEnvironment: {
      listRefs: ({ input: { cursor = 0 } }: { input: { cursor?: number } }) => {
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

import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { usePaginatedBranches } from "./queries";

const target = { environmentId: EnvironmentId.make("tower"), cwd: "/repo", query: "" };
let branches: ReturnType<typeof usePaginatedBranches>;
let renderer: ReactTestRenderer | undefined;
function Probe() {
  branches = usePaginatedBranches(target);
  return null;
}
afterEach(() => {
  act(() => renderer?.unmount());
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
