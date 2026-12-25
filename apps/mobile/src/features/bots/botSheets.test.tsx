// @vitest-environment jsdom
import { DEFAULT_BOT_PERMISSIONS, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const h = vi.hoisted(() => ({
  run: vi.fn(),
  pick: { instanceId: "claudeAgent", model: "claude-sonnet-5-6" },
  entry: null as unknown,
}));
const Box = vi.hoisted(() => (props: { children?: ReactNode }) => <div>{props.children}</div>);

vi.mock("@effect/atom-react", () => ({ useAtomValue: () => new Map([["mac", { settings: {} }]]) }));
vi.mock("@react-navigation/native", () => ({
  StackActions: {},
  useNavigation: () => ({ goBack: vi.fn(), dispatch: vi.fn() }),
}));
vi.mock("expo-haptics", () => ({
  NotificationFeedbackType: { Success: "success" },
  notificationAsync: vi.fn(),
  selectionAsync: vi.fn(),
}));
vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
  Pressable: Box,
  ScrollView: Box,
  View: Box,
}));
vi.mock("../../components/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/AppText", () => ({
  AppText: Box,
  AppTextInput: (props: {
    value: string;
    accessibilityLabel: string;
    onChangeText: (value: string) => void;
  }) => (
    <input
      aria-label={props.accessibilityLabel}
      value={props.value}
      onInput={(event) => props.onChangeText(event.currentTarget.value)}
    />
  ),
}));
vi.mock("../../components/ConfirmDialogHost", () => ({ showTextInputDialog: vi.fn() }));
vi.mock("../../components/ControlPillMenu", () => ({ ControlPillMenu: Box }));
vi.mock("../../components/ListRowLayout", () => ({ ListRowLayout: () => null }));
vi.mock("../../components/ListSection", () => ({ ListSection: Box }));
vi.mock("../../components/ListToggleRow", () => ({ ListToggleRow: () => null }));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: { get: () => [] } }));
vi.mock("../../state/entities", () => ({
  // The chat was switched to Fable in its message box after the bot was made on Opus.
  useThreadShell: (ref: { threadId: string } | null) =>
    ref?.threadId === "bot-chat"
      ? { modelSelection: { instanceId: "claudeAgent", model: "claude-fable-5-2" } }
      : null,
}));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => ({ data: null }) }));
vi.mock("../../state/server", () => ({
  environmentServerConfigsAtom: {},
  serverEnvironment: { scheduledTasksLive: () => null },
}));
vi.mock("../../state/threads", () => ({ environmentThreadShells: { threadShellsAtom: {} } }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../layout/AdaptiveWorkspaceLayout", () => ({
  useAdaptiveWorkspaceLayout: () => ({ selectThread: vi.fn() }),
}));
vi.mock("./BotAvatar", () => ({ BotAvatar: () => null }));
vi.mock("./BotModelRow", () => ({
  BotModelRow: (props: {
    selection: { model: string } | null;
    onChange: (selection: unknown) => void;
  }) => (
    <button type="button" data-model onClick={() => props.onChange(h.pick)}>
      {props.selection?.model}
    </button>
  ),
}));
vi.mock("./BotSheetFrame", () => ({
  BotSheetFrame: (props: { children: ReactNode; action?: { onPress: () => void } }) => (
    <>
      <button type="button" data-save onClick={() => props.action?.onPress()} />
      {props.children}
    </>
  ),
}));
vi.mock("./state", () => ({
  botThreadKeysAtom: {},
  useBotEntries: () => [h.entry],
  useBotEntry: () => h.entry,
  useBotRuntime: () => null,
  useBotStatus: () => ({ kind: "idle", label: "Idle" }),
  useBotsEnabled: () => ({ targets: ["mac"] }),
}));
vi.mock("./useBotActions", () => ({ useBotActions: () => ({}), useBotMutation: () => h.run }));

import { BotEditorSheet } from "./BotEditorSheet";
import { BotInfoSheet } from "./BotInfoSheet";

const params = { environmentId: "mac", botId: "bot-1" };
const host = document.createElement("div");
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  h.run.mockReset().mockResolvedValue({ bot: null });
  h.entry = {
    environmentId: EnvironmentId.make("mac"),
    bot: {
      id: "bot-1",
      name: "Robin",
      color: "blue",
      threadId: ThreadId.make("bot-chat"),
      target: { instanceId: "claudeAgent", model: "claude-opus-5-6" },
      permissions: DEFAULT_BOT_PERMISSIONS,
    },
  };
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

const model = () => host.querySelector<HTMLButtonElement>("[data-model]")!;
const save = () => act(async () => host.querySelector<HTMLButtonElement>("[data-save]")!.click());

it("shows the model a bot's chat runs on", () => {
  act(() => root.render(<BotInfoSheet route={{ params } as never} />));
  expect(model().textContent).toBe("claude-fable-5-2");
});

it("keeps the chat's model when only the bot's name is saved", async () => {
  act(() => root.render(<BotEditorSheet route={{ params } as never} />));
  expect(model().textContent).toBe("claude-fable-5-2");
  await save();
  expect(h.run.mock.lastCall?.[1]).toMatchObject({ type: "update", name: "Robin" });
  expect(h.run.mock.lastCall?.[1]).not.toHaveProperty("target");

  act(() => model().click());
  await save();
  expect(h.run.mock.lastCall?.[1]).toMatchObject({ target: h.pick });
});
