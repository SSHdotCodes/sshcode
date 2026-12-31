// @vitest-environment jsdom
import { BOT_SEND_NOTE_MAX, EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { deferred } from "../../test/deferred";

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
  const missing = Atom.make({ enabled: true, list: [], active: true });
  return {
    environmentBotsAtom: (id: string) => (id === "gone" ? missing : view),
    useBotCommand: () => run,
  };
});
vi.mock("./BotModelPicker", () => ({
  BotModelPicker: () => null,
  latestChatModel: () => ({ instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" }),
}));

import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { BotSheetHost } from "./BotSheet";
import { BotDialogsHost } from "./SendToBotDialog";
import {
  closeBotSheet,
  openBotSheet,
  useBotSheetRequest,
  closeSendToBot,
  openSendToBot,
} from "./botRequests";

let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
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
  closeSendToBot();
  vi.unstubAllGlobals();
});

const openNote = (computer: string) =>
  act(async () => {
    openSendToBot(EnvironmentId.make(computer), ThreadId.make("thread"), "birch");
    root.render(<BotDialogsHost />);
  });
const note = () => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Note"]')!;
const writeNote = (value: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      note(),
      value,
    );
    note().dispatchEvent(new Event("input", { bubbles: true }));
  });
const sendNote = () =>
  act(async () => {
    [...document.querySelectorAll("button")].find((b) => b.textContent === "Send")!.click();
  });

it("keeps the note with its chat and bot on the selected computer until sent", async () => {
  await openNote("first");
  writeNote("Only for the first bot");
  await openNote("second");
  expect(note().value).toBe("");
  writeNote("For the second");
  act(closeSendToBot);
  await openNote("first");
  expect(note().value).toBe("Only for the first bot");
  const result = deferred<{ ok: boolean }>();
  run.mockReturnValueOnce(result.promise);
  await sendNote();
  act(closeSendToBot);
  await openNote("first");
  writeNote("A newer note");
  await act(async () => result.resolve({ ok: true }));
  expect(note().value).toBe("A newer note");
  await openNote("second");
  expect(note().value).toBe("For the second");
  run.mockResolvedValueOnce({ ok: true });
  await sendNote();
  expect(run).toHaveBeenLastCalledWith(
    "second",
    expect.objectContaining({ note: "For the second" }),
    expect.any(String),
  );
  await openNote("second");
  expect(note().value).toBe("");
});

it("does not send a clipped paste or send while confirming a word", async () => {
  await openNote("paste");
  writeNote("x".repeat(BOT_SEND_NOTE_MAX + 2));
  await sendNote();
  expect(run).not.toHaveBeenCalled();
  expect(note().maxLength).toBe(-1);
  expect(document.body.textContent).toContain("2 over 600");
  writeNote("Shorter");
  await act(async () => {
    note().dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        metaKey: true,
        isComposing: true,
        bubbles: true,
      }),
    );
  });
  expect(run).not.toHaveBeenCalled();
});

it("explains when a bot has gone since its menu opened", async () => {
  await openNote("gone");
  expect(document.body.textContent).toContain("Bot unavailable");
  await sendNote();
  expect(run).not.toHaveBeenCalled();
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

it("can change a bot while its name is hidden without renaming it to the stand-in", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: true });
  await act(async () => {
    openBotSheet(EnvironmentId.make("local"), "birch");
    root.render(<BotSheetHost />);
  });
  const name = document.querySelector<HTMLInputElement>('input[id$="-name"]')!;
  expect(name.value).not.toContain("Birch");
  expect(document.body.textContent).toMatch(/Edit Bot \w+/);
  act(() => document.querySelector<HTMLElement>('[role="switch"]')!.click());
  await act(async () => {
    [...document.querySelectorAll("button")].find((b) => b.textContent === "Save")!.click();
  });
  const edit = run.mock.calls[0]![1];
  expect(edit).toMatchObject({
    type: "update",
    botId: "birch",
    permissions: { manageChats: false },
  });
  expect(edit).not.toHaveProperty("name");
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
  expect(edit.expectedName).toBe("Birch");
  expect(edit).not.toHaveProperty("expectedPersonality");
  expect({ messageFirst: false, ...edit.permissions }).toEqual({
    messageFirst: false,
    manageChats: false,
  });
});

it("keeps the full text for shortening and for copying after a conflicting edit", async () => {
  await act(async () => {
    openBotSheet(EnvironmentId.make("local"), "birch");
    root.render(<BotSheetHost />);
  });
  const name = document.querySelector<HTMLInputElement>('input[id$="-name"]')!;
  const personality = document.querySelector<HTMLTextAreaElement>('textarea[id$="-personality"]')!;
  const change = (field: HTMLInputElement | HTMLTextAreaElement, value: string) =>
    act(() => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(
        field,
        value,
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const save = () =>
    act(async () => {
      name.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
  change(name, "x".repeat(25));
  await save();
  expect(run).not.toHaveBeenCalled();
  expect(name.maxLength).toBe(-1);
  expect(document.body.textContent).toContain("1 over");
  change(name, "Birch");
  change(personality, "x".repeat(502));
  await save();
  expect(run).not.toHaveBeenCalled();
  expect(personality.maxLength).toBe(-1);
  expect(document.body.textContent).toContain("2 over");
  change(personality, "Formal");
  await save();
  expect(run.mock.calls[0]![1]).toMatchObject({ personality: "Formal", expectedPersonality: "" });
  expect(run.mock.calls[0]![1]).not.toHaveProperty("expectedName");
  expect(personality.value).toBe("Formal");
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
