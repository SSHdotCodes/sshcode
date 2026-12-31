// @vitest-environment jsdom

import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, RuntimeRequestId, ThreadId, type NeedsYouItem } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Cause from "effect/Cause";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { AsyncResult } from "effect/reactivity";
import { afterEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  hidden: false,
  connected: [] as ReadonlyArray<string>,
  shellsLoaded: false,
  answered: false,
  shells: [] as ReadonlyArray<EnvironmentThreadShell>,
  configs: new Map<string, unknown>(),
  navigate: vi.fn(),
  notify: vi.fn(),
  reply: vi.fn(),
  items: undefined as ReadonlyArray<NeedsYouItem> | undefined,
  sent: [] as Array<string>,
  refreshes: 0,
}));

vi.mock("../../hooks/usePrivacyMode", async (original) => ({
  ...(await original<typeof import("../../hooks/usePrivacyMode")>()),
  usePrivacyMode: () => state.hidden,
}));
vi.mock("../ui/toast", () => ({ toastManager: { add: state.notify } }));
vi.mock("@effect/atom-react", async (original) => ({
  ...(await original<typeof import("@effect/atom-react")>()),
  useAtomValue: () => AsyncResult.initial(),
}));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useNavigate: () => state.navigate,
}));
vi.mock("../../state/entities", async (original) => ({
  ...(await original<typeof import("../../state/entities")>()),
  useEnvironmentShellLoaded: () => state.shellsLoaded,
  useServerConfigs: () => state.configs,
  useThreadShells: () => state.shells,
}));
vi.mock("../../state/environments", async (original) => ({
  ...(await original<typeof import("../../state/environments")>()),
  useConnectedEnvironmentIds: () => state.connected,
  useEnvironment: () => undefined,
}));
vi.mock("../../state/query", async (original) => ({
  ...(await original<typeof import("../../state/query")>()),
  useEnvironmentQuery: () => ({
    data: state.items === undefined ? undefined : { items: state.items },
    error: null,
    isSuccess: state.answered,
    refresh: () => {
      state.refreshes += 1;
    },
  }),
}));
vi.mock("../../state/session", async (original) => ({
  ...(await original<typeof import("../../state/session")>()),
  useEnvironmentScope: (id: string) => id !== "read-only",
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => async (command: { input: { action?: string } }) => {
    if (!command.input.action?.endsWith("-held")) return undefined;
    state.sent.push(command.input.action);
    return AsyncResult.success({ held: [{ heldId: "first" }] });
  },
}));
vi.mock("../../state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => async (command: { input: { requestId?: string } }) => {
    state.sent.push(command.input.requestId ?? "");
    return state.reply() ?? AsyncResult.success(undefined);
  },
}));
vi.mock("../OutsideAgentPrompt", () => ({
  OutsideAgentPromptDialog: () => null,
  useOutsideAgents: () => ({ pending: [] }),
}));

import { NeedsYouList } from "./NeedsYouList";

afterEach(() => vi.unstubAllGlobals());

it("counts as ready only once a connected computer has answered for its loaded chats", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  let ready: boolean | null = null;
  const onRowsChange = (_rows: unknown, next: boolean) => {
    ready = next;
  };
  const render = (next: Partial<typeof state>) => {
    Object.assign(state, next);
    // A new `stuckRows` array renders the list again with the changed state.
    return act(async () =>
      root.render(<NeedsYouList onRowsChange={onRowsChange} stuckRows={[]} />),
    );
  };
  try {
    await render({});
    expect(ready).toBe(false);
    await render({ connected: [EnvironmentId.make("here")], answered: true });
    expect(ready).toBe(false);
    await render({ shellsLoaded: true, shells: [] });
    expect(ready).toBe(true);
  } finally {
    await act(async () => root.unmount());
  }
});

const question = (id: string): NeedsYouItem => ({
  kind: "question",
  id,
  threadId: ThreadId.make(`chat-${id}`),
  at: DateTime.nowUnsafe(),
  requestId: RuntimeRequestId.make(id),
  responseCapability: "live",
  questions: [
    {
      id: "q",
      header: "",
      question: `Ship ${id}?`,
      options: [
        { label: "Yes", description: "" },
        { label: "No", description: "" },
      ],
    },
  ],
});

const twoQuestions = () => ({
  connected: [EnvironmentId.make("here")],
  shellsLoaded: true,
  answered: true,
  items: [question("one"), question("two")],
  shells: ["one", "two"].map((id) => ({
    id: `chat-${id}`,
    environmentId: "here",
    title: `Chat ${id}`,
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt" },
    latestRun: null,
    runtime: null,
    archivedAt: null,
    deletedAt: null,
    snoozedUntil: null,
    lineage: { rootThreadId: `chat-${id}`, parentThreadId: null, relationshipToParent: null },
    source: {},
  })) as unknown as ReadonlyArray<EnvironmentThreadShell>,
  sent: [],
});

it("explains an otherwise blank Overview when screen recording privacy hides requests", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.assign(state, twoQuestions());
  const host = document.createElement("div");
  const root = createRoot(host);
  const show = (hidden: boolean, workingCount = 0) => {
    state.hidden = hidden;
    return act(async () =>
      root.render(
        <NeedsYouList onRowsChange={() => {}} workingCount={workingCount} stuckRows={[]} />,
      ),
    );
  };
  try {
    await show(true);
    expect(host.textContent).toContain("Screen recording privacy");
    expect(host.textContent).not.toContain("Chat one");
    expect(host.querySelector("button")).toBeNull();
    await show(true, 1);
    expect(host.textContent).not.toContain("Screen recording privacy");
    await show(false);
    expect(host.textContent).toContain("Chat one");
    expect(host.textContent).toContain("Yes");
    expect(host.textContent).not.toContain("Screen recording privacy");
  } finally {
    state.hidden = false;
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("keeps the usage limit retry unavailable on a read-only computer", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const base = twoQuestions();
  const computer = EnvironmentId.make("read-only");
  const stopped = {
    ...base.shells[0]!,
    environmentId: computer,
    runtime: { status: "failed", lastErrorClass: "usage_limit", activeRunId: null },
    latestRun: { status: "failed", runId: "run", completedAt: new Date().toISOString() },
  };
  Object.assign(state, base, { connected: [computer], items: [], shells: [stopped] });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<NeedsYouList onRowsChange={() => {}} stuckRows={[]} />));
    const retry = [...host.querySelectorAll("button")].find((b) => b.textContent === "Try again")!;
    expect(retry).toBeDefined();
    expect(retry.disabled).toBe(true);
    await act(async () => retry.click());
    expect(state.sent).toEqual([]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("answers only the clicked request when the click is a double click", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.assign(state, twoQuestions());
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const onRowsChange = () => undefined;
  const clickYes = (detail: number) =>
    act(async () => {
      const yes = [...container.querySelectorAll("button")].find((b) => b.textContent === "Yes");
      yes?.dispatchEvent(new MouseEvent("click", { bubbles: true, detail }));
    });
  try {
    await act(async () => root.render(<NeedsYouList onRowsChange={onRowsChange} stuckRows={[]} />));
    expect(container.querySelectorAll("li")).toHaveLength(2);
    await clickYes(1);
    expect(container.querySelectorAll("li")).toHaveLength(1);
    await clickYes(2);
    expect(state.sent).toHaveLength(1);
    await clickYes(1);
    expect(state.sent).toHaveLength(2);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("warns about a competing answer after the question disappears from Overview", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.assign(state, twoQuestions());
  let finish!: (value: unknown) => void;
  state.reply.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const container = document.createElement("div");
  const root = createRoot(container);
  const show = () =>
    act(async () => root.render(<NeedsYouList onRowsChange={() => {}} stuckRows={[]} />));
  try {
    await show();
    await act(async () =>
      [...container.querySelectorAll("button")].find((b) => b.textContent === "Yes")!.click(),
    );
    state.items = [];
    await show();
    expect(container.querySelectorAll("li")).toHaveLength(0);
    await act(async () =>
      finish(AsyncResult.failure(Cause.fail(new Error("This was already answered.")))),
    );
    expect(state.notify).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        title: "This was already answered.",
        description: "Your answer wasn't sent.",
      }),
    );
  } finally {
    await act(async () => root.unmount());
  }
});

it.each(["touch", "mouse"])(
  "retires a request answered elsewhere under a %s pointer",
  async (pointerType) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    Object.assign(state, twoQuestions());
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    const show = () =>
      act(async () => root.render(<NeedsYouList onRowsChange={() => undefined} stuckRows={[]} />));
    try {
      await show();
      const row = container.querySelector("li")!;
      row.getBoundingClientRect = () => new DOMRect(0, 0, 360, 103);
      await act(async () => {
        row.dispatchEvent(
          Object.assign(
            new MouseEvent("pointerover", { bubbles: true, relatedTarget: document.body }),
            { pointerType },
          ),
        );
      });
      state.items = [];
      await show();
      if (pointerType === "touch") {
        // A finger that has left the screen has no hover to hold.
        expect(container.querySelector("ul")).toBeNull();
      } else {
        // Preserve the space without mounting the old buttons again.
        expect(container.querySelector("ul button")).toBeNull();
        expect(container.querySelector("li")?.style.height).toBe("103px");
        await act(async () => window.dispatchEvent(new Event("blur")));
        expect(container.querySelector("ul")).toBeNull();
      }
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  },
);

it("keeps an answer under the pointer as requests arrive and others are answered", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const base = twoQuestions();
  const ids = ["one", "two", "three", "four"];
  const now = Date.now();
  const questions = ids.map((id, i) => ({
    ...question(id),
    at: DateTime.makeUnsafe(now - (5 - i) * 60000),
  }));
  Object.assign(state, base, {
    shells: ids.map((id) => ({ ...base.shells[0], id: "chat-" + id, title: id })),
  });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const show = (items: typeof questions) => {
    state.items = items;
    return act(async () =>
      root.render(<NeedsYouList onRowsChange={() => undefined} stuckRows={[]} />),
    );
  };
  const hover = (type: string, relatedTarget: Element = document.body) =>
    act(async () => {
      container
        .querySelector("ul")!
        .dispatchEvent(new MouseEvent(type, { bubbles: true, relatedTarget }));
    });
  // A row that is gone but still holds its place has nothing to press or read out.
  const order = () =>
    [...container.querySelectorAll("section > div > ul > li")].map((el) =>
      el.querySelector("[inert]") ? "gone" : ids.find((id) => el.textContent?.startsWith(id)),
    );
  try {
    await show(questions.slice(0, 2));
    expect(order()).toEqual(["two", "one"]);
    await hover("pointerover");
    await show(questions.slice(0, 3));
    await show(questions);
    expect(order()).toEqual(["two", "one", "three", "four"]);
    await act(async () =>
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "Yes")!
        .click(),
    );
    expect(state.sent).toEqual(["two"]);
    // Chrome: the row under the pointer is gone, so the pointer comes in once more.
    await hover("pointerover", document.createElement("div"));
    // The next answer must not slide under the pointer that gave this one.
    expect(order()).toEqual(["gone", "one", "three", "four"]);
    expect(container.textContent).toContain("Done");
    // Answered on the phone meanwhile.
    await show(questions.slice(0, 3));
    expect(order()).toEqual(["gone", "one", "three", "gone"]);
    await show(questions);
    await hover("pointerout");
    expect(order()).toEqual(["four", "three", "one"]);
    await hover("pointerover");
    await show([]);
    expect(order()).toEqual(["gone", "gone", "gone"]);
    await hover("pointerout");
    expect(container.textContent).not.toContain("Needs you");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("jumps to results or opens earlier stops and counts only the requests still on screen", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => callback(0));
  const base = twoQuestions();
  Object.assign(state, base);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <NeedsYouList
          onRowsChange={() => undefined}
          workingCount={40}
          finishedCount={12}
          stuckRows={[<li key="stopped">Build stopped</li>]}
        >
          <h2 tabIndex={-1} data-overview-jump="finished">
            Recently finished
          </h2>
        </NeedsYouList>,
      ),
    );
    const jump = (name: string) =>
      [...container.querySelectorAll<HTMLButtonElement>("nav button")].find((b) =>
        b.textContent!.startsWith(name),
      );
    expect(jump("Needs you")?.textContent).toMatch(/2$/);
    expect(jump("In progress")?.textContent).toMatch(/40$/);
    expect(jump("Finished")?.textContent).toMatch(/12$/);
    const finished = container.querySelector<HTMLElement>('[data-overview-jump="finished"]')!;
    finished.scrollIntoView = vi.fn();
    await act(async () => jump("Finished")!.click());
    expect(document.activeElement).toBe(finished);
    expect(finished.scrollIntoView).toHaveBeenCalledOnce();
    expect(container.textContent).not.toContain("Build stopped");
    container.querySelector<HTMLElement>('[data-overview-jump="earlier"]')!.scrollIntoView =
      vi.fn();
    await act(async () => jump("Earlier")!.click());
    expect(container.textContent).toContain("Build stopped");
    await act(async () =>
      [...container.querySelectorAll("button")].find((b) => b.textContent === "Yes")!.click(),
    );
    expect(jump("Needs you")?.textContent).toMatch(/1$/);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("keeps what a computer asked while its connection is away, and drops it once it says so", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const onRowsChange = () => undefined;
  const rowsWith = async (next: Partial<typeof state>) => {
    Object.assign(state, next);
    await act(async () => root.render(<NeedsYouList onRowsChange={onRowsChange} stuckRows={[]} />));
    return container.querySelectorAll("li").length;
  };
  try {
    expect(await rowsWith(twoQuestions())).toBe(2);
    expect(await rowsWith({ connected: [] })).toBe(2);
    const back = [EnvironmentId.make("here")];
    expect(await rowsWith({ connected: back, answered: false, items: undefined })).toBe(2);
    expect(await rowsWith({ answered: true, items: [question("two")] })).toBe(1);
  } finally {
    await act(async () => root.unmount());
  }
});

it("lists what a computer asked before it went away, also when Overview opens after that", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { shells } = twoQuestions();
  const asked = {
    ...shells[0]!,
    environmentId: EnvironmentId.make("away"),
    title: "Disk report",
    source: {
      ...shells[0]!.source,
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("which"),
        kind: "user_input",
        createdAt: DateTime.nowUnsafe(),
      },
    } as never,
  };
  Object.assign(state, { connected: [EnvironmentId.make("here")], items: [], answered: true });
  Object.assign(state, { shells: [asked], shellsLoaded: true, configs: new Map() });
  const container = document.createElement("div");
  const root = createRoot(container);
  let ready = false;
  try {
    await act(async () =>
      root.render(
        <NeedsYouList
          onRowsChange={(_, next) => {
            ready = next;
          }}
          stuckRows={[]}
        />,
      ),
    );
    expect(container.textContent).toContain("Disk report");
    // An answer from the computer that is away must not hold the page back.
    expect(ready).toBe(true);
  } finally {
    await act(async () => root.unmount());
  }
});

it("opens the real lead of a delegated question across computers with matching chat ids", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const base = twoQuestions();
  const child = base.shells[0]!;
  const lead = base.shells[1]!;
  const away = EnvironmentId.make("away");
  const lineage = {
    rootThreadId: child.id,
    parentThreadId: lead.id,
    parentEnvironmentId: away,
    relationshipToParent: "subagent",
  };
  Object.assign(state, base, {
    connected: ["here", away],
    // The lead had it for a while and rests.
    items: [{ ...question("one"), at: DateTime.makeUnsafe(Date.now() - 5 * 60_000) }],
    shells: [
      { ...child, lineage, source: { ...child.source, lineage, creationSource: "mcp" } },
      { ...lead, title: "Unrelated chat" },
      { ...lead, environmentId: away, title: "Actual lead" },
    ],
  });
  state.navigate.mockClear();
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(<NeedsYouList onRowsChange={() => undefined} stuckRows={[]} />),
    );
    expect(container.textContent).toContain("Actual lead");
    expect(container.textContent).not.toContain("Unrelated chat");
    expect(container.textContent).not.toContain("Yes");
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Open Chat one"]')!.click(),
    );
    expect(state.navigate).toHaveBeenCalledWith(
      expect.objectContaining({ params: { environmentId: away, threadId: lead.id } }),
    );
  } finally {
    await act(async () => root.unmount());
  }
});

it("asks again when it opens on an answer from before, and only then", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const onRowsChange = () => undefined;
  const refreshesWhenOpened = async (answered: boolean) => {
    Object.assign(state, twoQuestions(), { answered, refreshes: 0 });
    const root = createRoot(document.createElement("div"));
    const render = () =>
      act(async () => root.render(<NeedsYouList onRowsChange={onRowsChange} stuckRows={[]} />));
    try {
      await render();
      state.answered = true;
      await render();
      return state.refreshes;
    } finally {
      await act(async () => root.unmount());
    }
  };
  expect(await refreshesWhenOpened(true)).toBe(1);
  expect(await refreshesWhenOpened(false)).toBe(0);
});

it("signs in on the computer and account the row is about", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const provider = {
    instanceId: "codex",
    driver: "codex",
    displayName: "Codex",
    enabled: true,
    installed: true,
    auth: { status: "unauthenticated" },
    checkedAt: new Date().toISOString(),
  };
  Object.assign(state, twoQuestions(), {
    connected: [EnvironmentId.make("tower")],
    items: [],
    configs: new Map([["tower", { providers: [provider], environment: { capabilities: {} } }]]),
  });
  state.shells = state.shells.map((shell) => ({
    ...shell,
    environmentId: EnvironmentId.make("tower"),
    settledOverride: null,
    settledAt: null,
  }));
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(<NeedsYouList onRowsChange={() => undefined} stuckRows={[]} />),
    );
    const click = (text: string) =>
      act(async () =>
        [...container.querySelectorAll("button")]
          .find((button) => button.textContent!.includes(text))!
          .click(),
      );
    await click("Earlier requests");
    await click("Sign in");
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/settings/providers",
      search: { environmentId: "tower", instanceId: "codex" },
    });
  } finally {
    state.configs = new Map();
    await act(async () => root.unmount());
    container.remove();
  }
});

it("shows a message held for a linked chat after an earlier one was delivered", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const link = (heldCount?: number) => ({
    id: "link",
    memberIds: ["chat-one"],
    remote: { state: "active", role: "host", peerName: "Bee", heldCount },
  });
  const base = twoQuestions();
  const holding = (heldCount?: number) => ({
    ...base,
    items: [],
    shells: [{ ...base.shells[0]!, threadLinks: [link(heldCount)] }] as never,
    configs: new Map([
      [
        "here",
        {
          providers: [],
          environment: { capabilities: { threadLinks: true, threadLinksRemote: true } },
        },
      ],
    ]),
  });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const deliver = () =>
    [...container.querySelectorAll("button")].find((b) => b.textContent === "Deliver");
  const show = (next: Partial<typeof state>) => {
    Object.assign(state, next);
    return act(async () =>
      root.render(<NeedsYouList onRowsChange={() => undefined} stuckRows={[]} />),
    );
  };
  try {
    await show(holding(1));
    await act(async () => deliver()!.click());
    await show(holding());
    expect(deliver()).toBeUndefined();
    await show(holding(1));
    expect(deliver()).toBeDefined();
  } finally {
    state.configs = new Map();
    await act(async () => root.unmount());
    container.remove();
  }
});
