import { createMemoryHistory } from "@tanstack/react-router";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

vi.mock("./ChatWindowShell", () => ({ ChatWindowShell: () => null }));
vi.mock("../environments/primary", () => ({
  resolveInitialServerAuthGateState: async () => ({ status: "authenticated" }),
}));

import { finishBeforeClosing } from "./chatWindowRole";
import { chatWindowDestination, getChatWindowRouter } from "./chatWindowRouter";

const open = vi.fn(async (_chat: unknown, _options: unknown) => false);
const openInMainWindow = vi.fn(async (_path: string) => {});
const close = vi.fn();

async function showing(path: string) {
  const router = getChatWindowRouter(createMemoryHistory({ initialEntries: [path] }));
  await router.load();
  return router;
}

beforeEach(() => {
  open.mockReset().mockResolvedValue(false);
  openInMainWindow.mockClear();
  close.mockClear();
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      close,
      scrollTo: vi.fn(),
      location: { href: "https://app.test/env/chat", origin: "https://app.test" },
      desktopBridge: { chatWindow: { openInMainWindow }, chatWindows: { open } },
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it.each([
  ["/env/chat", "chat"],
  ["/env%201/chat?x=1#y", "chat"],
  ["/", "nothing"],
  ["/settings/general", "main"],
  ["/draft/abc", "main"],
  ["/projects/p", "main"],
  ["/usage", "main"],
  ["/workflows/env/runs/run", "main"],
])("reads %s as %s", (path, kind) => {
  expect(chatWindowDestination(path).kind).toBe(kind);
});

it("shows a subagent's chat in the same window", async () => {
  const router = await showing("/env/lead");
  await router.navigate({
    to: "/$environmentId/$threadId",
    params: { environmentId: "env", threadId: "subagent" },
  });
  expect(router.state.location.pathname).toBe("/env/subagent");
  expect(openInMainWindow).not.toHaveBeenCalled();
});

it("brings a chat's own window forward instead of showing the chat twice", async () => {
  open.mockResolvedValue(true);
  const router = await showing("/env/lead");
  await router.navigate({
    to: "/$environmentId/$threadId",
    params: { environmentId: "env", threadId: "other" },
  });
  expect(open).toHaveBeenCalledExactlyOnceWith(
    { environmentId: "env", threadId: "other" },
    { existingOnly: true },
  );
  expect(router.state.location.pathname).toBe("/env/lead");
});

it("opens every other page in the main window", async () => {
  const router = await showing("/env/lead");
  await router.navigate({ to: "/settings/connections" });
  expect(openInMainWindow).toHaveBeenCalledExactlyOnceWith("/settings/connections");
  expect(router.state.location.pathname).toBe("/env/lead");
  expect(close).not.toHaveBeenCalled();
});

it("closes once its chat is gone, but not before the deletion is finished", async () => {
  const router = await showing("/env/lead");
  await finishBeforeClosing(async () => {
    await router.navigate({ to: "/", replace: true });
    expect(close).not.toHaveBeenCalled();
  });
  expect(close).toHaveBeenCalledOnce();
});
