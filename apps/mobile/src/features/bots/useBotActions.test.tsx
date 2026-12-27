// @vitest-environment jsdom
import { EnvironmentId, ThreadId, type BotOperation } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const mutate = vi.hoisted(() => vi.fn());
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({}) }));
vi.mock("expo-haptics", () => ({}));
vi.mock("expo-crypto", () => ({ randomUUID: () => crypto.randomUUID() }));
vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));
vi.mock("../../components/ConfirmDialogHost", () => ({ showConfirmDialog: vi.fn() }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => mutate }));
vi.mock("./state", () => ({ mutateBots: {} }));

import { useBotMutation } from "./useBotActions";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

it.each<BotOperation>([
  { type: "send", botId: "milo", threadId: ThreadId.make("chat") },
  {
    type: "create",
    name: "Milo",
    color: "blue",
    target: { instanceId: "codex" as never, model: "gpt-5" },
  },
])("asks for a $type under one id until an answer comes", async (operation) => {
  let run!: ReturnType<typeof useBotMutation>;
  const Reader = () => {
    const current = useBotMutation();
    useEffect(() => void (run = current));
    return null;
  };
  await act(async () => createRoot(document.createElement("div")).render(<Reader />));
  mutate.mockReset().mockResolvedValue(AsyncResult.success({}));
  mutate.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()));
  for (let press = 0; press < 3; press++) await run(EnvironmentId.make("mac"), operation, "Failed");
  const [first, again, anew] = mutate.mock.calls.map(([request]) => request.input.clientRequestId);
  expect(first).toBeTruthy();
  expect(again).toBe(first);
  expect(anew).not.toBe(first);
});
