// @vitest-environment jsdom
// Walking through finished subagents with the real router, the real chat route and the
// real split view. Only the chat itself is replaced by its Previous/Next control.
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  useParams,
} from "@tanstack/react-router";
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { makeThreadFixture } from "../../test-fixtures";

const world = vi.hoisted(() => ({
  shells: new Map<string, unknown>(),
  away: new Set<string>(),
  removed: new Map<ThreadId, number>(),
  deleted: new Set<ThreadId>(),
  archived: new Map<string, unknown>(),
  working: [] as (ScopedThreadRef & { title: string; createdAtMs: number })[],
  finished: new Set<string>(),
}));

vi.mock("../ChatView", async () => {
  const { SubagentStepper } = await import("./SubagentStepper");
  return {
    default: (props: { environmentId: EnvironmentId; threadId: ThreadId }) => (
      <div data-chat={props.threadId}>
        <SubagentStepper environmentId={props.environmentId} threadId={props.threadId} />
        <p>Report of {props.threadId}</p>
      </div>
    ),
  };
});
vi.mock("../ModelComparisonView", () => ({ ModelComparisonView: () => null }));
vi.mock("./SubagentStartView", () => ({ SubagentStartView: () => null }));
vi.mock("./lazyPanels", () => ({ usePreloadedPanels: () => {} }));
vi.mock("./usePreparedChat", () => ({ usePreparedChat: () => null }));
vi.mock("./readyDraft", () => ({
  useReadyDraft: () => ({
    readyDraftId: null,
    prepareFor: null,
    setReadyDraft: () => {},
    cold: false,
    setWarm: () => {},
  }),
  ReadyDraftPreparer: () => null,
  ReadyDraftWarmUp: () => null,
}));
vi.mock("../../state/subagentStart", async (load) => ({
  ...(await load<typeof import("../../state/subagentStart")>()),
  useSubagentStart: () => null,
  useHeldSubagentStart: () => null,
}));
vi.mock("../../state/entities", async (load) => {
  const shell = (ref: ScopedThreadRef | null) => (ref && world.shells.get(ref.threadId)) ?? null;
  return {
    ...(await load<typeof import("../../state/entities")>()),
    useThreadBootstrap: (ref: ScopedThreadRef | null) => ({
      shell: shell(ref) ?? (ref && world.archived.get(ref.threadId)) ?? null,
      detailRef: ref,
    }),
    useThreadStatus: (ref: ScopedThreadRef | null) =>
      shell(ref) !== null ? "live" : ref && world.away.has(ref.environmentId) ? "empty" : "deleted",
    useThreadRefs: () => [],
    useEnvironmentThreadRefs: () => [{ threadId: "lead" }],
    useThreadShell: shell,
    readThreadShell: shell,
    useThreadShellPart: (ref: ScopedThreadRef | null) => {
      const current = world.working.find((row) => row.threadId === ref?.threadId);
      return current && ref
        ? {
            title: current.title,
            createdAt: new Date(current.createdAtMs).toISOString(),
            leadId: "lead",
            leadEnvironmentId: ref.environmentId,
          }
        : null;
    },
    useWorkingSubagents: () => world.working.filter((row) => !world.finished.has(row.threadId)),
  };
});
vi.mock("../../state/shell", async (load) => {
  const { Atom } = await import("effect/reactivity");
  const original = await load<typeof import("../../state/shell")>();
  const live = Atom.make({
    status: "live",
    removedAt: world.removed,
    deletedIds: world.deleted,
    snapshot: { _tag: "Some", value: { idleAppOwnedSubagentsOmitted: true, threads: [] } },
  });
  const off = Atom.make({ status: "empty", removedAt: new Map(), snapshot: { _tag: "None" } });
  return {
    ...original,
    environmentShell: {
      ...original.environmentShell,
      stateValueAtom: (environmentId: string) => (world.away.has(environmentId) ? off : live),
    },
  };
});
vi.mock("../../state/presentation", async (load) => ({
  ...(await load<typeof import("../../state/presentation")>()),
  useConnectionIssue: () => null,
  useEnvironmentPresentation: (environmentId: string | null) => ({
    isReady: true,
    presentation:
      environmentId === null
        ? null
        : {
            entry: {
              enabled: true,
              target: { _tag: "RelayConnectionTarget", environmentId, label: "The other computer" },
            },
            connection: { phase: "offline", error: null, traceId: null },
          },
  }),
}));

import { useSplitChatStore } from "../../splitChatStore";
import { planResultAdvance, resultWalkState } from "../../subagentResults";
import { resolveThreadRouteRef } from "../../threadRoutes";
import { SidebarProvider } from "../ui/sidebar";
import { SplitChatSurface } from "./SplitChatSurface";

const here = EnvironmentId.make("desk");
const ref = (threadId: string, environmentId = here): ScopedThreadRef => ({
  environmentId,
  threadId: ThreadId.make(threadId),
});

const rootRoute = createRootRoute({ component: Outlet });
const makeRouter = () =>
  createRouter({
    routeTree: rootRoute.addChildren([
      createRoute({
        getParentRoute: () => rootRoute,
        path: "/",
        component: () => <p>What should we work on?</p>,
      }),
      createRoute({
        getParentRoute: () => rootRoute,
        path: "/$environmentId/$threadId",
        component: function Chat() {
          const threadRef = useParams({ strict: false, select: resolveThreadRouteRef })!;
          return (
            <SidebarProvider>
              <SplitChatSurface target={{ kind: "server", threadRef }} />
            </SidebarProvider>
          );
        },
      }),
    ]),
    history: createMemoryHistory({ initialEntries: ["/desk/lead"] }),
  });

let chatRouter: ReturnType<typeof makeRouter>;
let root: Root;
let host: HTMLDivElement;

const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 20))));
const openResult = async (threadRef: ScopedThreadRef, results: ReadonlyArray<ScopedThreadRef>) => {
  await act(() =>
    chatRouter.navigate({
      to: "/$environmentId/$threadId",
      params: threadRef,
      state: { subagentResults: results },
    } as never),
  );
  await settle();
};
const steps = () => {
  const shown = [...host.querySelectorAll<HTMLElement>("[data-subagent-steps]")].filter(
    (node) => node.closest("[style*='display: none']") === null,
  );
  return shown.at(-1) ?? null;
};
const place = () =>
  [...(steps()?.querySelectorAll("span") ?? [])]
    .map((node) => node.textContent)
    .find((text) => /^\d+ of \d+$/.test(text ?? ""));
const clickNext = async (detail = 1) => {
  const next = steps()?.querySelector<HTMLButtonElement>('button[aria-label^="Next"]');
  expect(next).toBeTruthy();
  await act(async () => {
    next!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail }));
  });
  await settle();
};

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("min-width"),
    media: query,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1400);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(900);
  world.away.clear();
  world.archived.clear();
  world.deleted.clear();
  world.removed.clear();
  world.working = [];
  world.finished.clear();
  world.shells.clear();
  for (const id of ["lead", "a", "b", "c", "d"])
    world.shells.set(id, { ...makeThreadFixture(), id: ThreadId.make(id), environmentId: here });
  useSplitChatStore.getState().close();
  chatRouter = makeRouter();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(<RouterProvider router={chatRouter as never} />));
  await settle();
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("opens the next report in order", async () => {
  await openResult(ref("a"), [ref("a"), ref("b"), ref("c")]);
  expect(place()).toBe("1 of 3");
  await clickNext();
  expect(place()).toBe("2 of 3");
  expect(host.textContent).toContain("Report of b");
});

it("counts every click on Next, also quick ones", async () => {
  // A browser numbers clicks that follow within its double-click time (half a second) 1, 2, 3 …
  // Here each comes only after the next result is on screen, and still does nothing.
  await openResult(ref("a"), [ref("a"), ref("b"), ref("c"), ref("d")]);
  await clickNext(1);
  await clickNext(2);
  await clickNext(3);
  expect(place()).toBe("4 of 4");
});

it("counts two steps even before the first one has painted", async () => {
  await openResult(ref("a"), [ref("a"), ref("b"), ref("c"), ref("d")]);
  const next = steps()!.querySelector<HTMLButtonElement>('button[aria-label^="Next"]')!;
  await act(async () => {
    next.click();
    next.click();
  });
  await settle();
  expect(place()).toBe("3 of 4");
});

it("lets a finished chat step to the next worker without counting itself as working", async () => {
  world.working = ["a", "b", "c"].map((id, i) => ({
    ...ref(id),
    title: id,
    createdAtMs: i * 1000,
  }));
  world.finished.add("b");
  await openResult(ref("b"), []);
  expect(steps()?.textContent).toContain("2 working");
  expect(steps()?.textContent).not.toContain("of");
  await clickNext();
  expect(steps()?.textContent).toContain("2 of 2 working");
  expect(host.textContent).toContain("Report of c");
});

it("counts two quick steps through working subagents too", async () => {
  world.working = ["a", "b", "c"].map((id, i) => ({
    ...ref(id),
    title: id,
    createdAtMs: i * 1000,
  }));
  await openResult(ref("a"), []);
  expect(steps()?.textContent).toContain("1 of 3 working");
  const next = steps()!.querySelector<HTMLButtonElement>('button[aria-label^="Next working"]')!;
  await act(async () => {
    next.click();
    next.click();
  });
  await settle();
  expect(steps()?.textContent).toContain("3 of 3 working");
  expect(host.textContent).toContain("Report of c");
});

function deleteResult(id: string) {
  world.shells.delete(id);
  world.removed.set(ThreadId.make(id), 5);
  world.deleted.add(ThreadId.make(id));
}

it.each(["just archived", "after reconnect"])(
  "keeps an archived result in the walk (%s)",
  async (when) => {
    const archived = {
      ...makeThreadFixture(),
      ...ref("b"),
      archivedAt: "2026-01-01T00:00:00.000Z",
    };
    world.archived.set("b", archived);
    world.shells.delete("b");
    if (when === "just archived") world.removed.set(ThreadId.make("b"), 5);
    await openResult(ref("a"), [ref("a"), ref("b"), ref("c")]);
    await clickNext();
    expect(place()).toBe("2 of 3");
    expect(host.textContent).toContain("Report of b");
    await clickNext();
    expect(place()).toBe("3 of 3");
  },
);

it("goes on after a result whose chat was deleted", async () => {
  deleteResult("b");
  await openResult(ref("a"), [ref("a"), ref("b"), ref("c")]);
  await clickNext();
  expect(host.textContent).not.toContain("What should we work on?");
  expect(host.textContent).toContain("Report of c");
  expect(place()).toBe("2 of 2");
});

it.each([false, true])(
  "leaves a way on if an opened result disappears (own window %s)",
  async (own) => {
    if (own) vi.stubGlobal("desktopBridge", { chatWindow: {} });
    deleteResult("b");
    await openResult(ref("b"), [ref("a"), ref("b"), ref("c")]);
    expect(host.textContent).toContain("This chat was deleted.");
    expect(place()).toBe("2 of 3");
    await clickNext();
    expect(host.textContent).toContain("Report of c");
    expect(place()).toBe("2 of 2");
    const previous = steps()!.querySelector<HTMLButtonElement>('button[aria-label^="Previous"]')!;
    await act(async () => previous.click());
    await settle();
    expect(host.textContent).toContain("Report of a");
  },
);

it("keeps the last remaining result separate from active subagents and protects its draft", async () => {
  world.working = ["c", "d"].map((id, i) => ({ ...ref(id), title: id, createdAtMs: i * 1000 }));
  deleteResult("b");
  await openResult(ref("b"), [ref("b"), ref("c")]);
  await clickNext(0);
  expect(place()).toBe("1 of 1");
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Next result");
  expect(document.activeElement?.getAttribute("aria-disabled")).toBe("true");
  await clickNext(0);
  expect(chatRouter.state.location.pathname).toBe("/desk/c");
});

it("explains why the arrows stop when every other result is gone", async () => {
  deleteResult("b");
  deleteResult("c");
  await openResult(ref("a"), [ref("a"), ref("b"), ref("c")]);
  await clickNext(0);
  expect(place()).toBe("1 of 1");
  expect(chatRouter.state.location.pathname).toBe("/desk/a");
  expect(document.activeElement?.getAttribute("aria-disabled")).toBe("true");
});

it("does not redirect Back from a deleted result to a new chat", async () => {
  await openResult(ref("lead"), []);
  deleteResult("b");
  await openResult(ref("b"), [ref("a"), ref("b"), ref("c")]);
  expect(host.textContent).toContain("This chat was deleted.");
  await act(async () => chatRouter.history.back());
  await settle();
  expect(host.textContent).toContain("Report of lead");
});

it("goes on after a result on a computer that is away", async () => {
  const away = EnvironmentId.make("tower");
  world.away.add(away);
  await openResult(ref("a"), [ref("a"), ref("b2", away), ref("c")]);
  await clickNext();
  // The unavailable computer still has its place in the list.
  expect(host.textContent).toContain("This chat opens when");
  expect(place()).toBe("2 of 3");
  await clickNext();
  expect(place()).toBe("3 of 3");
  expect(host.textContent).toContain("Report of c");
});

it("keeps the walk when the other half of a split view is touched", async () => {
  await openResult(ref("a"), [ref("a"), ref("b"), ref("c")]);
  await act(async () => useSplitChatStore.getState().openBeside(ref("a"), ref("lead")));
  await settle();
  expect(place()).toBe("1 of 3");
  const pane = (id: string) => host.querySelector(`[data-chat="${id}"] p`)!;
  for (const id of ["lead", "a"]) {
    await act(async () => {
      pane(id).dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    });
    await settle();
    expect(chatRouter.state.location.pathname).toBe(`/desk/${id}`);
  }
  expect(place()).toBe("1 of 3");
  await clickNext();
  expect(place()).toBe("2 of 3");
  expect(host.querySelectorAll("[data-split-pane]")).toHaveLength(2);
  expect(host.querySelector('[data-split-pane="desk:lead"]')).toBeTruthy();
  expect(host.querySelector('[data-split-pane="desk:b"]')).toBeTruthy();
});

it("does not put the same walk on another result opened beside this one", async () => {
  await openResult(ref("a"), [ref("a"), ref("b"), ref("c")]);
  await act(async () => useSplitChatStore.getState().openBeside(ref("a"), ref("c")));
  await settle();
  expect(host.querySelector('[data-chat="c"] [data-subagent-steps]')).toBeNull();
});

it("leaves the keyboard on Next after a step made with Enter", async () => {
  // In the app ChatView moves the cursor to the next chat's message box (its effect on the chat's
  // id), so a second Enter does not go on: it sends the unsent draft that waits there.
  await openResult(ref("a"), [ref("a"), ref("b"), ref("c")]);
  const next = () => steps()!.querySelector<HTMLButtonElement>('button[aria-label^="Next"]');
  next()!.focus();
  expect(document.activeElement).toBe(next());
  await clickNext(0);
  expect(place()).toBe("2 of 3");
  expect(document.activeElement).toBe(next());
});

it("keeps focus for repeated steps in either direction", async () => {
  await openResult(ref("a"), [ref("a"), ref("b"), ref("c")]);
  const previous = () =>
    steps()!.querySelector<HTMLButtonElement>('button[aria-label^="Previous"]')!;
  for (const position of ["3 of 3", "2 of 3"]) {
    await act(async () => previous().click());
    await settle();
    expect(place()).toBe(position);
    expect(document.activeElement).toBe(previous());
  }
  await clickNext(0);
  expect(place()).toBe("3 of 3");
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Next result");
});

it.each(["settle", "archive", "delete"] as const)(
  "goes back to where the results were opened after the last one (%s)",
  async (action) => {
    await openResult(ref("a"), []);
    await openResult(ref("lead"), []);
    const origin = chatRouter.state.location.state.__TSR_key;
    await act(() =>
      chatRouter.navigate({
        to: "/$environmentId/$threadId",
        params: ref("b"),
        state: resultWalkState(ref("b"), [ref("a"), ref("b")], ref("lead")),
      } as never),
    );
    await settle();
    expect(place()).toBe("2 of 2");
    const advance = planResultAdvance(chatRouter as never, ref("b"), action)!;
    await act(async () => void (await advance()));
    await settle();
    // The report was opened in the lead's chat, not on its Team page.
    expect(chatRouter.state.location.pathname).toBe("/desk/lead");
    expect(chatRouter.state.location.state.__TSR_key).toBe(origin);
    await act(async () => chatRouter.history.back());
    await settle();
    expect(chatRouter.state.location.pathname).toBe("/desk/a");
  },
);
