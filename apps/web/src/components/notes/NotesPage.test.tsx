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
const computers = vi.hoisted(() => ({
  primary: "environment" as string | null,
  saved: [] as string[],
}));
vi.mock("../../state/environments", () => ({
  usePrimaryEnvironmentId: () => computers.primary,
  usePrimaryEnvironmentPending: () => computers.primary === null,
  useEnvironments: () => ({
    environments: [...computers.saved, ...(computers.primary ? [computers.primary] : [])].map(
      (id) => ({ environmentId: id, label: id, connection: { phase: "connected" } }),
    ),
  }),
}));
vi.mock("../../hooks/useScratchProject", () => ({
  useScratchProject: () => ({ openScratchProject: vi.fn() }),
}));
vi.mock("../../hooks/useHandleNewThread", () => ({ useNewThreadHandler: () => vi.fn() }));
vi.mock("../WorkspacePageHeader", () => ({
  WorkspacePageHeader: (props: { children: React.ReactNode }) => <header>{props.children}</header>,
}));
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
  Object.assign(computers, { primary: "environment", saved: [] });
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

it("shows no other computer's notes, and asks for none, before this computer is here", async () => {
  const NotesPage = Route.options.component!;
  Object.assign(computers, { primary: null, saved: ["other"] });
  await act(async () => root.render(<NotesPage key="starting" />));
  expect(container.querySelector("textarea")).toBeNull();
  expect(container.textContent).not.toContain("Connect to a computer");

  computers.primary = "environment";
  await act(async () => root.render(<NotesPage key="started" />));
  expect(container.querySelector("select")!.value).toBe("environment");
  expect(container.querySelector("textarea")!.value).toBe("Ship the thing\nwith details");
});

it("still shows the computer you picked when you come back to the page", async () => {
  const NotesPage = Route.options.component!;
  const picker = () => container.querySelector("select")!;
  computers.saved = ["other"];
  await act(async () => root.render(<NotesPage key="first" />));
  await act(async () => {
    picker().value = "other";
    picker().dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => root.render(<NotesPage key="back" />));
  expect(picker().value).toBe("other");

  // It was removed since; the page goes back to this computer.
  computers.saved = ["another"];
  await act(async () => root.render(<NotesPage key="removed" />));
  expect(picker().value).toBe("environment");
});

it("saves the idea being changed when a shortcut leads to another page", async () => {
  const field = container.querySelector("textarea")!;
  await act(async () => {
    field.focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      field,
      "Ship the thing on Friday",
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(mutate).not.toHaveBeenCalled();
  await act(async () => root.render(null));
  expect(mutate).toHaveBeenCalledExactlyOnceWith({
    environmentId: "environment",
    input: { type: "updateText", id: "open", text: "Ship the thing on Friday" },
  });
});
