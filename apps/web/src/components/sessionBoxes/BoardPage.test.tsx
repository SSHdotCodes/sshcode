// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vite-plus/test";

import { Route } from "../../routes/_chat.board";

const state = vi.hoisted(() => ({
  loaded: false,
  live: true,
  privacy: false,
  threads: [] as unknown[],
  studioPhase: "connected",
  studioChecking: false,
}));

vi.mock("../../state/shell", () => ({ allReachableShellsLiveAtom: "live" }));
vi.mock("@effect/atom-react", async (original) => {
  const actual = await original<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: unknown) =>
      atom === "live" ? state.live : actual.useAtomValue(atom as never),
  };
});

vi.mock("../../state/entities", () => ({
  useAllEnvironmentShellsBootstrapped: () => state.loaded,
  useServerConfigs: () =>
    new Map([
      [
        "mac",
        {
          environment: { capabilities: { threadSnooze: true, threadSettlement: true } },
          providers: [],
        },
      ],
    ]),
  useThreadShells: () => state.threads,
}));
vi.mock("../../state/environments", () => ({
  usePrimaryEnvironmentId: () => "mac",
  useEnvironments: () => ({
    environments: [
      { environmentId: "mac", label: "Mac", connection: { phase: "connected" } },
      {
        environmentId: "studio",
        label: "Studio",
        connection: {
          phase: state.studioPhase,
          checking: state.studioChecking || undefined,
        },
      },
    ],
  }),
}));
vi.mock("../workflows/WorkflowRunChatsTracker", () => ({
  useHiddenWorkflowChatKeys: () => new Set(),
  withoutWorkflowRunChats: (threads: unknown) => threads,
}));
vi.mock("../../hooks/usePrivacyMode", async () => {
  const { privacyLabel } = await import("@t3tools/client-runtime/privacy");
  return {
    usePrivacyMode: () => state.privacy,
    usePrivacyLabel: () => (kind: Parameters<typeof privacyLabel>[1], id: string, label: string) =>
      privacyLabel(state.privacy, kind, id, label),
  };
});
vi.mock("../../hooks/useSettings", () => ({ useClientSettings: () => false }));
vi.mock("../chat/NewChatDashboard", () => ({ NewChatBackdrop: () => null }));
vi.mock("../WorkspacePageHeader", () => ({
  WorkspacePageHeader: (props: { children: ReactNode }) => <header>{props.children}</header>,
}));
vi.mock("../ui/sidebar", () => ({
  SidebarInset: (props: { children: ReactNode }) => <main>{props.children}</main>,
}));

let root: Root;
let container: HTMLDivElement;
const render = () => {
  const BoardPage = Route.options.component!;
  return act(async () => root.render(<BoardPage key={JSON.stringify(state)} />));
};

// The route splits its page into a chunk of its own, which is slow to build the first time.
beforeAll(async () => {
  await (Route.options.component as { preload?: () => Promise<unknown> }).preload?.();
}, 120_000);
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.assign(state, {
    loaded: true,
    live: true,
    privacy: false,
    threads: [],
    studioPhase: "connected",
    studioChecking: false,
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("says that there are no chats only once every computer's chats have arrived", async () => {
  state.loaded = false;
  await render();
  expect(container.textContent).not.toContain("No chats yet");

  state.loaded = true;
  await render();
  expect(container.textContent).toContain("No chats yet");
});

const thread = (id: string, fields: Record<string, unknown>) => ({
  environmentId: "mac",
  id,
  title: id,
  projectId: "project",
  status: "completed",
  createdAt: "2026-12-24T10:00:00.000Z",
  updatedAt: "2026-12-24T10:00:00.000Z",
  modelSelection: { instanceId: "codex", model: "gpt" },
  lineage: { rootThreadId: id, relationshipToParent: null, parentThreadId: null },
  runtime: null,
  source: {},
  latestRun: null,
  pinnedAt: null,
  archivedAt: null,
  ...fields,
});

it("waits for the computers that are about to answer, but not for a slow one", async () => {
  vi.useFakeTimers();
  try {
    state.live = false;
    state.threads = [thread("from the other computer", {})];
    await render();
    expect(container.querySelectorAll("section")).toHaveLength(0);
    expect(container.textContent).not.toContain("0 working");
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(container.querySelectorAll("section")).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

it("says that every chat is snoozed instead of that there is none", async () => {
  const snoozed = {
    snoozedUntil: "2100-01-01T00:00:00.000Z",
    snoozedAt: "2026-12-24T10:00:00.000Z",
  };
  state.threads = [thread("later", snoozed)];
  await render();
  expect(container.textContent).toContain("All chats are snoozed");
  expect(container.textContent).not.toContain("No chats yet");
});

it("counts one chat that needs you as one", async () => {
  state.threads = [thread("one", { hasPendingApprovals: true })];
  await render();
  expect(container.querySelector("header")!.textContent).toContain("1 needs you · 0 working");
});

it("rests the pulse and paint of cards outside the scrollport and resumes them on return", async () => {
  const report = new Map<Element, (visible: boolean) => void>();
  vi.stubGlobal("matchMedia", () => Object.assign(new EventTarget(), { matches: false }));
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(private notify: (entries: object[], observer: object) => void) {}
      observe(target: Element) {
        report.set(target, (isIntersecting) => this.notify([{ target, isIntersecting }], this));
      }
      unobserve(target: Element) {
        report.delete(target);
      }
      disconnect() {}
    },
  );
  state.threads = [
    thread("working", { runtime: { status: "running", activeRunId: "run" } }),
    thread("asks", { hasPendingUserInput: true }),
  ];
  await render();
  for (const tone of ["working", "asking"]) {
    const box = container.querySelector<HTMLElement>(`.session-box[data-tone="${tone}"]`)!;
    const motion = () => box.style.getPropertyValue("--visible-animation-state");
    expect(motion()).toBe("paused");
    report.get(box)!(true);
    expect(motion()).toBe("running");
    report.get(box)!(false);
    expect(motion()).toBe("paused");
    expect(box.hasAttribute("data-box-offscreen")).toBe(true);
    report.get(box)!(true);
    expect(motion()).toBe("running");
    expect(box.hasAttribute("data-box-offscreen")).toBe(false);
  }
});

it("says that a computer is being checked in place of the work its chats showed last", async () => {
  const runtime = { status: "running", activeRunId: "run" };
  state.threads = [
    thread("here", { runtime }),
    thread("there", { environmentId: "studio", runtime }),
  ];
  state.studioChecking = true;
  await render();
  expect(container.textContent).toContain("1 working");
  expect(container.textContent).toContain("Working1 · Checking connection…1");
  const cards = [...container.querySelectorAll("li")].map((card) => card.textContent);
  expect(cards[0]).not.toContain("Checking connection…");
  expect(cards[1]).toMatch(/there.*Checking connection…/);
});

it("says that a computer is away in place of the work its chats showed last", async () => {
  const runtime = { status: "running", activeRunId: "run" };
  const away = { environmentId: "studio", runtime };
  state.threads = [
    thread("here", { runtime }),
    thread("there", away),
    thread("asks", { ...away, hasPendingUserInput: true }),
  ];
  const page = () => container.textContent;
  await render();
  expect(page()).toContain("1 needs you · 2 working");
  expect(page()).toContain("Working2");

  state.studioPhase = "reconnecting";
  await render();
  expect(page()).toContain("1 needs you · 1 working");
  // It stays where it was: a short break of the line moves no cards.
  expect(page()).toContain("Working1 · Reconnecting1");
  const cards = [...container.querySelectorAll("li")].map((card) => card.textContent);
  expect(cards[0]).toContain("Question");
  expect(cards[1]).not.toContain("Reconnecting");
  expect(cards[2]).toMatch(/there.*Reconnecting/);
});

it("keeps both computers' cards in order through a check, outage and return", async () => {
  const runtime = { status: "running", activeRunId: "run" };
  const now = Date.now();
  const away = { environmentId: "studio", runtime };
  state.threads = [
    thread("Alpha", { runtime, updatedAt: new Date(now).toISOString() }),
    thread("Bravo", { ...away, updatedAt: new Date(now - 60_000).toISOString() }),
    thread("Charlie", { ...away, hasPendingUserInput: true }),
  ];
  for (const phase of ["connected", "checking", "reconnecting", "offline", "connected"]) {
    state.studioChecking = phase === "checking";
    state.studioPhase = state.studioChecking ? "connected" : phase;
    await render();
    const cards = [...container.querySelectorAll("li")].map((card) => card.textContent);
    expect(cards, phase).toEqual([
      expect.stringContaining("Charlie"),
      expect.stringContaining("Alpha"),
      expect.stringContaining("Bravo"),
    ]);
  }
});

it("names a chat by its stand-in everywhere while names are hidden", async () => {
  state.threads = [thread("chat-1", { title: "Buy the secret island" })];
  await render();
  expect(container.innerHTML).toContain("Buy the secret island");

  state.privacy = true;
  await render();
  const box = container.querySelector("li button")!;
  expect(container.innerHTML).not.toContain("secret island");
  expect(box.getAttribute("aria-label")).toMatch(/^Chat \w+$/);
  expect(box.textContent).toContain(box.getAttribute("aria-label"));
});

it("keeps the activity without repeating private names from a stage or request", async () => {
  state.threads = [
    thread("progress", {
      runtime: { status: "running" },
      updatedAt: new Date().toISOString(),
      source: {
        latestRequest: "Build a map of the island",
        liveProgress: { stages: [{ title: "Map the island", status: "active" }] },
      },
    }),
  ];
  await render();
  expect(container.textContent).toContain("Map the island");
  expect(container.textContent).toContain("Build a map of the island");
  state.privacy = true;
  await render();
  expect(container.innerHTML).not.toContain("island");
  expect(container.textContent).toContain("Thinking");
});

it("shows a request from beyond Show more while the mouse is on the Board", async () => {
  const Board = Route.options.component!;
  const update = () => act(async () => root.render(<Board />));
  const settled = Array.from({ length: 25 }, (_, index) =>
    thread("Quiet " + index, { settledOverride: "settled" }),
  );
  state.threads = settled;
  await update();
  const cards = () => Array.from(container.querySelectorAll("li button"), (el) => el.ariaLabel);
  expect(cards()).toHaveLength(24);
  const hidden = settled.find((item) => !cards().includes(item.id))!;
  const card = container.querySelector("li button")!;
  await act(async () => {
    card.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
  });
  state.threads = settled.map((item) =>
    item === hidden ? { ...item, hasPendingUserInput: true } : item,
  );
  await update();
  expect(container.querySelector("header")!.textContent).toContain("1 needs you");
  expect(cards()).toContain(hidden.id);
});

it("holds a newly arrived card once the mouse reaches it", async () => {
  const Board = Route.options.component!;
  const update = () => act(async () => root.render(<Board />));
  const first = thread("First", {});
  const hover = (name: string) =>
    act(async () => {
      container
        .querySelector('button[aria-label="' + name + '"]')!
        .dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
    });
  state.threads = [first];
  await update();
  await hover("First");
  state.threads = [first, thread("Second", { runtime: { status: "running" } })];
  await update();
  await hover("Second");
  const card = container.querySelector('button[aria-label="Second"]')!;
  state.threads = [first, thread("Second", {})];
  await update();
  expect(container.querySelector("li button")).toBe(card);
});

it.each(["pointer leaves", "window blurs"])(
  "keeps the card under the mouse as work ends until the %s",
  async (release) => {
    const Board = Route.options.component!;
    const update = () => act(async () => root.render(<Board />));
    const reading = thread("Reading", {});
    const busy = thread("Job", { runtime: { status: "running" } });
    state.threads = [reading, busy];
    await update();
    const card = container.querySelector<HTMLButtonElement>('button[aria-label="Reading"]')!;
    const order = () => Array.from(container.querySelectorAll("li button"), (el) => el.ariaLabel);
    expect(order()).toEqual(["Job", "Reading"]);
    await act(async () => {
      card.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
    });
    state.threads = [reading, thread("Job", { title: "Finished" })];
    await update();
    expect(container.querySelector("header")!.textContent).toContain("0 working");
    expect(Array.from(container.querySelectorAll("h2"), (heading) => heading.textContent)).toEqual([
      "Finished1",
      "Recent1",
    ]);
    expect(order()).toEqual(["Finished", "Reading"]);
    await act(async () => {
      if (release === "window blurs") window.dispatchEvent(new Event("blur"));
      else
        card.dispatchEvent(
          new PointerEvent("pointerout", {
            bubbles: true,
            pointerType: "mouse",
            relatedTarget: document.body,
          }),
        );
    });
    expect(container.querySelectorAll("section")).toHaveLength(1);
  },
);

it("counts each held card by its current state and leaves it in place", async () => {
  const Board = Route.options.component!;
  const update = () => act(async () => root.render(<Board />));
  const busy = (id: string) => thread(id, { runtime: { status: "running" } });
  state.threads = [busy("A"), busy("B"), busy("C")];
  await update();
  const card = container.querySelector<HTMLButtonElement>('button[aria-label="B"]')!;
  await act(async () => {
    card.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
  });
  state.threads = [busy("A"), thread("B", {}), thread("C", { hasPendingApprovals: true })];
  await update();
  expect(container.querySelectorAll("section")).toHaveLength(1);
  expect(container.querySelector("h2")?.textContent).toBe("Needs you1 · Working1 · Finished1");
  expect(card.isConnected).toBe(true);
  expect(card.textContent).toContain("Finished");
  state.threads = [busy("A"), busy("B"), busy("C")];
  await update();
  expect(container.querySelector("h2")?.textContent).toBe("Working3");
  expect(card.textContent).not.toContain("Finished");
});
