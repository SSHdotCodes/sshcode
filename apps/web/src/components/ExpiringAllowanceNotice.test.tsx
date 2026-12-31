// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

type Toast = {
  title: string;
  description: string;
  actionProps: { onClick: () => void };
  data: { onClose: () => void };
};
const state = vi.hoisted(() => ({
  providers: [] as unknown[],
  add: vi.fn((_toast: unknown) => "toast"),
  update: vi.fn((_id: string, _toast: unknown) => {}),
  close: vi.fn(),
  navigate: vi.fn(),
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => state.navigate }));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => state.providers }));
vi.mock("../state/server", () => ({ primaryServerProvidersAtom: null }));
vi.mock("../hooks/useNowMinute", () => ({
  useNowMinuteValue: (select: (now: number) => number) => select(Date.now()),
}));
vi.mock("../hooks/useSettings", () => ({
  usePrimarySettings: (select: (settings: { timestampFormat: string }) => unknown) =>
    select({ timestampFormat: "24-hour" }),
}));
vi.mock("./ui/toast", () => ({
  stackedThreadToast: (toast: unknown) => toast,
  toastManager: { add: state.add, update: state.update, close: state.close },
}));

const HOUR = 60 * 60_000;
const now = new Date(2026, 11, 18, 18, 0).getTime();
const provider = (name: string, usedPercent: number, resetsInHours: number, extra = {}) => ({
  instanceId: name.toLowerCase(),
  driver: "claudeAgent",
  displayName: name,
  enabled: true,
  auth: { status: "authenticated" },
  usageLimits: {
    windows: [
      {
        id: "weekly",
        kind: "weekly",
        label: "Weekly",
        usedPercent,
        windowDurationMins: 7 * 24 * 60,
        resetsAt: new Date(now + resetsInHours * HOUR).toISOString(),
      },
    ],
  },
  ...extra,
});

let root: Root;
/** The app as after a start: nothing remembered but what the storage has. */
async function start() {
  vi.resetModules();
  const { ExpiringAllowanceNotice } = await import("./ExpiringAllowanceNotice");
  root = createRoot(document.createElement("div"));
  return async (...providers: unknown[]) => {
    state.providers = providers;
    await act(async () => root.render(<ExpiringAllowanceNotice />));
  };
}
const toast = () => state.add.mock.lastCall![0] as Toast;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  vi.clearAllMocks();
  localStorage.clear();
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("puts all accounts into one notice and follows them", async () => {
  const show = await start();
  await show(
    provider("Work", 38, 9),
    provider("Home", 40, 90),
    provider("Off", 0, 9, { enabled: false }),
  );
  expect(state.add).toHaveBeenCalledOnce();
  expect(toast()).toMatchObject({ title: "Work \u00b7 Weekly: 62% left" });

  // The same reading again redraws nothing; a second account joins the open notice.
  await show(provider("Work", 38, 9));
  expect(state.update).not.toHaveBeenCalled();
  await show(provider("Work", 38, 9), provider("Home", 40, 11));
  expect(state.add).toHaveBeenCalledOnce();
  expect(state.update).toHaveBeenCalledExactlyOnceWith(
    "toast",
    expect.objectContaining({ title: "2 allowances expire soon" }),
  );

  // No reading at all, as while reconnecting, says nothing. A used up one ends it.
  await show();
  expect(state.close).not.toHaveBeenCalled();
  await show(provider("Work", 95, 9), provider("Home", 90, 11));
  expect(state.close).toHaveBeenCalledExactlyOnceWith("toast");
});

it("stays away after it was dismissed, also after a restart, until the next period", async () => {
  let show = await start();
  await show(provider("Work", 38, 9));
  toast().data.onClose();
  await show(provider("Work", 39, 9));
  await act(async () => root.unmount());
  show = await start();
  await show(provider("Work", 39, 9));
  expect(state.add).toHaveBeenCalledOnce();

  vi.setSystemTime(now + 7 * 24 * HOUR);
  await show(provider("Work", 30, 7 * 24 + 9));
  expect(state.add).toHaveBeenCalledTimes(2);
});

it("does not come back in this window when nothing can be saved", async () => {
  const show = await start();
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("The quota has been exceeded.");
  });
  await show(provider("Work", 38, 9));
  toast().actionProps.onClick();
  expect(state.navigate).toHaveBeenCalledWith({ to: "/usage" });
  await show(provider("Work", 39, 9));
  expect(state.add).toHaveBeenCalledOnce();
  vi.restoreAllMocks();
});

it("skips backup accounts, accounts hidden from limit rings, and hidden usage programs", async () => {
  const show = await start();
  localStorage.setItem(
    "t3code:usage-page-preferences:v1",
    JSON.stringify({ metric: "limits", windowDays: 30, hiddenProviders: ["codex"] }),
  );
  await show(
    provider("Primary", 90, 9),
    provider("Backup", 5, 9, { backupFor: "primary" }),
    provider("HiddenRing", 5, 9, { hideLimitRing: true }),
    provider("CodexHidden", 5, 9, { driver: "codex" }),
  );
  expect(state.add).not.toHaveBeenCalled();
});

it("closes the notice in a second window when the first window dismisses it", async () => {
  const show = await start();
  await show(provider("Work", 38, 9));
  expect(state.add).toHaveBeenCalledOnce();
  const seen = {
    [`work:weekly:${Math.round((now + 9 * HOUR - 7.5 * 60_000) / HOUR)}`]: now + 9 * HOUR,
  };
  localStorage.setItem("t3code:expiring-allowances-seen:v1", JSON.stringify(seen));
  await act(async () => {
    window.dispatchEvent(
      new StorageEvent("storage", { key: "t3code:expiring-allowances-seen:v1" }),
    );
  });
  expect(state.close).toHaveBeenCalledExactlyOnceWith("toast");
});

it("lists five expiring plans at once in one notice", async () => {
  const show = await start();
  await show(
    provider("One", 20, 11),
    provider("Two", 30, 5),
    provider("Three", 40, 8),
    provider("Four", 50, 3),
    provider("Five", 60, 10),
  );
  expect(state.add).toHaveBeenCalledOnce();
  expect(toast().title).toBe("5 allowances expire soon");
  expect(toast().description.split("\n")).toHaveLength(5);
  expect(toast().description.split("\n")[0]).toMatch(/^Four:/);
});
