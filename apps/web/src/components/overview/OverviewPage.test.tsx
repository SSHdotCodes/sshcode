// @vitest-environment jsdom
import { act, useEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vite-plus/test";

import { Route } from "../../routes/_chat.overview";

const state = vi.hoisted(() => ({
  pending: true,
  environmentId: null as string | null,
  answer: "",
  visit: "first",
}));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useLocation: () => state.visit,
}));
vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  usePrimaryEnvironmentId: () => state.environmentId,
  usePrimaryEnvironmentPending: () => state.pending,
  useConnectedEnvironmentIds: () => [],
  useEnvironment: () => undefined,
}));
vi.mock("../../state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/entities")>()),
  useServerConfigs: () => new Map(),
  useThreadShells: () => NO_ROWS,
  useEnvironmentShellLoaded: () => true,
}));
const NO_ROWS = vi.hoisted((): ReadonlyArray<never> => []);
vi.mock("../../state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/session")>()),
  useEnvironmentScope: () => true,
}));
vi.mock("../../hooks/useOverview", () => ({
  useOverviewEnabled: () => [true, () => {}],
  useOverview: () => ({
    threadId: null,
    entries: [{ id: "answer", role: "assistant", text: state.answer, streaming: true }],
    working: true,
    error: null,
    failure: null,
    send: () => undefined,
  }),
}));
vi.mock("../../hooks/useOverviewBriefing", () => ({
  useOverviewLook: () => ({ since: 0, opened: 0 }),
  useOverviewBriefing: () => ({ reading: false, failed: false, text: null, generatedAt: null }),
}));
vi.mock("../ChatMarkdown", () => ({ default: (props: { text: string }) => <p>{props.text}</p> }));
vi.mock("./NeedsYouList", () => ({
  NeedsYouList: (props: { onRowsChange: (rows: never[], ready: boolean) => void }) => {
    useEffect(() => props.onRowsChange([], true), [props.onRowsChange]);
    return null;
  },
}));
vi.mock("../OverviewComposer", () => ({
  OverviewComposer: (props: { onSend: (text: string) => void }) => (
    <button type="button" onClick={() => props.onSend("What is new?")}>
      Send
    </button>
  ),
}));
vi.mock("../ui/sidebar", () => ({
  SidebarInset: (props: { children: ReactNode }) => <main>{props.children}</main>,
}));
vi.mock("../WorkspacePageHeader", () => ({ WorkspacePageHeader: () => null }));

let root: Root;
let container: HTMLDivElement;

// The route splits its page into a chunk of its own, which is slow to build the first time.
beforeAll(async () => {
  await (Route.options.component as { preload?: () => Promise<unknown> }).preload?.();
}, 120_000);
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("asks to connect a computer only when this app has none of its own", async () => {
  const OverviewPage = Route.options.component!;
  state.pending = true;
  await act(async () => root.render(<OverviewPage key="starting" />));
  expect(container.textContent).toBe("");

  state.pending = false;
  await act(async () => root.render(<OverviewPage key="hosted" />));
  expect(container.textContent).toContain("Connect to a computer");
});

it("returns to the same spot on Back but starts a fresh visit at the top", async () => {
  const OverviewPage = Route.options.component!;
  Object.assign(state, { pending: false, environmentId: "here", visit: "first-look" });
  const show = async () => {
    await act(async () => root.render(<OverviewPage />));
    return container.querySelector<HTMLElement>(".overflow-y-auto")!;
  };
  const list = await show();
  list.scrollTop = 1230;
  list.dispatchEvent(new Event("scroll"));
  state.visit = "chat";
  await show();
  list.scrollTop = 1350;
  await act(async () => root.render(null));
  state.visit = "first-look";
  expect((await show()).scrollTop).toBe(1230);
  await act(async () => root.render(null));
  state.visit = "fresh-look";
  expect((await show()).scrollTop).toBe(0);
});

it("stops following an answer once its reader scrolls up without a wheel", async () => {
  const OverviewPage = Route.options.component!;
  Object.assign(state, { pending: false, environmentId: "here", answer: "One" });
  const render = () => act(async () => root.render(<OverviewPage />));
  await render();
  const scroller = container.querySelector<HTMLElement>(".overflow-y-auto")!;
  let height = 1000;
  Object.defineProperties(scroller, {
    scrollHeight: { get: () => height },
    clientHeight: { get: () => 400 },
  });
  const scrollTo = (top: number) =>
    act(async () => {
      scroller.scrollTop = top;
      scroller.dispatchEvent(new Event("scroll"));
    });
  const grow = async (answer: string, next: number) => {
    height = next;
    state.answer = answer;
    await render();
  };
  await act(async () => container.querySelector("button")!.click());
  await grow("One two", 1200);
  expect(scroller.scrollTop).toBe(1200);
  // A shorter answer pulls the page up by itself, which is not the reader.
  await grow("One", 900);
  await scrollTo(500);
  await grow("One two three", 1300);
  expect(scroller.scrollTop).toBe(1300);

  await scrollTo(200);
  await grow("One two three four", 1500);
  expect(scroller.scrollTop).toBe(200);
});
