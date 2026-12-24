// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vite-plus/test";

import { Route } from "../../routes/_chat.notes";

const { confirm, mutate } = vi.hoisted(() => ({
  confirm: vi.fn(() => Promise.resolve(false)),
  mutate: vi.fn(() => Promise.resolve({ _tag: "Success" })),
}));
const items = vi.hoisted(() => [
  { id: "open", text: "Ship the thing\nwith details", done: false },
  { id: "old", text: "Old idea", done: true },
  { id: "older", text: "Older idea", done: true },
]);

vi.mock("../../localApi", () => ({ readLocalApi: () => ({ dialogs: { confirm } }) }));
vi.mock("@effect/atom-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@effect/atom-react")>()),
  useAtomValue: () => true,
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    notesState: () => ({}),
    mutateNotes: { permissionAtom: () => ({}) },
  },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: { items }, error: null, isSuccess: true }),
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => mutate }));
vi.mock("../../state/environments", () => ({
  usePrimaryEnvironmentId: () => "environment",
  useEnvironments: () => ({
    environments: [{ environmentId: "environment", connection: { phase: "connected" } }],
  }),
}));
vi.mock("../../hooks/useScratchProject", () => ({
  useScratchProject: () => ({ openScratchProject: vi.fn() }),
}));
vi.mock("../../hooks/useHandleNewThread", () => ({ useNewThreadHandler: () => vi.fn() }));
vi.mock("../WorkspacePageHeader", () => ({ WorkspacePageHeader: () => null }));
vi.mock("../ui/sidebar", () => ({
  SidebarInset: (props: { children: React.ReactNode }) => <main>{props.children}</main>,
}));

let root: Root;
let container: HTMLDivElement;
const button = (label: string) =>
  [...container.querySelectorAll("button")].find(
    (candidate) =>
      candidate.getAttribute("aria-label") === label || candidate.textContent === label,
  )!;
const click = (label: string) => act(async () => button(label).click());

// The route splits its page into a chunk of its own, which is slow to build the first time.
beforeAll(async () => {
  await (Route.options.component as { preload?: () => Promise<unknown> }).preload?.();
}, 120_000);
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const NotesPage = Route.options.component!;
  await act(async () => root.render(<NotesPage />));
  confirm.mockClear();
  mutate.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("deletes an idea only after the question is answered", async () => {
  await click("Delete Ship the thing\nwith details");
  expect(confirm).toHaveBeenLastCalledWith("Delete this idea?\nShip the thing", {
    variant: "destructive",
  });
  expect(mutate).not.toHaveBeenCalled();

  confirm.mockImplementationOnce(() => Promise.resolve(true));
  await click("Delete Ship the thing\nwith details");
  expect(mutate).toHaveBeenCalledWith({
    environmentId: "environment",
    input: { type: "delete", id: "open" },
  });
});

it("asks before clearing every done idea", async () => {
  await click("Clear done");
  expect(confirm).toHaveBeenLastCalledWith("Delete 2 done ideas?", { variant: "destructive" });
  expect(mutate).not.toHaveBeenCalled();

  confirm.mockImplementationOnce(() => Promise.resolve(true));
  await click("Clear done");
  expect(mutate).toHaveBeenCalledWith({
    environmentId: "environment",
    input: { type: "clearDone" },
  });
});
