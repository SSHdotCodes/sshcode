// @vitest-environment jsdom
import {
  EnvironmentId,
  ThreadId,
  type OrchestrationV2SubagentTakeoverSource,
} from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  os: "android" as "android" | "ios",
  load: vi.fn(),
  takeOver: vi.fn(),
  alert: vi.fn(),
  actionSheet: vi.fn(),
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (value: unknown) => value,
}));

vi.mock("expo-haptics", () => ({
  notificationAsync: vi.fn(),
  NotificationFeedbackType: { Success: "success" },
}));

vi.mock("../../lib/uuid", () => ({ uuidv4: () => "uuid" }));

vi.mock("../../state/orchestration", () => ({
  orchestrationEnvironment: {
    subagentTakeoverSources: "load",
    takeOverSubagents: { permissionAtom: () => true },
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => (command === "load" ? state.load : state.takeOver),
}));

vi.mock("react-native", () => ({
  ActionSheetIOS: {
    showActionSheetWithOptions: (...args: unknown[]) => state.actionSheet(...args),
  },
  Alert: { alert: (...args: unknown[]) => state.alert(...args) },
  Platform: {
    get OS() {
      return state.os;
    },
  },
  ScrollView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

vi.mock("../../components/AppSheet", () => ({
  AppSheet: ({ title, children }: { title: string; children: ReactNode }) => (
    <section>
      <h2>{title}</h2>
      {children}
    </section>
  ),
}));

vi.mock("../../components/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
}));

vi.mock("../../components/ListSection", () => ({
  ListSection: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock("../../components/ListRowLayout", () => ({
  ListRowLayout: ({ label, description }: { label: string; description?: string }) => (
    <span>
      {label} · {description}
    </span>
  ),
}));

vi.mock("../../components/RowPressable", () => ({
  RowPressable: ({ onPress, children }: { onPress: () => void; children: ReactNode }) => (
    <button type="button" onClick={onPress}>
      {children}
    </button>
  ),
}));

import { SubagentTakeoverSheet } from "./SubagentTakeoverSheet";
import { useSubagentTakeover } from "./useSubagentTakeover";

const environmentId = EnvironmentId.make("mac");
const thread = { environmentId, id: ThreadId.make("here") };
const sources: OrchestrationV2SubagentTakeoverSource[] = [
  { threadId: ThreadId.make("a"), title: "Fix login", count: 1 },
  { threadId: ThreadId.make("b"), title: "Docs pass", count: 2 },
  { threadId: ThreadId.make("c"), title: "Perf audit", count: 3 },
  { threadId: ThreadId.make("d"), title: "Release notes", count: 4 },
];

/** Mounts the hook as the chat header does: a More-menu entry, then its Android sheet. */
function Harness(props: { readonly threadId?: ThreadId }) {
  const takeover = useSubagentTakeover(environmentId, {
    environmentId,
    id: props.threadId ?? thread.id,
  });
  return (
    <>
      <button type="button" aria-label="More menu entry" onClick={takeover?.onPress} />
      {takeover?.picker ? (
        <>
          <button type="button" aria-label="Dismiss sheet" onClick={takeover.picker.onClose} />
          <SubagentTakeoverSheet picker={takeover.picker} />
        </>
      ) : null}
    </>
  );
}

let root: Root;
let host: HTMLDivElement;

const control = (label: string) =>
  host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const rows = () => [...host.querySelectorAll("section button")];
const press = () =>
  act(async () => {
    control("More menu entry").click();
  });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.os = "android";
  state.load.mockReset().mockResolvedValue({ _tag: "Success", value: sources });
  state.takeOver
    .mockReset()
    .mockResolvedValue({ _tag: "Success", value: { moved: 4, skipped: [] } });
  state.alert.mockReset();
  state.actionSheet.mockReset();
  host = document.createElement("div");
  root = createRoot(host);
  act(() => root.render(<Harness />));
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

describe("useSubagentTakeover", () => {
  it("lists every chat with subagents on Android, not just the two an alert can hold", async () => {
    await press();

    expect(host.querySelector("h2")?.textContent).toBe("Take over subagents");
    expect(rows().map((row) => row.textContent)).toEqual([
      "Fix login · 1 subagent",
      "Docs pass · 2 subagents",
      "Perf audit · 3 subagents",
      "Release notes · 4 subagents",
    ]);
    expect(state.alert).not.toHaveBeenCalled();

    await act(async () => {
      (rows()[3] as HTMLElement).click();
    });

    expect(state.takeOver).toHaveBeenCalledWith({
      environmentId,
      input: {
        commandId: "take-over-subagents:uuid",
        threadId: thread.id,
        fromThreadId: ThreadId.make("d"),
      },
    });
    expect(host.querySelector("section")).toBeNull();
  });

  it("closes the Android sheet without taking anything over", async () => {
    await press();
    act(() => control("Dismiss sheet").click());

    expect(host.querySelector("section")).toBeNull();
    expect(state.takeOver).not.toHaveBeenCalled();
  });

  it("keeps the iOS action sheet with every chat and Cancel", async () => {
    state.os = "ios";
    await press();

    expect(host.querySelector("section")).toBeNull();
    expect(state.actionSheet).toHaveBeenCalledTimes(1);
    const [options] = state.actionSheet.mock.calls[0] as [{ options: string[] }];
    expect(options.options).toEqual([
      "Fix login · 1 subagent",
      "Docs pass · 2 subagents",
      "Perf audit · 3 subagents",
      "Release notes · 4 subagents",
      "Cancel",
    ]);
  });

  it("drops a stale Android picker when switching chats before sources finish loading", async () => {
    const deferred = Promise.withResolvers<{
      _tag: "Success";
      value: OrchestrationV2SubagentTakeoverSource[];
    }>();
    state.load.mockReturnValueOnce(deferred.promise);
    act(() => root.render(<Harness threadId={ThreadId.make("chat-a")} />));
    act(() => {
      control("More menu entry").click();
    });
    act(() => root.render(<Harness threadId={ThreadId.make("chat-b")} />));
    await act(async () => {
      deferred.resolve({ _tag: "Success", value: sources });
      await deferred.promise;
    });

    expect(host.querySelector("section")).toBeNull();
    expect(state.takeOver).not.toHaveBeenCalled();
  });
});
