// @vitest-environment jsdom
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const run = vi.hoisted(() => vi.fn());
vi.mock("@tanstack/react-router", () => ({ useRouter: () => ({ navigate: vi.fn() }) }));
vi.mock("./useBots", async () => {
  const { Atom } = await import("effect/reactivity");
  const view = Atom.make({ enabled: true, list: [], active: false });
  return { environmentBotsAtom: () => view, useBotCommand: () => run };
});
vi.mock("./BotModelPicker", () => ({
  BotModelPicker: () => null,
  latestChatModel: () => ({ instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" }),
}));

import { BotSheetHost } from "./BotSheet";
import { useBotSheetRequest } from "./botRequests";

let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  run.mockReset().mockResolvedValue({ ok: false });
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
