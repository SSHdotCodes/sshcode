// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

vi.mock("@expo/ui/community/datetime-picker", () => ({ DateTimePicker: () => null }));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "schedule-message" }));
vi.mock("../../native/NativeSheetContent", () => ({
  NativeSheetContent: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ScrollView: ({ children }: { children: ReactNode }) => <div data-scroll>{children}</div>,
  Modal: ({ children }: { children: ReactNode }) => <div role="dialog">{children}</div>,
  Pressable: ({
    children,
    disabled,
    onPress,
  }: {
    children: ReactNode;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {children}
    </button>
  ),
}));
vi.mock("../../components/AppText", () => ({
  AppText: ({ children, numberOfLines }: { children: ReactNode; numberOfLines?: number }) => (
    <span>
      {typeof children === "string" && numberOfLines
        ? children.split("\n").slice(0, numberOfLines).join("\n")
        : children}
    </span>
  ),
}));
vi.mock("../../components/MaterialButton", () => ({
  MaterialButton: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
import { ScheduleMessageSheet } from "./ScheduleMessageSheet";

it("keeps Cancel in the header and lets the user expand and collapse a long prompt", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const close = vi.fn();
  const button = (label: string) =>
    [...host.querySelectorAll("button")].find((entry) => entry.textContent === label)!;
  try {
    act(() =>
      root.render(
        <ScheduleMessageSheet
          prompt={"one\ntwo\nthree\nfour\nfive"}
          disabledReason={null}
          onClose={close}
          onSchedule={async () => {}}
        />,
      ),
    );
    expect(host.textContent).toContain("three");
    expect(host.textContent).not.toContain("five");
    act(() => button("Show full message").click());
    expect(host.textContent).toContain("five");
    act(() => button("Show less").click());
    expect(host.textContent).not.toContain("five");
    expect(button("Cancel").closest("[data-scroll]")).toBeNull();
    act(() => button("Cancel").click());
    expect(close).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("keeps the hour ahead when 1:30 AM happens twice", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubEnv("TZ", "America/New_York");
  vi.useFakeTimers({ now: Date.parse("2027-11-07T05:30:20Z"), toFake: ["Date"] });
  const host = document.createElement("div");
  const root = createRoot(host);
  const schedule = vi.fn(async (_runAt: string) => {});
  try {
    await act(async () =>
      root.render(
        <ScheduleMessageSheet
          prompt="Check the result"
          disabledReason={null}
          onClose={vi.fn()}
          onSchedule={schedule}
        />,
      ),
    );
    const send = [...host.querySelectorAll("button")].find(
      (button) => button.textContent === "Schedule message",
    )!;
    await act(async () => send.click());
    expect(schedule.mock.lastCall?.[0]).toBe("2027-11-07T06:30:00.000Z");
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});
