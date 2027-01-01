// @vitest-environment jsdom
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vite-plus/test";

import { Route } from "../../routes/_chat.notes";
import { deferred } from "../../test/deferred";
import { toastManager } from "../ui/toast";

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
const ideaField = () => container.querySelector<HTMLTextAreaElement>('[aria-label="Idea text"]');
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
  expect(ideaField()!.value).toBe("Ship the thing\nwith details");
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
    const field = ideaField()!;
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
  const field = container.querySelector<HTMLTextAreaElement>("[aria-label='Add an idea']")!;
  const add = async () => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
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

const addField = () => container.querySelector<HTMLTextAreaElement>("[aria-label='Add an idea']")!;
const typeIdea = (text: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      addField(),
      text,
    );
    addField().dispatchEvent(new Event("input", { bubbles: true }));
  });

async function submitIdea(text: string) {
  await typeIdea(text);
  await act(async () => addField().form!.requestSubmit());
}

it("refuses a paste that would lose its end, counting the selection and line breaks", async () => {
  const notice = vi.spyOn(toastManager, "add").mockReturnValue("paste-error");
  try {
    await typeIdea("Keep word here");
    for (const field of [addField(), ideaField()!]) {
      field.setSelectionRange(5, 9);
      const paste = (text: string) => {
        const event = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(event, "clipboardData", { value: { getData: () => text } });
        return field.dispatchEvent(event);
      };
      const fits = "x".repeat(10_000 - field.value.length + 3) + "\r\n";
      expect(paste(fits)).toBe(true);
      expect(paste(fits + "y")).toBe(false);
    }
    expect(notice).toHaveBeenCalledTimes(2);
    expect(notice).toHaveBeenCalledWith(
      expect.objectContaining({ description: expect.stringContaining((10_000).toLocaleString()) }),
    );
  } finally {
    notice.mockRestore();
  }
});

it("keeps pasted code on separate lines when adding a note", async () => {
  const text = "function read() {\n  // No fallback\n  return value;\n}";
  await submitIdea(text);
  expect(mutate).toHaveBeenCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({ type: "add", text }),
    }),
  );
});

async function pendingAdd(text: string) {
  let lose!: () => void;
  mutate.mockReturnValueOnce(
    new Promise((resolve) => {
      lose = () => resolve(AsyncResult.failure(Cause.interrupt()) as never);
    }),
  );
  await submitIdea(text);
  const [{ input }] = mutate.mock.calls.at(-1) as unknown as [{ input: { id: string } }];
  return { item: { ...items[0]!, id: input.id, text }, lose: () => act(async () => lose()) };
}

it.each(["retry", "list", "late list"])(
  "does not bring back an idea the %s confirmed",
  async (proof) => {
    const { item, lose } = await pendingAdd("Check the gate");
    const NotesPage = Route.options.component!;
    await act(async () => root.render(null));
    if (proof === "late list") await lose();
    if (proof !== "retry") items.push(item);
    try {
      await act(async () => root.render(<NotesPage />));
      if (proof === "retry") await submitIdea(item.text);
      if (proof !== "late list") {
        await typeIdea("Next idea");
        await lose();
      }
      expect(addField().value).toBe(proof === "late list" ? "" : "Next idea");
    } finally {
      if (proof !== "retry") items.pop();
      await typeIdea("");
    }
  },
);

it("removes only the confirmed idea when two adds came back to the same box", async () => {
  const blue = await pendingAdd("Blue");
  const green = await pendingAdd("Green");
  await blue.lose();
  await green.lose();
  expect(addField().value).toBe("Green Blue");
  const NotesPage = Route.options.component!;
  items.push(blue.item);
  try {
    await act(async () => root.render(<NotesPage />));
    expect(addField().value).toBe("Green");
  } finally {
    items.pop();
    await typeIdea("");
  }
});

const dropReply = () =>
  mutate.mockResolvedValueOnce(
    AsyncResult.failure(
      Cause.fail(new Error("The connection dropped before an answer came.")),
    ) as never,
  );

it("dismisses a lost reply only when the list confirms that particular add", async () => {
  const NotesPage = Route.options.component!;
  dropReply();
  await submitIdea("Check the water");
  const [{ input }] = mutate.mock.calls.at(-1) as unknown as [{ input: { id: string } }];
  const other = { ...items[0]!, id: "other", text: "Check the water" };
  items.push(other);
  try {
    await act(async () => root.render(<NotesPage />));
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(addField().value).toBe(other.text);
    items[items.length - 1] = { ...other, id: input.id };
    await act(async () => root.render(<NotesPage />));
    expect(addField().value).toBe("");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  } finally {
    items.pop();
    await typeIdea("");
  }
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
  expect(ideaField()).toBeNull();
  expect(container.textContent).not.toContain("Connect to a computer");

  computers.primary = "environment";
  await act(async () => root.render(<NotesPage key="started" />));
  expect(container.querySelector("select")!.value).toBe("environment");
  expect(ideaField()!.value).toBe("Ship the thing\nwith details");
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
  const field = ideaField()!;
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
    const returned = ideaField()!;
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
    expect(ideaField()?.value).toBe(edit);
    expect(document.activeElement).toBe(field);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("deleted");
    await act(async () => root.render(null));
    expect(canReload()).toBe(false);
    await act(async () => root.render(<NotesPage />));
    const returned = ideaField()!;
    expect(returned.value).toBe(edit);
    await act(async () => {
      returned.focus();
      returned.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(ideaField()).toBeNull();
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
    expect(ideaField()).toBeNull();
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

it("lets the next edit build on a save confirmed by the list after a restart", async () => {
  const NotesPage = Route.options.component!;
  const original = items[0]!;
  mutate.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()) as never);
  try {
    const field = await editIdea("Check the trail");
    await act(async () => field.blur());
    expect(canReload()).toBe(false);
    items[0] = { ...original, text: "Check the trail" };
    await act(async () => root.render(<NotesPage />));
    expect(canReload()).toBe(true);

    await editIdea("Check the trail tomorrow");
    await act(async () => field.blur());
    expect(mutate).toHaveBeenLastCalledWith({
      environmentId: "environment",
      input: {
        type: "updateText",
        id: "open",
        text: "Check the trail tomorrow",
        expectedText: "Check the trail",
      },
    });
  } finally {
    items[0] = original;
    await act(async () => {
      ideaField()?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
  }
});

it("stops warning about a lost reply when the list shows the saved edit", async () => {
  const NotesPage = Route.options.component!;
  const original = items[0]!;
  dropReply();
  try {
    const field = await editIdea("After lunch");
    await act(async () => field.blur());
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    items[0] = { ...original, text: "After lunch" };
    await act(async () => root.render(<NotesPage />));
    expect(container.querySelector('[role="alert"]')).toBeNull();
  } finally {
    items[0] = original;
  }
});

it("saves a change back to the original words while the first save is still on its way", async () => {
  const original = items[0]!;
  const first = deferred<{ _tag: "Success" }>();
  mutate.mockReturnValueOnce(first.promise);
  const field = await editIdea("Cancel the shipment");
  await act(async () => field.blur());
  await editIdea(original.text);
  expect.soft(canReload()).toBe(false);
  await act(async () => field.blur());
  await act(async () => first.resolve({ _tag: "Success" }));
  expect(mutate).toHaveBeenCalledTimes(2);
  expect(mutate).toHaveBeenLastCalledWith({
    environmentId: "environment",
    input: {
      type: "updateText",
      id: original.id,
      text: original.text,
      expectedText: original.text,
      pendingText: "Cancel the shipment",
    },
  });
  expect(canReload()).toBe(true);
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
  const field = () => container.querySelector<HTMLTextAreaElement>("[aria-label='Add an idea']")!;
  const blocksAbove = () => field().closest("form")!.parentElement!.childElementCount;
  const before = blocksAbove();
  field().focus();

  computers.phase = "reconnecting";
  await act(async () => root.render(<NotesPage />));
  expect(container.querySelector("header")!.textContent).toContain("Reconnect to sync your ideas.");
  expect(blocksAbove()).toBe(before);
  expect(document.activeElement).toBe(field());
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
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

it.each([
  ["refused", Cause.fail(new Error("Storage is full.")), "Storage is full."],
  ["interrupted", Cause.interrupt(), "confirm"],
] as const)(
  "keeps a %s edit marked on its own row when adding another idea succeeds",
  async (_, cause, reason) => {
    const field = await editIdea("Add the missing part");
    mutate.mockResolvedValueOnce(AsyncResult.failure(cause) as never);
    await act(async () => field.blur());
    try {
      await submitIdea("Another idea");
      expect(field.value).toBe("Add the missing part");
      expect(field.closest("li")?.querySelector('[role="alert"]')?.textContent).toContain(reason);
      expect(canReload()).toBe(false);
      await act(async () => {
        field.focus();
        field.blur();
      });
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(canReload()).toBe(true);
    } finally {
      await act(async () => {
        field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
    }
  },
);

it("ignores a late refusal for an older edit once the next edit was saved", async () => {
  const first = deferred<{ _tag: string }>();
  mutate.mockReturnValueOnce(first.promise);
  const field = await editIdea("Earlier words");
  await act(async () => field.blur());
  await editIdea("Later words");
  await act(async () => field.blur());
  await act(async () => first.resolve(AsyncResult.fail(new Error("Old save refused."))));
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

it("reports an interrupted add until that idea reaches the list", async () => {
  const NotesPage = Route.options.component!;
  const { item, lose } = await pendingAdd("Open the door");
  await lose();
  try {
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("confirm");
    items.push(item);
    await act(async () => root.render(<NotesPage />));
    expect(addField().value).toBe("");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  } finally {
    if (items.at(-1) === item) items.pop();
    await typeIdea("");
  }
});

it("takes its own lost save for no one else's change while typing goes on", async () => {
  const NotesPage = Route.options.component!;
  const original = items[0]!;
  mutate.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()) as never);
  try {
    const field = await editIdea("Water the plants");
    await act(async () => field.blur());
    await editIdea("Water the plants on Monday");
    // The first words had arrived after all.
    items[0] = { ...original, text: "Water the plants" };
    await act(async () => root.render(<NotesPage />));
    expect(field.value).toBe("Water the plants on Monday");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    await act(async () => field.blur());
    expect(mutate).toHaveBeenLastCalledWith({
      environmentId: "environment",
      input: {
        type: "updateText",
        id: "open",
        text: "Water the plants on Monday",
        expectedText: "Water the plants",
      },
    });
  } finally {
    items[0] = original;
    await act(async () => {
      ideaField()?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
  }
});
