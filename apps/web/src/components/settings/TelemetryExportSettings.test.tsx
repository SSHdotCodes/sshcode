import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { deferred } from "../../test/deferred";
import { act, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const { state, updateSettings, check } = vi.hoisted(() => ({
  state: { observability: {} as typeof DEFAULT_SERVER_SETTINGS.observability },
  updateSettings: vi.fn().mockResolvedValue({ _tag: "Success", value: undefined }),
  check: vi.fn().mockResolvedValue({ _tag: "Success", value: { _tag: "Accepted", latencyMs: 2 } }),
}));

vi.mock("@effect/atom-react", () => ({ useAtomValue: () => true }));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    updateSettings: "updateSettings",
    checkOtlpEndpoint: { permissionAtom: () => null },
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => (command === "updateSettings" ? updateSettings : check),
}));
vi.mock("./SettingsScopeContext", () => ({
  useSettingsScope: () => ({
    scope: { kind: "environment" },
    environment: {
      environmentId: "env",
      label: "MAC1",
      serverConfig: { environment: { capabilities: { otlpEndpointCheck: true } } },
    },
  }),
}));
vi.mock("./useScopedSettings", () => ({
  useScopedSettings: (select: (settings: typeof state) => unknown) => select(state),
}));
vi.mock("./settingsLayout", () => ({
  SettingsSection: ({ children }: { children: ReactNode }) => <section>{children}</section>,
}));

import { TelemetryExportSettings } from "./TelemetryExportSettings";

let renderer: ReactTestRenderer | null = null;
afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = null;
  updateSettings.mockClear();
  check
    .mockReset()
    .mockResolvedValue({ _tag: "Success", value: { _tag: "Accepted", latencyMs: 2 } });
  vi.useRealTimers();
});

const type = (id: string, value: string) =>
  act(() => renderer!.root.findByProps({ id }).props.onChange({ target: { value } }));

describe("TelemetryExportSettings", () => {
  it("lets a new endpoint be checked while the old one waits, and shows a failed check", async () => {
    vi.useFakeTimers();
    const old = deferred<unknown>();
    check
      .mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()));
    state.observability = {
      ...DEFAULT_SERVER_SETTINGS.observability,
      otlpTracesUrl: "https://old.invalid",
    };
    await act(() => {
      renderer = create(<TelemetryExportSettings />);
    });
    const test = () =>
      renderer!.root.findAllByType("button").find((b) => b.props.children === "Test")!;
    expect(test().props.disabled).toBe(true);
    await type("otlpTracesUrl", "https://new.invalid");
    expect(test().props.disabled).toBe(false);
    await act(async () => test().props.onClick());
    const shown = () => JSON.stringify(renderer!.toJSON());
    expect(shown()).toContain("Check failed");
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    await act(async () =>
      old.resolve({ _tag: "Success", value: { _tag: "Accepted", latencyMs: 40_000 } }),
    );
    expect(shown()).toContain("Check failed");
    expect(shown()).not.toContain("Connected");
    await act(() => renderer!.update(<TelemetryExportSettings key="reload" />));
    expect(renderer!.root.findByProps({ id: "otlpTracesUrl" }).props.value).toBe(
      "https://old.invalid",
    );
  });

  it("keeps an unconfirmed endpoint change visible with a warning", async () => {
    state.observability = DEFAULT_SERVER_SETTINGS.observability;
    updateSettings.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()));
    await act(() => {
      renderer = create(<TelemetryExportSettings />);
    });
    await type("otlpLogsUrl", "https://logs.invalid");
    await act(() => renderer!.root.findByType("form").props.onSubmit({ preventDefault() {} }));
    expect(renderer!.root.findByProps({ role: "status" }).children.join("")).toContain(
      "Save not confirmed",
    );
    expect(renderer!.root.findByProps({ id: "otlpLogsUrl" }).props.value).toBe(
      "https://logs.invalid",
    );
  });

  it("does not resend a field the user restored after another client changed it", async () => {
    state.observability = {
      ...DEFAULT_SERVER_SETTINGS.observability,
      otlpTracesUrl: "http://old/v1/traces",
    };
    await act(() => {
      renderer = create(<TelemetryExportSettings />);
    });

    await type("otlpTracesUrl", "http://draft/v1/traces");
    await type("otlpTracesUrl", "http://old/v1/traces");
    // Another client saves a new traces endpoint.
    state.observability = { ...state.observability, otlpTracesUrl: "http://other/v1/traces" };
    await act(() => renderer!.update(<TelemetryExportSettings />));
    await type("otlpMetricsUrl", "http://new/v1/metrics");
    await act(() => renderer!.root.findByType("form").props.onSubmit({ preventDefault() {} }));

    expect(updateSettings).toHaveBeenCalledWith({
      environmentId: "env",
      input: { patch: { observability: { otlpMetricsUrl: "http://new/v1/metrics" } } },
    });
  });
});
