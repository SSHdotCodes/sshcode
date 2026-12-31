// @vitest-environment jsdom
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const h = vi.hoisted(() => ({
  answers: {} as Record<string, { data: unknown; error: string | null }>,
  confirm: vi.fn(),
  signal: vi.fn(),
  toast: vi.fn(),
}));

vi.mock("../../state/session", () => ({
  environmentSession: { sessionStateAtom: () => "session" },
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    traceDiagnostics: () => "traces",
    processDiagnostics: () => "processes",
    processResourceHistory: () => "resources",
    signalProcess: {},
  },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (query: string) => ({
    data: null,
    error: null,
    isPending: false,
    refresh: vi.fn(),
    ...h.answers[query],
  }),
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => h.signal }));
vi.mock("../ui/toast", () => ({ toastManager: { add: h.toast } }));
vi.mock("../../localApi", () => ({ ensureLocalApi: () => ({ dialogs: { confirm: h.confirm } }) }));
vi.mock("../../editorPreferences", () => ({ useOpenInPreferredEditor: () => vi.fn() }));
vi.mock("@t3tools/client-runtime/state/usage-access", () => ({
  resolveUsageAccess: () => ({ canReadDiagnostics: true }),
}));
vi.mock("./ResourceTelemetryDiagnostics", () => ({ ResourceTelemetryDiagnostics: () => null }));
vi.mock("./TelemetryExportSettings", () => ({ TelemetryExportSettings: () => null }));
vi.mock("./settingsLayout", async (importOriginal) => {
  const { SettingsPageContainer, SettingsSection } =
    await importOriginal<typeof import("./settingsLayout")>();
  return { SettingsPageContainer, SettingsSection, useRelativeTimeTick: () => Date.now() };
});
vi.mock("./SettingsScopeContext", () => ({
  useSettingsScope: () => ({
    environment: {
      environmentId: "computer",
      connection: { phase: "connected", error: null },
      serverConfig: { settings: DEFAULT_SERVER_SETTINGS },
    },
  }),
  useOptionalSettingsScope: () => null,
}));
vi.mock("@tanstack/react-router", () => ({
  useLocation: () => "",
  useNavigate: () => () => undefined,
}));

import { DiagnosticsSettingsPanel } from "./DiagnosticsSettings";

let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  h.confirm.mockReset().mockResolvedValue(false);
  h.signal.mockReset();
  h.toast.mockReset();
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
const show = () => act(async () => root.render(<DiagnosticsSettingsPanel />));
const text = () => document.body.textContent;

it("doesn't say nothing was found when nothing could be read", async () => {
  const lost = { data: null, error: "The connection was lost." };
  h.answers = { traces: lost, processes: lost, resources: lost };
  await show();
  expect(text()).toContain("The connection was lost.");
  expect(text()).toContain("Live processes could not be read.");
  expect(text()).toContain("Resource samples could not be read.");
  expect(document.querySelector("table")).toBeNull();
  expect(text()).toContain("Traces could not be read.");
  expect(text()).not.toMatch(/No [a-z ]+ found/);
  expect(text()).not.toContain("Checking");
});

/** What the live process table reads. */
const processes = (...pids: readonly number[]) => ({
  error: null,
  data: {
    serverPid: 1,
    readAt: DateTime.makeUnsafe(0),
    processCount: pids.length,
    totalRssBytes: 1,
    totalCpuPercent: 1,
    error: Option.none<{ message: string }>(),
    processes: pids.map((pid) => ({
      pid,
      startTimeMs: 1,
      command: "/usr/local/bin/codex app-server",
      depth: 0,
      childPids: [],
      cpuPercent: 1,
      rssBytes: 1,
    })),
  },
});
const pressKill = (signal = "SIGKILL") =>
  act(async () => document.querySelector<HTMLElement>(`[aria-label="Send ${signal}"]`)!.click());

it("names the process in the question before it is killed", async () => {
  h.answers = { processes: processes(4321) };
  await show();
  await pressKill();
  expect(h.confirm.mock.lastCall?.[0]).toContain("codex (process 4321)");
});

it("says that a process has ended already, also when it ends while the question is open", async () => {
  h.answers = { processes: processes(4321) };
  h.signal.mockResolvedValue({
    _tag: "Success",
    value: { signaled: false, message: Option.some("Process 4321 has ended already.") },
  });
  await show();
  await pressKill("SIGINT");
  const ended = expect.objectContaining({ type: "info", title: "Process already ended" });
  expect(h.toast).toHaveBeenCalledTimes(1);
  expect(h.toast).toHaveBeenLastCalledWith(ended);

  h.confirm.mockImplementation(async () => {
    h.answers = { processes: processes() };
    await show();
    return true;
  });
  await pressKill();
  expect(h.toast).toHaveBeenCalledTimes(2);
  expect(h.toast).toHaveBeenLastCalledWith(ended);
  expect(h.signal).toHaveBeenCalledTimes(1);
});

const noTraces = {
  readAt: DateTime.makeUnsafe(0),
  recordCount: 0,
  failureCount: 0,
  slowSpanCount: 0,
  slowSpanThresholdMs: 1,
  parseErrorCount: 0,
  partialFailure: Option.none(),
  error: Option.none(),
  latestFailures: [],
  commonFailures: [],
  slowestSpans: [],
  topSpansByCount: [],
  latestWarningAndErrorLogs: [],
};
it("shows no zeros for what could not be read", async () => {
  const unread = Option.some({ message: "The process monitor did not start." });
  const { data } = processes();
  h.answers = {
    traces: { error: null, data: { ...noTraces, error: unread } },
    processes: {
      error: null,
      data: { ...data, totalRssBytes: 0, totalCpuPercent: 0, error: unread },
    },
    resources: { data: null, error: "The connection was lost." },
  };
  await show();
  const value = (label: string) =>
    [...document.querySelectorAll("span")].find((span) => span.textContent === label)!
      .parentElement!.nextElementSibling!.textContent;
  for (const label of ["Child Processes", "CPU", "Memory", "Samples", "Spans", "Failures"])
    expect([label, value(label)]).toEqual([label, "–"]);
  expect(value("Server PID")).toBe("1");
});

it("keeps no old row on screen after a refresh when two were the same", async () => {
  const ids = { traceId: "trace", spanId: "span" };
  const read = (...words: readonly string[]) => ({
    traces: {
      error: null,
      data: {
        ...noTraces,
        latestWarningAndErrorLogs: words.map((message) => ({
          ...ids,
          spanName: "keybindings.load",
          level: "WARN",
          message,
          seenAt: DateTime.makeUnsafe(0),
        })),
        slowestSpans: words.map((name) => ({
          ...ids,
          name: `span of ${name}`,
          durationMs: 1,
          endedAt: DateTime.makeUnsafe(0),
        })),
      },
    },
  });
  h.answers = read("old", "old");
  await show();
  expect(text()?.match(/span of old/g)).toHaveLength(2);
  h.answers = read("new");
  await show();
  expect(text()).toContain("span of new");
  expect(text()).not.toMatch(/(span of |load)old/);
});
