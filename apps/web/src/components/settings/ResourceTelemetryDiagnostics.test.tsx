// @vitest-environment jsdom
import { EnvironmentId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const h = vi.hoisted(() => ({
  telemetry: {} as object,
  history: {} as object,
  signal: vi.fn(),
  toast: vi.fn(),
}));
const query = { data: null, error: null, isPending: false, refresh: vi.fn(), retry: vi.fn() };
vi.mock("../../lib/resourceTelemetryState", () => ({
  useResourceTelemetry: () => ({ ...query, ...h.telemetry }),
  useResourceTelemetryHistory: () => ({ ...query, ...h.history }),
}));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock("../../state/server", () => ({ serverEnvironment: { signalProcess: {} } }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => h.signal }));
vi.mock("../ui/toast", () => ({ toastManager: { add: h.toast } }));
vi.mock("./settingsLayout", () => ({
  SettingsSection: (props: { children: React.ReactNode; headerAction?: React.ReactNode }) => (
    <section>
      {props.headerAction}
      {props.children}
    </section>
  ),
  useRelativeTimeTick: () => 0,
}));

import { ResourceTelemetryDiagnostics } from "./ResourceTelemetryDiagnostics";

let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  h.telemetry = {};
  h.history = {};
  h.signal.mockReset();
  h.toast.mockReset();
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
const show = () =>
  act(async () =>
    root.render(<ResourceTelemetryDiagnostics environmentId={EnvironmentId.make("mac")} />),
  );
const text = () => document.body.textContent;

const NOTHING_FOUND = [
  "No retained process samples in this window.",
  "No instrumented application I/O has been recorded yet.",
];
it("says nothing was recorded only after it has read it", async () => {
  h.telemetry = h.history = { isPending: true };
  await show();
  for (const label of NOTHING_FOUND) expect(text()).not.toContain(label);

  h.telemetry = h.history = { error: "The connection was lost." };
  await show();
  for (const label of NOTHING_FOUND) expect(text()).not.toContain(label);
  expect(text()).not.toContain("Waiting for");
  expect(text()).toContain("could not be read.");
  expect(document.querySelector("table")).toBeNull();
});

const group = {
  processCount: 1,
  currentCpuPercent: 0,
  currentRssBytes: 0,
  cpuTimeMs: 0,
  peakRssBytes: 0,
  ioReadBytesPerSecond: 0,
  ioWriteBytesPerSecond: 0,
  ioReadBytes: 0,
  ioWriteBytes: 0,
  processStarts: 0,
  processExits: 0,
};
const health = { status: "healthy", lastError: Option.none() };
const snapshot = {
  readAt: DateTime.makeUnsafe(0),
  sampleIntervalMs: 1000,
  groups: { allT3: group, backend: group, electron: group, monitor: group },
  speedLimitPercent: Option.none(),
  power: {
    onBattery: "unknown",
    lowPowerMode: "unknown",
    idle: "unknown",
    locked: "unknown",
    thermalState: "unknown",
    idleSeconds: null,
    suspended: false,
  },
  health: {
    native: health,
    desktop: health,
    collectionDurationMicros: 1,
    restartCount: 0,
    retainedProcessCount: 1,
    scannedProcessCount: 1,
    inaccessibleProcessCount: 0,
    sidecarVersion: Option.none(),
    sidecarPid: Option.none(),
  },
  attribution: { entries: [] },
  processes: [
    {
      identity: { pid: 4321, startTimeMs: 1 },
      ppid: 1,
      depth: 1,
      childPids: [],
      name: "codex",
      command: "codex",
      category: "provider-root",
      cpuPercent: 1,
      cpuTimeMs: 1,
      residentBytes: 1,
      ioReadBytes: 0,
      ioWriteBytes: 0,
      ioReadBytesPerSecond: 0,
      ioWriteBytesPerSecond: 0,
      ioSemantics: "storage",
    },
  ],
};
it.each(["unavailable", "degraded"])("shows no zeros when the monitor is %s", async (status) => {
  const none = { ...group, processCount: 0 };
  h.telemetry = {
    data: {
      ...snapshot,
      groups: { allT3: none, backend: none, electron: none, monitor: none },
      health: { ...snapshot.health, native: { ...health, status } },
      processes: [],
    },
  };
  await show();
  expect(text()).not.toMatch(/0\.0%|0 B|0 starts/);
  expect(text()).toContain("–");
  expect(text()).toContain(
    status === "unavailable"
      ? "The native process monitor is not running."
      : "Waiting for the native process monitor.",
  );
  expect(document.querySelector("table")).toBeNull();
});

it("says that a process has ended already when a signal comes too late", async () => {
  h.telemetry = { data: snapshot };
  h.signal.mockResolvedValue({
    _tag: "Success",
    value: { signaled: false, message: Option.some("Process 4321 has ended already.") },
  });
  await show();
  await act(async () => document.querySelector<HTMLElement>('[aria-label="Send SIGINT"]')!.click());
  expect(h.toast).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ type: "info", title: "Process already ended" }),
  );
});
