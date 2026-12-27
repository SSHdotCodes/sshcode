import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ExecutionEnvironmentDescriptor } from "./environment.ts";
import {
  OtlpEndpointCheckInput,
  resolveEnvironmentMachineKind,
  ServerConfig,
  ServerObservability,
  ServerProvider,
  ServerProviders,
  ServerUpsertKeybindingResult,
  activeProviderFailure,
  lastingFailure,
  rememberedAccountFailure,
} from "./server.ts";
import { ServerSettings } from "./settings.ts";

const decodeServerProvider = Schema.decodeUnknownSync(ServerProvider);
const decodeServerProviders = Schema.decodeUnknownSync(ServerProviders);
const decodeServerObservability = Schema.decodeUnknownSync(ServerObservability);
const decodeUpsertKeybindingResult = Schema.decodeUnknownSync(ServerUpsertKeybindingResult);
const decodeAvailableEditors = Schema.decodeUnknownSync(ServerConfig.fields.availableEditors);

const baseProviderSnapshot = {
  instanceId: "codex",
  driver: "codex",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-10T00:00:00.000Z",
  models: [],
};

describe("ServerProvider", () => {
  it.each([
    "billing_error",
    "subscription_error",
    "authentication_error",
    "permission_error",
  ] as const)("decodes and expires %s account health", (kind) => {
    const recentFailure = {
      kind,
      message: "Account unavailable.",
      occurredAt: "2026-11-08T12:00:00.000Z",
      resetAt: "2026-11-08T13:00:00.000Z",
    };
    const parsed = decodeServerProvider({ ...baseProviderSnapshot, recentFailure });
    expect(parsed.recentFailure).toEqual(recentFailure);
    expect(activeProviderFailure(parsed, Date.parse(recentFailure.resetAt) - 1)).toEqual(
      recentFailure,
    );
    expect(activeProviderFailure(parsed, Date.parse(recentFailure.resetAt))).toBeNull();
  });
  it("keeps a recheck deadline on the wire without presenting it as a provider reset", () => {
    const limited = {
      kind: "usage_limit",
      message: "Limit reached",
      occurredAt: "2026-11-08T12:00:00.000Z",
      resetAt: "2026-11-08T12:05:00.000Z",
    };
    const deadline = Date.parse(limited.resetAt);
    const retry = decodeServerProvider({
      ...baseProviderSnapshot,
      recentFailure: { ...limited, resetIsRecheck: true },
    });
    expect(retry.recentFailure?.resetAt).toBe(limited.resetAt);
    expect(activeProviderFailure(retry, deadline - 1)?.kind).toBe("usage_limit");
    expect(activeProviderFailure(retry, deadline - 1)?.resetAt).toBeUndefined();
    expect(activeProviderFailure(retry, deadline)).toBeNull();

    const known = decodeServerProvider({ ...baseProviderSnapshot, recentFailure: limited });
    expect(activeProviderFailure(known, deadline - 1)?.resetAt).toBe(limited.resetAt);
  });

  it.each([undefined, true, false])("decodes workspace command discovery pending=%s", (pending) => {
    const workspace = {
      cwd: "/workspace/project",
      checkedAt: baseProviderSnapshot.checkedAt,
      slashCommands: [{ name: "compact" }],
      ...(pending === undefined ? {} : { slashCommandsPending: pending }),
      skills: [{ name: "project", path: "/workspace/project/SKILL.md", enabled: true }],
    };
    const parsed = decodeServerProvider({
      ...baseProviderSnapshot,
      workspaceSnapshots: [workspace],
    });
    expect(parsed.workspaceSnapshots).toEqual([workspace]);
  });

  it("defaults capability arrays when decoding provider snapshots", () => {
    const parsed = decodeServerProvider({
      instanceId: "codex",
      driver: "codex",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: {
        status: "authenticated",
      },
      checkedAt: "2026-04-10T00:00:00.000Z",
      supportedRuntimeModes: ["approval-required", "future-mode", "full-access"],
      models: [],
    });

    expect(parsed.slashCommands).toEqual([]);
    expect(parsed.skills).toEqual([]);
    expect(parsed.supportedRuntimeModes).toEqual(["approval-required", "full-access"]);
    expect(parsed.versionAdvisory).toBeUndefined();
    expect(parsed.updateState).toBeUndefined();
  });

  it("defaults one-click update support when decoding older advisory snapshots", () => {
    const parsed = decodeServerProvider({
      instanceId: "codex",
      driver: "codex",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: {
        status: "authenticated",
      },
      checkedAt: "2026-04-10T00:00:00.000Z",
      models: [],
      versionAdvisory: {
        status: "behind_latest",
        currentVersion: "1.0.0",
        latestVersion: "1.0.1",
        updateCommand: "npm install -g @openai/codex@latest",
        checkedAt: "2026-04-10T00:00:00.000Z",
        message: "Update available.",
      },
    });

    expect(parsed.versionAdvisory?.canUpdate).toBe(false);
  });

  it("decodes continuation group metadata", () => {
    const parsed = decodeServerProvider({
      instanceId: "codex_personal",
      driver: "codex",
      continuation: { groupKey: "codex:home:/Users/julius/.codex" },
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: {
        status: "authenticated",
      },
      checkedAt: "2026-04-10T00:00:00.000Z",
      models: [],
    });

    expect(parsed.continuation?.groupKey).toBe("codex:home:/Users/julius/.codex");
  });

  it("decodes optional legacy model metadata", () => {
    const parsed = decodeServerProvider({
      instanceId: "codex",
      driver: "codex",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-04-10T00:00:00.000Z",
      models: [
        {
          slug: "gpt-5.4",
          name: "GPT-5.4",
          isCustom: false,
          isLegacy: true,
          capabilities: null,
        },
      ],
    });

    expect(parsed.models[0]?.isLegacy).toBe(true);
  });
});

describe("server config forward compatibility", () => {
  it("drops config issues with kinds this build does not know", () => {
    const parsed = decodeUpsertKeybindingResult({
      keybindings: [],
      issues: [
        { kind: "keybindings.invalid-entry", message: "Bad entry", index: 2 },
        { kind: "keybindings.future-issue", message: "From a newer server" },
      ],
    });

    expect(parsed.issues).toEqual([
      { kind: "keybindings.invalid-entry", message: "Bad entry", index: 2 },
    ]);
  });

  it("drops editor ids this build does not know", () => {
    const parsed = decodeAvailableEditors(["zed", "some-future-editor", "vscode"]);

    expect(parsed).toEqual(["zed", "vscode"]);
  });

  // A provider status this build has never seen (a new ServerProviderState,
  // ServerProviderAuthStatus, etc. member) previously failed the whole
  // `providers` array, taking every other provider down with it and, since
  // `providers` sits inside `ServerConfig`, failing the whole config decode —
  // an older client would drop its connection over one provider it can't
  // render. Dropping just that element keeps every other provider working.
  it("drops providers this build cannot decode instead of failing the whole array", () => {
    const decodedBase = decodeServerProvider(baseProviderSnapshot);

    const parsed = decodeServerProviders([
      baseProviderSnapshot,
      { ...baseProviderSnapshot, instanceId: "future", status: "some-future-status" },
    ]);

    expect(parsed).toEqual([decodedBase]);
  });

  it("drops usage windows this build cannot decode instead of failing the provider", () => {
    const parsed = decodeServerProvider({
      ...baseProviderSnapshot,
      usageLimits: {
        checkedAt: "2026-04-10T00:00:00.000Z",
        windows: [
          { id: "primary", kind: "session", label: "Session", usedPercent: 12 },
          { id: "future", kind: "some-future-kind", label: "Future", usedPercent: 1 },
          { id: "bad", kind: "weekly", label: "Weekly", usedPercent: 120 },
        ],
      },
    });

    expect(parsed.usageLimits?.windows).toEqual([
      { id: "primary", kind: "session", label: "Session", usedPercent: 12 },
    ]);
  });
});

describe("ServerObservability", () => {
  it("reads a server from before the log signal as exporting no logs", () => {
    const parsed = decodeServerObservability({
      logsDirectoryPath: "/tmp/t3/logs",
      localTracingEnabled: true,
      otlpTracesUrl: "https://collector.example.com/v1/traces",
      otlpTracesEnabled: true,
      otlpMetricsEnabled: false,
    });

    expect(parsed.otlpLogsEnabled).toBe(false);
    expect(parsed.otlpLogsUrl).toBeUndefined();
  });
});

describe("resolveEnvironmentMachineKind", () => {
  const decodeDescriptor = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor);
  const decodeSettings = Schema.decodeUnknownSync(ServerSettings);
  const descriptor = (platform: Record<string, unknown>) =>
    decodeDescriptor({
      environmentId: "env-1",
      label: "Box",
      platform: { os: "linux", arch: "x64", ...platform },
      serverVersion: "1.0.0",
      capabilities: {},
    });

  it("prefers the user's pick over what the server detected", () => {
    expect(
      resolveEnvironmentMachineKind({
        environment: descriptor({ machine: "mac-mini" }),
        settings: decodeSettings({ environmentIcon: "laptop" }),
      }),
    ).toBe("laptop");
  });

  it("uses detection when nothing is picked", () => {
    expect(
      resolveEnvironmentMachineKind({
        environment: descriptor({ machine: "mac-mini" }),
        settings: decodeSettings({}),
      }),
    ).toBe("mac-mini");
  });

  it("uses detection from a bare descriptor before connecting", () => {
    expect(resolveEnvironmentMachineKind({ environment: descriptor({ machine: "laptop" }) })).toBe(
      "laptop",
    );
  });

  it("falls back to a server for older servers and before connect", () => {
    expect(
      resolveEnvironmentMachineKind({
        environment: descriptor({}),
        settings: decodeSettings({}),
      }),
    ).toBe("server");
    expect(resolveEnvironmentMachineKind(null)).toBe("server");
  });

  it("drops a machine kind this build does not know instead of failing the descriptor", () => {
    const parsed = descriptor({ machine: "toaster" });

    expect(parsed.platform.machine).toBeUndefined();
    expect(
      resolveEnvironmentMachineKind({ environment: parsed, settings: decodeSettings({}) }),
    ).toBe("server");
  });

  it("reads a computer whose newer server uses words this build does not know", () => {
    const parsed = decodeDescriptor({
      environmentId: "env-1",
      label: "Box",
      platform: { os: "haiku", arch: "riscv64" },
      serverVersion: "9.0.0",
      capabilities: {
        repositoryIdentity: true,
        serverSelfUpdate: "app-store",
        threadLinksRemoteInvites: "paused",
      },
    });

    expect(parsed.platform).toMatchObject({ os: "unknown", arch: "other" });
    expect(parsed.capabilities.repositoryIdentity).toBe(true);
    expect(parsed.capabilities.serverSelfUpdate).toBeUndefined();
    expect(parsed.capabilities.threadLinksRemoteInvites).toBeUndefined();
  });
});

describe("OtlpEndpointCheckInput", () => {
  const decode = Schema.decodeUnknownSync(OtlpEndpointCheckInput);

  it("accepts HTTP receivers only", () => {
    expect(decode({ signal: "traces", url: "https://collector.example.com/v1/traces" }).url).toBe(
      "https://collector.example.com/v1/traces",
    );
    for (const url of ["data:text/plain,ok", "file:///etc/hosts", "collector:4318/v1/traces"]) {
      expect(() => decode({ signal: "traces", url })).toThrow();
    }
  });
});

describe("scheduled message capability", () => {
  const decode = Schema.decodeUnknownSync(
    Schema.Struct({ scheduledMessages: ServerConfig.fields.scheduledMessages }),
  );
  it("leaves older environments unsupported instead of defaulting on", () => {
    expect(decode({})).toEqual({});
    expect(decode({ scheduledMessages: true })).toEqual({ scheduledMessages: true });
    expect(decode({ scheduledMessages: false })).toEqual({ scheduledMessages: false });
  });
});

it("remembers a refused key of one maker for its own models only", () => {
  const provider = decodeServerProvider({
    ...baseProviderSnapshot,
    recentFailure: {
      kind: "authentication_error",
      message: "Signed out.",
      occurredAt: "2026-11-17T16:00:00.000Z",
      resetAt: "2026-11-17T17:00:00.000Z",
      onlyModels: ["deepseek/chat"],
    },
  });
  expect(rememberedAccountFailure(provider)).toBeNull();
  expect(rememberedAccountFailure(provider, "openrouter/coder")).toBeNull();
  expect(rememberedAccountFailure(provider, "deepseek/chat")).toBe(provider.recentFailure);
  expect(lastingFailure(provider)).toBe(provider.recentFailure);
});

it("decodes model-scoped limits and treats older failures as account-wide", () => {
  const failure = {
    kind: "usage_limit",
    message: "Limit reached.",
    occurredAt: "2026-11-17T16:00:00.000Z",
    resetAt: "2026-11-19T16:00:00.000Z",
  };
  const now = Date.parse(failure.occurredAt);
  const scoped = decodeServerProvider({
    ...baseProviderSnapshot,
    recentFailure: { ...failure, modelIds: ["fable"] },
  });
  expect(activeProviderFailure(scoped, now)).toBeNull();
  expect(activeProviderFailure(scoped, now, "opus")).toBeNull();
  expect(activeProviderFailure(scoped, now, "fable")?.modelIds).toEqual(["fable"]);
  expect(activeProviderFailure(scoped, Date.parse(failure.resetAt), "fable")).toBeNull();
  expect(
    activeProviderFailure(
      decodeServerProvider({ ...baseProviderSnapshot, recentFailure: failure }),
      now,
      "opus",
    ),
  ).not.toBeNull();
  for (const kind of ["billing_error", "subscription_error", "authentication_error"]) {
    const global = decodeServerProvider({
      ...baseProviderSnapshot,
      recentFailure: { ...failure, kind, modelIds: ["fable"] },
    });
    expect(activeProviderFailure(global, now, "opus")?.kind).toBe(kind);
  }
});
