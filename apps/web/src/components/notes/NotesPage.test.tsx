// @vitest-environment jsdom
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vite-plus/test";

import { Route } from "../../routes/_chat.notes";

const { confirm, mutate } = vi.hoisted(() => ({
  confirm: vi.fn(() => Promise.resolve(false)),
  mutate: vi.fn(() => Promise.resolve({ _tag: "Success" })),
}));
const items = vi.hoisted(() => [
  {
    id: "open",
    text: "Ship the thing\nwith details",
    done: false,
    updatedAt: "2026-10-15T00:00:00Z",
  },
  { id: "old", text: "Old idea", done: true, updatedAt: "2026-10-15T01:00:00Z" },
  { id: "older", text: "Older idea", done: true, updatedAt: "2026-10-15T02:00:00Z" },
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
const notes = vi.hoisted(() => ({ error: null as string | null, refresh: vi.fn() }));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: notes.error ? null : { items },
    error: notes.error,
    isSuccess: !notes.error,
    refresh: notes.refresh,
  }),
}));
vi.mock("../DefaultHarnessMascot", () => ({ DefaultHarnessMascot: () => null }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => mutate }));
const computers = vi.hoisted(() => ({
  primary: "environment" as string | null,
  saved: [] as string[],
  phase: "connected",
}));
vi.mock("../../state/environments", () => ({
  usePrimaryEnvironmentId: () => computers.primary,
  usePrimaryEnvironmentPending: () => computers.primary === null,
  useEnvironments: () => ({
    environments: [...computers.saved, ...(computers.primary ? [computers.primary] : [])].map(
      (id) => ({ environmentId: id, label: id, connection: { phase: computers.phase } }),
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
  Object.assign(computers, { primary: "environment", saved: [], phase: "connected" });
  notes.error = null;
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

it("keeps a failed read distinct from an empty list and can load the ideas again", async () => {
  const NotesPage = Route.options.component!;
  notes.error = "Could not load notes.";
  notes.refresh.mockImplementationOnce(() => {
    notes.error = null;
    root.render(<NotesPage key="retry" />);
  });
  await act(async () => root.render(<NotesPage key="failed" />));
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Could not load notes.");
  expect(container.textContent).not.toContain("A little space for your next idea.");
  await click("Try again");
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(container.querySelector("textarea")!.value).toBe("Ship the thing\nwith details");
});

it("keeps the keyboard on the idea moving to and from Done, or its collapsed heading", async () => {
  const NotesPage = Route.options.component!;
  const toggle = () => container.querySelector<HTMLElement>('[role="checkbox"]')!;
  const move = async (done: boolean) => {
    const idea = items[0]!;
    items[0] = { ...idea, done };
    await act(async () => root.render(<NotesPage />));
  };
  const original = items[0]!;
  try {
    const field = container.querySelector("textarea")!;
    const description = button("Start a chat").getAttribute("aria-describedby");
    expect(document.getElementById(description ?? "")).toBe(field);
    toggle().focus();
    await move(true);
    expect.soft(document.activeElement === button("Done (3)")).toBe(true);
    await click("Done (3)");
    toggle().focus();
    await move(false);
    expect.soft(document.activeElement === toggle()).toBe(true);
    toggle().focus();
    await move(true);
    expect.soft(document.activeElement === toggle()).toBe(true);
    button("Clear done").focus();
    await move(false);
    expect(document.activeElement === button("Clear done")).toBe(true);
  } finally {
    items[0] = original;
  }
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
    input: { type: "delete", id: "open", expectedUpdatedAt: "2026-10-15T00:00:00Z" },
  });
});

it("adds an idea under one id until an answer comes", async () => {
  const field = container.querySelector<HTMLInputElement>("[aria-label='Add an idea']")!;
  const add = async () => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        field,
        "Buy milk",
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => field.form!.requestSubmit());
  };
  mutate.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()) as never);
  await add();
  expect(field.value).toBe("Buy milk");
  await add();
  await add();
  const [first, again, anew] = mutate.mock.calls.map(
    (call: unknown[]) => (call[0] as { input: { id: string } }).input.id,
  );
  expect(first).toBeTruthy();
  expect(again).toBe(first);
  expect(anew).not.toBe(first);
});

it("asks before clearing every done idea", async () => {
  await click("Clear done");
  expect(confirm).toHaveBeenLastCalledWith("Delete 2 done ideas?", { variant: "destructive" });
  expect(mutate).not.toHaveBeenCalled();

  confirm.mockImplementationOnce(() => Promise.resolve(true));
  await click("Clear done");
  expect(mutate).toHaveBeenCalledWith({
    environmentId: "environment",
    input: {
      type: "clearDone",
      expectedDone: [
        { id: "old", updatedAt: "2026-10-15T01:00:00Z" },
        { id: "older", updatedAt: "2026-10-15T02:00:00Z" },
      ],
    },
  });
});

it.each([
  ["Clear done", { ...items[0]!, done: true }],
  ["Delete Ship the thing\nwith details", { ...items[0]!, text: "Changed elsewhere" }],
] as const)("does not let %s delete an idea changed since the question", async (label, changed) => {
  const NotesPage = Route.options.component!;
  let answer!: (confirmed: boolean) => void;
  confirm.mockReturnValueOnce(
    new Promise<boolean>((resolve) => {
      answer = resolve;
    }),
  );
  await click(label);
  const original = items[0]!;
  try {
    items[0] = changed;
    await act(async () => root.render(<NotesPage />));
    await act(async () => answer(true));
    expect(mutate).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("changed");
  } finally {
    items[0] = original;
  }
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

async function editIdea(text: string) {
  const field = container.querySelector("textarea")!;
  await act(async () => {
    field.focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return field;
}

const canReload = () => window.dispatchEvent(new Event("beforeunload", { cancelable: true }));

it("asks before a reload loses an edit, even off the page while waiting for a save", async () => {
  let accept!: () => void;
  mutate.mockReturnValueOnce(
    new Promise((resolve) => {
      accept = () => resolve({ _tag: "Success" });
    }),
  );
  expect(canReload()).toBe(true);
  await editIdea("Order eight spares");
  expect(canReload()).toBe(false);
  await editIdea(items[0]!.text);
  expect(canReload()).toBe(true);
  await editIdea("Order nine spares");
  await act(async () => root.render(null));
  expect(canReload()).toBe(false);
  await act(async () => accept());
  expect(canReload()).toBe(true);
});

it("gives the desktop the pending save on quit without sending the edit twice", async () => {
  const saves: Promise<unknown>[] = [];
  const quit = () =>
    window.dispatchEvent(
      new CustomEvent("t3code:flush-pending-storage", {
        detail: { waitUntil: (save: Promise<unknown>) => saves.push(save) },
      }),
    );
  let accept!: () => void;
  mutate.mockReturnValueOnce(
    new Promise((resolve) => {
      accept = () => resolve({ _tag: "Success" });
    }),
  );
  await editIdea("Check the night shift");
  await act(async () => {
    quit();
    quit();
  });
  expect(mutate).toHaveBeenCalledTimes(1);
  expect(saves).toHaveLength(2);
  const finished = vi.fn();
  void saves[1]!.then(finished);
  await Promise.resolve();
  expect(finished).not.toHaveBeenCalled();
  await act(async () => {
    accept();
    await Promise.all(saves);
  });
  expect(finished).toHaveBeenCalledTimes(1);
  expect(canReload()).toBe(true);
});

it("keeps a disconnected edit without writing it over a newer idea when leaving", async () => {
  const NotesPage = Route.options.component!;
  const original = items[0]!;
  try {
    const field = await editIdea("My draft");
    computers.phase = "reconnecting";
    await act(async () => root.render(<NotesPage />));
    await act(async () => field.blur());
    items[0] = { ...original, text: "Their edit" };
    computers.phase = "connected";
    await act(async () => root.render(<NotesPage />));
    await act(async () => root.render(null));
    expect(mutate).not.toHaveBeenCalled();

    await act(async () => root.render(<NotesPage />));
    const returned = container.querySelector("textarea")!;
    expect(returned.value).toBe("My draft");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("changed");
    await act(async () => {
      returned.focus();
      returned.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(returned.value).toBe("Their edit");
    expect(mutate).not.toHaveBeenCalled();
  } finally {
    items[0] = original;
  }
});

it("keeps a local edit available to copy when another window deletes the idea", async () => {
  const NotesPage = Route.options.component!;
  const original = items[0]!;
  const edit = "My draft\nwith a second line";
  const field = await editIdea(edit);
  items.shift();
  try {
    await act(async () => root.render(<NotesPage />));
    expect(container.querySelector("textarea")?.value).toBe(edit);
    expect(document.activeElement).toBe(field);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("deleted");
    await act(async () => root.render(null));
    expect(canReload()).toBe(false);
    await act(async () => root.render(<NotesPage />));
    const returned = container.querySelector("textarea")!;
    expect(returned.value).toBe(edit);
    await act(async () => {
      returned.focus();
      returned.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector("textarea")).toBeNull();
    expect(canReload()).toBe(true);
    expect(mutate).not.toHaveBeenCalled();
  } finally {
    items.unshift(original);
  }
});

it("does not offer an undone edit as a deleted idea", async () => {
  const NotesPage = Route.options.component!;
  const original = items[0]!;
  await editIdea("Change to undo");
  await editIdea(original.text);
  items.shift();
  try {
    await act(async () => root.render(<NotesPage />));
    expect(container.querySelector("textarea")).toBeNull();
    expect(mutate).not.toHaveBeenCalled();
  } finally {
    items.unshift(original);
  }
});

it("saves the idea being changed when a shortcut leads to another page", async () => {
  await editIdea("Ship the thing on Friday");
  expect(mutate).not.toHaveBeenCalled();
  await act(async () => root.render(null));
  expect(mutate).toHaveBeenCalledExactlyOnceWith({
    environmentId: "environment",
    input: {
      type: "updateText",
      id: "open",
      text: "Ship the thing on Friday",
      expectedText: "Ship the thing\nwith details",
    },
  });
});

it("accepts the first save while typing a second edit of the same idea", async () => {
  const NotesPage = Route.options.component!;
  const original = items[0]!;
  let finishSave!: () => void;
  mutate.mockReturnValueOnce(
    new Promise((resolve) => {
      finishSave = () => resolve({ _tag: "Success" });
    }),
  );
  try {
    const field = await editIdea("One");
    await act(async () => field.blur());
    await editIdea("One more");
    items[0] = { ...original, text: "One" };
    await act(async () => {
      finishSave();
      root.render(<NotesPage />);
    });
    expect(field.value).toBe("One more");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    await act(async () => field.blur());
    expect(mutate).toHaveBeenLastCalledWith({
      environmentId: "environment",
      input: { type: "updateText", id: "open", text: "One more", expectedText: "One" },
    });
  } finally {
    items[0] = original;
  }
});

it("keeps the list in its place and the words being typed while the line is down", async () => {
  const NotesPage = Route.options.component!;
  const field = () => container.querySelector<HTMLInputElement>("[aria-label='Add an idea']")!;
  const blocksAbove = () => field().closest("form")!.parentElement!.childElementCount;
  const before = blocksAbove();
  field().focus();

  computers.phase = "reconnecting";
  await act(async () => root.render(<NotesPage />));
  expect(container.querySelector("header")!.textContent).toContain("Reconnect to sync your ideas.");
  expect(blocksAbove()).toBe(before);
  expect(document.activeElement).toBe(field());
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      field(),
      "Half an idea",
    );
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(field().value).toBe("Half an idea");
  expect(button("Add").disabled).toBe(true);
  await act(async () => field().form!.requestSubmit());
  expect(mutate).not.toHaveBeenCalled();
  expect(field().value).toBe("Half an idea");
});
