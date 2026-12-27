import { EnvironmentId, GitCommandError, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { checkoutFailure } from "./checkoutFailure";

const computer = EnvironmentId.make("one");
const current = ThreadId.make("current");
const rows = vi.hoisted(() => [] as object[]);
vi.mock("../state/entities", () => ({
  readThreadShells: () => rows,
  readProject: () => ({ workspaceRoot: "/atlas" }),
}));

it("opens the latest chat in the checkout on this computer and checks again before opening", () => {
  const at = (id: string, updatedAt: string) => ({
    id,
    updatedAt,
    worktreePath: "/atlas/search",
    environmentId: computer,
    archivedAt: null,
    deletedAt: null,
    branch: "search",
  });
  rows.push(
    at("first", "2026-01-01"),
    at("latest", "2026-01-02"),
    at(current, "2026-01-03"),
    { ...at("away", "2026-01-04"), environmentId: "two" },
    { ...at("old", "2026-01-04"), archivedAt: "2026-01-04" },
    { ...at("gone", "2026-01-04"), deletedAt: "2026-01-04" },
    { ...at("copy", "2026-01-04"), worktreePath: "/atlas/search-copy" },
    { ...at("different", "2026-01-04"), worktreePath: null, branch: "other" },
  );
  const navigate = vi.fn();
  const failure = (path: string) =>
    checkoutFailure(
      new GitCommandError({
        operation: "checkout",
        command: "git",
        cwd: "/atlas",
        detail: "Already open.",
        checkoutConflict: { branch: "search", path },
      }),
      computer,
      current,
      { navigate },
    );
  const message = failure("/atlas/search");
  expect(message.description).toBe("Already open.");
  message.actionProps?.onClick();
  expect(navigate).toHaveBeenCalledWith(
    expect.objectContaining({
      params: { environmentId: "one", threadId: "latest" },
    }),
  );
  expect(failure("/atlas").actionProps).toBeUndefined();
  rows.push({ ...at("local", "2026-01-05"), worktreePath: null });
  expect(failure("/atlas").actionProps?.children).toBe("Open chat");
  rows.length = 0;
  message.actionProps?.onClick();
  expect(navigate).toHaveBeenCalledTimes(1);
  expect(failure("/atlas/search").actionProps).toBeUndefined();
});
