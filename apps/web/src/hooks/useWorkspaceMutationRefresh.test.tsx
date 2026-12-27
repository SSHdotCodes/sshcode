import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { useWorkspaceMutationRefresh } from "./useWorkspaceMutationRefresh";

type Input = Omit<Parameters<typeof useWorkspaceMutationRefresh>[0], "refresh">;

const refresh = vi.fn();
let renderer: ReactTestRenderer | null = null;

function Panel(props: Input) {
  useWorkspaceMutationRefresh({ ...props, refresh });
  return null;
}

const show = (input: Input) =>
  act(() => {
    if (renderer) renderer.update(<Panel {...input} />);
    else renderer = create(<Panel {...input} />);
  });

beforeEach(() => {
  refresh.mockReset();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = null;
  vi.unstubAllGlobals();
});

it("does not read twice when a panel opens after an edit", async () => {
  await show({ firstLoad: true, mutationId: "edit-1", resourceKey: "diff:a" });
  await show({ firstLoad: false, mutationId: "edit-1", resourceKey: "diff:a" });
  expect(refresh).not.toHaveBeenCalled();

  await show({ firstLoad: false, mutationId: "edit-2", resourceKey: "diff:a" });
  expect(refresh).toHaveBeenCalledTimes(1);
});

it("reads again for an edit that arrives during the first read", async () => {
  await show({ firstLoad: true, mutationId: "edit-1", resourceKey: "diff:a" });
  await show({ firstLoad: true, mutationId: "edit-2", resourceKey: "diff:a" });
  expect(refresh).toHaveBeenCalledTimes(1);
});

it("reads again for the first edit of a chat, made during the first read", async () => {
  await show({ firstLoad: true, mutationId: null, resourceKey: "diff:a" });
  await show({ firstLoad: true, mutationId: "edit-1", resourceKey: "diff:a" });
  expect(refresh).toHaveBeenCalledTimes(1);
});

it("refreshes what was read before the panel opened again", async () => {
  await show({ firstLoad: false, mutationId: "edit-1", resourceKey: "diff:a" });
  expect(refresh).toHaveBeenCalledTimes(1);

  await show({ firstLoad: true, mutationId: "edit-1", resourceKey: "diff:b" });
  expect(refresh).toHaveBeenCalledTimes(1);
});

it("lets a read that is under way answer, then reads once for all edits made during it", async () => {
  const at = (mutationId: string, busy: boolean) =>
    show({ busy, mutationId, resourceKey: "diff:a" });
  await at("edit-1", false);
  expect(refresh).toHaveBeenCalledTimes(1);
  await at("edit-2", true);
  await at("edit-3", true);
  expect(refresh).toHaveBeenCalledTimes(1);
  await at("edit-3", false);
  expect(refresh).toHaveBeenCalledTimes(2);
  await at("edit-3", true);
  await at("edit-3", false);
  expect(refresh).toHaveBeenCalledTimes(2);
});

it("rereads a changed file when it leaves Git's list and when it reappears with the same counts", async () => {
  const resourceKey = "file:notes.md";
  const changed = JSON.stringify([null, "1:1"]);
  await show({ resourceKey, mutationId: changed, firstLoad: true });
  expect(refresh).not.toHaveBeenCalled();

  // No turn has run yet. Undoing the edit leaves no other source of mutations.
  await show({ resourceKey, mutationId: null });
  expect(refresh).toHaveBeenCalledTimes(1);
  await show({ resourceKey, mutationId: changed });
  expect(refresh).toHaveBeenCalledTimes(2);

  await show({ resourceKey: "file:other.md", mutationId: null });
  expect(refresh).toHaveBeenCalledTimes(2);
});
