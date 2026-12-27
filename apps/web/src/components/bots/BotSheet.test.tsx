// @vitest-environment jsdom
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const { run, navigate } = vi.hoisted(() => ({ run: vi.fn(), navigate: vi.fn() }));
vi.mock("@tanstack/react-router", () => ({ useRouter: () => ({ navigate }) }));
vi.mock("./useBots", async () => {
  const { Atom } = await import("effect/reactivity");
  const { DEFAULT_BOT_PERMISSIONS, ThreadId } = await import("@t3tools/contracts");
  const bot = {
    id: "birch",
    name: "Birch",
    color: "blue",
    target: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    permissions: DEFAULT_BOT_PERMISSIONS,
    threadId: ThreadId.make("chat"),
    createdAt: "2026-12-25",
  };
  const view = Atom.make({ enabled: true, list: [bot], active: true });
  return { environmentBotsAtom: () => view, useBotCommand: () => run };
});
vi.mock("./BotModelPicker", () => ({
  BotModelPicker: () => null,
  latestChatModel: () => ({ instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" }),
}));

import { BotSheetHost } from "./BotSheet";
import { closeBotSheet, openBotSheet, useBotSheetRequest } from "./botRequests";

let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  run.mockReset().mockResolvedValue({ ok: false });
  navigate.mockReset();
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  useBotSheetRequest.setState({ request: null });
  vi.unstubAllGlobals();
});

it("creates the bot on Enter, but not on the Enter that only confirms a word", async () => {
  await act(async () => {
    useBotSheetRequest.setState({
      request: { environmentId: EnvironmentId.make("local"), botId: null },
    });
    root.render(<BotSheetHost />);
  });
  const name = document.querySelector<HTMLInputElement>('input[id$="-name"]')!;
  const enter = (isComposing: boolean) =>
    act(async () => {
      name.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing }),
      );
    });
  await enter(true);
  expect(run).not.toHaveBeenCalled();
  await enter(false);
  expect(run).toHaveBeenCalledOnce();
});

it("keeps switches changed in another window when saving a bot edit", async () => {
  await act(async () => {
    useBotSheetRequest.setState({
      request: { environmentId: EnvironmentId.make("local"), botId: "birch" },
    });
    root.render(<BotSheetHost />);
  });
  const name = document.querySelector<HTMLInputElement>('input[id$="-name"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Maple");
    name.dispatchEvent(new Event("input", { bubbles: true }));
  });
  act(() => document.querySelector<HTMLElement>('[role="switch"]')!.click());
  await act(async () => {
    name.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  const edit = run.mock.calls[0]![1];
  expect(edit.name).toBe("Maple");
  expect({ messageFirst: false, ...edit.permissions }).toEqual({
    messageFirst: false,
    manageChats: false,
  });
});

it.each([null, "birch"])("a late save for %s leaves the next bot dialog alone", async (id) => {
  const environment = EnvironmentId.make("local");
  let reply!: (result: unknown) => void;
  run.mockReturnValueOnce(
    new Promise((resolve) => {
      reply = resolve;
    }),
  );
  await act(async () => {
    openBotSheet(environment, id);
    root.render(<BotSheetHost />);
  });
  const name = () => document.querySelector<HTMLInputElement>('input[id$="-name"]')!;
  await act(async () => {
    name().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(run).toHaveBeenCalledOnce();
  await act(async () => closeBotSheet());
  await act(async () => openBotSheet(environment, id));
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name(), "Next");
    name().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => reply({ ok: true, result: { bot: { threadId: "first" } } }));
  expect(name()?.value).toBe("Next");
  expect(navigate).not.toHaveBeenCalled();
});
