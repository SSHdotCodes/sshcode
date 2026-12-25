import * as NodeAssert from "node:assert/strict";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { ProviderDriverKind, ProviderInstanceId, ServerProviders } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { beforeEach } from "vite-plus/test";

import type { ServerProviderDraft } from "@t3tools/provider-core/server/snapshotProbe";

import { OpenCodeSettings } from "../settings.ts";
import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import * as OpenCodeServerOwner from "./OpenCodeServerOwner.ts";
import {
  checkOpenCodeProviderStatus,
  loadOpenCode2Workspace,
  makeOpenCode2ModelLoader,
  nameBrokenOpenCodeConfig,
  type OpenCode2Model,
  type OpenCode2Workspace,
  openCode2CommandsToServerProviderSlashCommands,
  openCode2SkillsToServerProviderSkills,
  openCodeCommandsToServerProviderSlashCommands,
} from "./status.ts";
import { readOpenCodeGoUsageLimits } from "./usageLimits.ts";
import { probeOpenCodeRuntime } from "./versionProbe.ts";
import {
  OPENCODE_1_RESPONSES,
  OPENCODE_2_RESPONSES,
  replayOpenCodeServer,
} from "./probeResponses.fixture.ts";
const decodeOpenCodeSettings = Schema.decodeSync(OpenCodeSettings);
const encodeProviders = Schema.encodeSync(ServerProviders);

const DEFAULT_VERSION_STDOUT = "opencode 1.14.19\n";

it.effect("reads Go limits with the instance's XDG credentials and preserves reset times", () =>
  Effect.gen(function* () {
    const resetsAt = "2026-09-17T12:00:00.000Z";
    const limits = yield* readOpenCodeGoUsageLimits({
      enabled: true,
      serverUrl: "",
      environment: { XDG_DATA_HOME: "/instance/data", OPENCODE_API_KEY: "env-key" },
    }).pipe(
      Effect.provideService(
        FileSystem.FileSystem,
        FileSystem.makeNoop({
          readFileString: (path) => {
            NodeAssert.equal(path, "/instance/data/opencode/auth.json");
            return Effect.succeed(
              JSON.stringify({ "opencode-go": { type: "api", key: "instance-key" } }),
            );
          },
        }),
      ),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          NodeAssert.equal(request.url, "https://opencode.ai/zen/go/v1/usage");
          NodeAssert.equal(request.headers.authorization, "Bearer instance-key");
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                usage: {
                  rolling: { percent: 0, resetsAt },
                  weekly: { percent: 10, resetsAt },
                  monthly: { percent: 125, resetsAt },
                },
              }),
            ),
          );
        }),
      ),
      Effect.provide(NodeServices.layer),
    );
    NodeAssert.equal(limits.unavailable, undefined);
    NodeAssert.equal(
      limits.credentialFingerprint,
      // SHA-256 of "opencode-go\0instance-key".
      "aba48e85c981a8edc1c9fb4575121accc7235fa55d0f8689f66f153de5566a37",
    );
    NodeAssert.deepEqual(
      limits.windows.map(({ kind, usedPercent, resetsAt: reset }) => ({
        kind,
        usedPercent,
        reset,
      })),
      [
        { kind: "session", usedPercent: 0, reset: resetsAt },
        { kind: "weekly", usedPercent: 10, reset: resetsAt },
        { kind: "monthly", usedPercent: 100, reset: resetsAt },
      ],
    );
  }),
);

it.effect("does not read local credentials for external or disabled OpenCode instances", () =>
  Effect.gen(function* () {
    for (const settings of [
      { enabled: true, serverUrl: "https://remote.example" },
      { enabled: false, serverUrl: "" },
    ]) {
      const limits = yield* readOpenCodeGoUsageLimits({ ...settings, environment: {} }).pipe(
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.makeNoop({
            readFileString: () => Effect.die("unexpected credential read"),
          }),
        ),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("unexpected usage request")),
        ),
        Effect.provide(NodeServices.layer),
      );
      NodeAssert.equal(limits.unavailable?.reason, "unsupported");
    }
  }),
);

it.effect("keeps Go entitlement absence distinct from failed or malformed usage responses", () =>
  Effect.gen(function* () {
    for (const [status, reason, message] of [
      [403, "unsupported", undefined],
      [401, "probeFailed", "OpenCode Go rejected the saved key. Sign in to OpenCode Go again."],
      [200, "probeFailed", "OpenCode Go could not read usage."],
    ] as const) {
      const limits = yield* readOpenCodeGoUsageLimits({
        enabled: true,
        serverUrl: "",
        environment: {
          OPENCODE_AUTH_CONTENT: '{"opencode-go":{"type":"api","key":"inline-key"}}',
        },
      }).pipe(
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.makeNoop({
            readFileString: () => Effect.die("inline credentials must bypass disk"),
          }),
        ),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({}, { status }))),
          ),
        ),
        Effect.provide(NodeServices.layer),
      );
      NodeAssert.equal(limits.unavailable?.reason, reason);
      NodeAssert.equal(limits.unavailable?.message, message);
      NodeAssert.equal(limits.credentialFingerprint, undefined);
      NodeAssert.deepEqual(limits.windows, []);
    }
  }),
);

/**
 * The legacy `OpenCodeProviderLive` Layer + `OpenCodeProvider` service tag
 * are deleted. The snapshot-producing logic they wrapped now lives in the
 * standalone `checkOpenCodeProviderStatus(settings, cwd)` Effect, which
 * drivers call directly when building their per-instance snapshot
 * `ManagedServerProvider`. Tests mirror that shape: build a settings payload,
 * invoke the check, assert on the returned snapshot.
 */

const runtimeMock = {
  state: {
    runVersionError: null as Error | null,
    runVersionPending: false,
    versionStdout: DEFAULT_VERSION_STDOUT,
    inventoryError: null as Error | null,
    connectionError: null as Error | null,
    inventoryCwd: null as string | null,
    outputLimits: new Map<string, number>(),
    closeCalls: 0,
    sdkClientInputs: [] as Array<{
      baseUrl: string;
      directory: string;
      serverPassword?: string;
    }>,
    inventory: {
      providerList: { connected: [] as string[], all: [] as unknown[], default: {} },
      agents: [] as unknown[],
      skills: [] as unknown[],
    } as unknown,
  },
  reset() {
    this.state.runVersionError = null;
    this.state.runVersionPending = false;
    this.state.versionStdout = DEFAULT_VERSION_STDOUT;
    this.state.inventoryError = null;
    this.state.connectionError = null;
    this.state.inventoryCwd = null;
    this.state.outputLimits.clear();
    this.state.closeCalls = 0;
    this.state.sdkClientInputs.length = 0;
    this.state.inventory = {
      providerList: { connected: [], all: [] as unknown[], default: {} },
      agents: [] as unknown[],
      skills: [] as unknown[],
    };
  },
};

const OpenCodeRuntimeTestDouble: OpenCodeRuntime.OpenCodeRuntime["Service"] = {
  startOpenCodeServerProcess: ({ serverPassword, environment }) =>
    Effect.gen(function* () {
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          runtimeMock.state.closeCalls += 1;
        }),
      );
      const effectiveServerPassword = OpenCodeRuntime.resolveOpenCodeServerPassword({
        external: false,
        ...(serverPassword !== undefined ? { serverPassword } : {}),
        ...(environment !== undefined ? { environment } : {}),
      });
      return {
        url: "http://127.0.0.1:4301",
        ...(effectiveServerPassword !== undefined
          ? { serverPassword: effectiveServerPassword }
          : {}),
        version: "1.14.19",
        isRunning: Effect.succeed(true),
        exitCode: Effect.never,
      };
    }),
  connectToOpenCodeServer: ({ serverUrl, serverPassword }) =>
    Effect.gen(function* () {
      if (runtimeMock.state.connectionError) {
        return yield* new OpenCodeRuntime.OpenCodeRuntimeError({
          operation: "global.health",
          detail: runtimeMock.state.connectionError.message,
          cause: runtimeMock.state.connectionError,
        });
      }
      if (!serverUrl) {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            runtimeMock.state.closeCalls += 1;
          }),
        );
      }
      return {
        url: serverUrl ?? "http://127.0.0.1:4301",
        ...(serverPassword ? { serverPassword } : {}),
        version: "1.14.19",
        exitCode: null,
        external: Boolean(serverUrl),
      };
    }),
  runOpenCodeCommand: () =>
    runtimeMock.state.runVersionPending
      ? Effect.never
      : runtimeMock.state.runVersionError
        ? Effect.fail(
            new OpenCodeRuntime.OpenCodeRuntimeError({
              operation: "runOpenCodeCommand",
              detail: runtimeMock.state.runVersionError.message,
              cause: runtimeMock.state.runVersionError,
            }),
          )
        : Effect.succeed({ stdout: runtimeMock.state.versionStdout, stderr: "", code: 0 }),
  createOpenCodeSdkClient: (input) => {
    runtimeMock.state.sdkClientInputs.push(input);
    return {} as unknown as ReturnType<
      OpenCodeRuntime.OpenCodeRuntime["Service"]["createOpenCodeSdkClient"]
    >;
  },
  loadOpenCodeInventory: () =>
    runtimeMock.state.inventoryError
      ? Effect.fail(
          new OpenCodeRuntime.OpenCodeRuntimeError({
            operation: "loadOpenCodeInventory",
            detail: runtimeMock.state.inventoryError.message,
            cause: runtimeMock.state.inventoryError,
          }),
        )
      : Effect.succeed(runtimeMock.state.inventory as OpenCodeRuntime.OpenCodeInventory),
  loadInventoryFromCli: ({ cwd }) => {
    runtimeMock.state.inventoryCwd = cwd;
    return runtimeMock.state.inventoryError
      ? Effect.fail(
          new OpenCodeRuntime.OpenCodeRuntimeError({
            operation: "loadInventoryFromCli",
            detail: runtimeMock.state.inventoryError.message,
            cause: runtimeMock.state.inventoryError,
          }),
        )
      : Effect.succeed(runtimeMock.state.inventory as OpenCodeRuntime.OpenCodeInventory);
  },
  loadOpenCodeSkills: () => Effect.succeed([]),
  loadSkillsFromCli: () => Effect.succeed([]),
};

beforeEach(() => {
  runtimeMock.reset();
});

it("keeps native and MCP commands while preserving compaction and separate skills", () => {
  NodeAssert.deepEqual(
    openCodeCommandsToServerProviderSlashCommands([
      { name: "review", description: "Review changes", source: "command", hints: ["$ARGUMENTS"] },
      { name: "review", source: "command", hints: [] },
      { name: "compact", source: "command", hints: [] },
      { name: "skill", source: "skill", hints: [] },
      { name: "mcp:search", source: "mcp", hints: ["query"] },
    ]).slice(1),
    [
      { name: "review", description: "Review changes", input: { hint: "$ARGUMENTS" } },
      { name: "mcp:search", input: { hint: "query" } },
    ],
  );
});

const layerTest = Layer.succeed(OpenCodeRuntime.OpenCodeRuntime, OpenCodeRuntimeTestDouble).pipe(
  Layer.provideMerge(NodeServices.layer),
);

const makeOpenCodeSettings = (overrides?: Partial<OpenCodeSettings>): OpenCodeSettings =>
  decodeOpenCodeSettings({
    enabled: true,
    binaryPath: "opencode",
    serverUrl: "",
    serverPassword: "",
    customModels: [],
    ...overrides,
  });

const checkProvider = Effect.fn("checkProvider")(function* (
  settings: OpenCodeSettings,
  cwd = process.cwd(),
  environment?: NodeJS.ProcessEnv,
  server = replayOpenCodeServer(OPENCODE_1_RESPONSES, settings.serverPassword),
  openCode2Models: Effect.Effect<
    ReadonlyArray<OpenCode2Model>,
    OpenCodeRuntime.OpenCodeRuntimeError
  > = Effect.succeed([]),
  fresh = true,
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const serverOwner = yield* OpenCodeServerOwner.make({
        binaryPath: settings.binaryPath,
        directory: cwd,
        ...(settings.serverPassword ? { serverPassword: settings.serverPassword } : {}),
        ...(environment ? { environment } : {}),
      });
      const probe = probeOpenCodeRuntime(settings, environment).pipe(
        Effect.provideService(HttpClient.HttpClient, server),
        Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, OpenCodeRuntimeTestDouble),
      );
      return yield* checkOpenCodeProviderStatus(
        settings,
        cwd,
        probe,
        openCode2Models.pipe(Effect.map((models) => ({ models, fresh }))),
        runtimeMock.state.outputLimits,
      ).pipe(Effect.provideService(OpenCodeServerOwner.OpenCodeServerOwner, serverOwner));
    }),
  );
});

it.layer(layerTest)("checkOpenCodeProviderStatus", (it) => {
  it.effect("keeps only usable 1.x output budgets from the latest connected models", () =>
    Effect.gen(function* () {
      const models = [
        { id: "large", limit: { context: 1_000_000, output: 128_000 } },
        { id: "small", limit: { context: 100_000, input: 92_000, output: 8_000 } },
        { id: "unknown", limit: { context: 128_000, output: 0 } },
        { id: "whole-window", limit: { context: 128_000, output: 128_000 } },
        { id: "overlap", limit: { context: 128_000, input: 96_000, output: 65_536 } },
      ].map((model) => ({ ...model, name: model.id }));
      runtimeMock.state.outputLimits.set("removed/old", 64_000);
      runtimeMock.state.inventory = {
        providerList: {
          connected: ["cloud"],
          all: [
            { id: "cloud", models },
            { id: "offline", models },
          ],
          default: {},
        },
        agents: [],
        skills: [],
      };
      yield* checkProvider(makeOpenCodeSettings());
      NodeAssert.deepEqual(
        [...runtimeMock.state.outputLimits],
        [
          ["cloud/large", 128_000],
          ["cloud/small", 8_000],
        ],
      );
    }),
  );

  it.effect("recovers when connected providers begin reporting models", () =>
    Effect.gen(function* () {
      runtimeMock.state.inventory = {
        providerList: {
          connected: ["example"],
          all: [{ id: "example", name: "Example", models: {} }],
          default: {},
        },
        agents: [],
        skills: [],
      };
      const empty = yield* checkProvider(makeOpenCodeSettings());
      NodeAssert.equal(empty.status, "warning");
      NodeAssert.equal(empty.auth.status, "unknown");
      runtimeMock.state.inventory = {
        providerList: {
          connected: ["example"],
          all: [
            {
              id: "example",
              name: "Example",
              models: { "live-model": { id: "live-model", name: "Live model", variants: {} } },
            },
          ],
          default: {},
        },
        agents: [],
        skills: [],
      };
      const ready = yield* checkProvider(makeOpenCodeSettings());
      NodeAssert.equal(ready.status, "ready");
      NodeAssert.equal(ready.auth.status, "authenticated");
      NodeAssert.deepEqual(ready.models[0]?.capabilities?.optionDescriptors, []);
      NodeAssert.deepEqual(
        ready.models.map((model) => model.slug),
        ["example/live-model"],
      );
    }),
  );
  it.effect("shows a codex-style missing binary message", () =>
    Effect.gen(function* () {
      runtimeMock.state.runVersionError = new Error("spawn opencode ENOENT");
      const snapshot = yield* checkProvider(makeOpenCodeSettings());

      NodeAssert.equal(snapshot.status, "error");
      NodeAssert.equal(snapshot.installed, false);
      NodeAssert.match(
        snapshot.message ?? "",
        /^OpenCode is not installed on this computer\. In a terminal here, run `.*opencode.*`, then refresh\.$/,
      );

      const elsewhere = yield* checkProvider(makeOpenCodeSettings({ binaryPath: "/opt/oc" }));
      NodeAssert.equal(
        elsewhere.message,
        "Could not find OpenCode at `/opt/oc`. Check its binary path in Settings › Providers.",
      );
    }),
  );

  it.effect("hides generic Effect.tryPromise text for local CLI probe failures", () =>
    Effect.gen(function* () {
      runtimeMock.state.runVersionError = new Error("An error occurred in Effect.tryPromise");
      const snapshot = yield* checkProvider(makeOpenCodeSettings());

      NodeAssert.equal(snapshot.status, "error");
      NodeAssert.equal(snapshot.installed, true);
      NodeAssert.equal(snapshot.message, "OpenCode could not be started.");
      NodeAssert.equal(snapshot.refreshing, undefined);
    }),
  );

  it.effect("times out a hanging local CLI version probe", () =>
    Effect.gen(function* () {
      runtimeMock.state.runVersionPending = true;
      const probeFiber = yield* checkProvider(makeOpenCodeSettings()).pipe(Effect.forkChild);

      yield* Effect.yieldNow;
      yield* TestClock.adjust("20 seconds");
      const snapshot = yield* Fiber.join(probeFiber);

      NodeAssert.equal(snapshot.status, "error");
      NodeAssert.equal(snapshot.installed, true);
      NodeAssert.equal(snapshot.message, "OpenCode took too long to say its version. Try again.");
      // Asked again soon; the account that worked with this program stays usable meanwhile.
      NodeAssert.equal(snapshot.refreshing, true);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("uses the OpenRouter model's configured effort and lists only enabled variants", () =>
    Effect.gen(function* () {
      runtimeMock.state.inventory = {
        providerList: {
          connected: ["openrouter"],
          all: [
            {
              id: "openrouter",
              name: "OpenRouter",
              models: {
                "inkling-2-mini": {
                  id: "inkling-2-mini",
                  name: "Inkling 2 Mini",
                  options: { reasoning: { effort: "high" } },
                  variants: {
                    none: {},
                    low: {},
                    medium: { disabled: true },
                    high: {},
                    xhigh: {},
                  },
                },
              },
            },
          ],
          default: {},
        },
        agents: [
          { name: "build", hidden: false, mode: "primary" },
          { name: "plan", hidden: false, mode: "primary" },
        ],
      };

      const snapshot = yield* checkProvider(makeOpenCodeSettings());
      const model = snapshot.models.find((entry) => entry.slug === "openrouter/inkling-2-mini");

      NodeAssert.ok(model);
      const variantDescriptor = model.capabilities?.optionDescriptors?.find(
        (descriptor) => descriptor.id === "variant" && descriptor.type === "select",
      );
      NodeAssert.ok(variantDescriptor && variantDescriptor.type === "select");
      NodeAssert.equal(
        variantDescriptor.options.find((option) => option.isDefault === true)?.id,
        "high",
      );
      NodeAssert.deepEqual(
        variantDescriptor.options.map((choice) => choice.id),
        ["none", "low", "high", "xhigh"],
      );
      const agentDescriptor = model.capabilities?.optionDescriptors?.find(
        (descriptor) => descriptor.id === "agent" && descriptor.type === "select",
      );
      NodeAssert.ok(agentDescriptor && agentDescriptor.type === "select");
      NodeAssert.equal(
        agentDescriptor.options.find((option) => option.isDefault === true)?.id,
        "build",
      );
    }),
  );

  it.effect("includes OpenCode skills in the provider snapshot", () =>
    Effect.gen(function* () {
      runtimeMock.state.inventory = {
        providerList: {
          connected: ["openai"],
          all: [
            {
              id: "openai",
              name: "OpenAI",
              models: {
                "gpt-5.4": {
                  id: "gpt-5.4",
                  name: "GPT-5.4",
                  variants: {},
                },
              },
            },
          ],
          default: {},
        },
        agents: [],
        skills: [
          {
            name: "openclaw-review",
            description: "Review OpenClaw workflow changes.",
            location: "/Users/test/.agents/skills/openclaw-review/SKILL.md",
          },
          {
            name: "openclaw-triage",
            description: "Triage OpenClaw routing issues.",
            location: "/Users/test/.agents/skills/openclaw-triage/SKILL.md",
          },
          {
            name: "missing-location",
            description: "This incomplete SDK row should be skipped.",
            location: "",
          },
        ],
      };

      const snapshot = yield* checkProvider(makeOpenCodeSettings());

      NodeAssert.deepEqual(
        snapshot.skills.map((skill) => ({
          name: skill.name,
          path: skill.path,
          enabled: skill.enabled,
          shortDescription: skill.shortDescription,
        })),
        [
          {
            name: "openclaw-review",
            path: "/Users/test/.agents/skills/openclaw-review/SKILL.md",
            enabled: true,
            shortDescription: "Review OpenClaw workflow changes.",
          },
          {
            name: "openclaw-triage",
            path: "/Users/test/.agents/skills/openclaw-triage/SKILL.md",
            enabled: true,
            shortDescription: "Triage OpenClaw routing issues.",
          },
        ],
      );
    }),
  );

  it.effect("loads local inventory from a scoped OpenCode server", () =>
    Effect.gen(function* () {
      yield* checkProvider(makeOpenCodeSettings({ serverPassword: "secret-password" }));

      NodeAssert.deepEqual(runtimeMock.state.sdkClientInputs, [
        {
          baseUrl: "http://127.0.0.1:4301",
          directory: process.cwd(),
          serverPassword: "secret-password",
        },
      ]);
      NodeAssert.equal(runtimeMock.state.closeCalls, 1);
      NodeAssert.equal(runtimeMock.state.inventoryCwd, null);
    }),
  );

  it.effect("lists a local OpenCode 2 binary's models in Full access only, never via 1.x", () =>
    Effect.gen(function* () {
      runtimeMock.state.versionStdout = "opencode v2.0.18\n";
      const snapshot = yield* checkProvider(
        makeOpenCodeSettings({ customModels: ["custom/unlisted"] }),
        process.cwd(),
        undefined,
        undefined,
        Effect.succeed([
          { providerID: "opencode", id: "big-pickle", name: "Big Pickle", variants: [] },
          {
            providerID: "opencode",
            id: "space-bunny-free",
            name: "Space Bunny Free",
            defaultVariant: "low",
            variants: [{ id: "low" }, { id: "medium" }, { id: "high" }],
          },
        ]),
      );

      NodeAssert.equal(snapshot.status, "ready");
      NodeAssert.equal(snapshot.version, "2.0.18");
      NodeAssert.deepEqual(snapshot.supportedRuntimeModes, [
        "approval-required",
        "auto-accept-edits",
        "auto",
        "full-access",
      ]);
      // Plan mode runs as OpenCode's plan agent, and every session can compact.
      NodeAssert.equal(snapshot.showInteractionModeToggle, true);
      NodeAssert.deepEqual(
        snapshot.slashCommands.map((command) => command.name),
        ["compact"],
      );
      NodeAssert.deepEqual(
        snapshot.models.map((model) => model.slug),
        ["opencode/big-pickle", "opencode/space-bunny-free", "custom/unlisted"],
      );
      const variant = snapshot.models.find((model) => model.slug === "opencode/space-bunny-free")
        ?.capabilities?.optionDescriptors?.[0];
      NodeAssert.deepEqual(
        variant?.type === "select" ? variant.options.map((option) => option.id) : [],
        ["low", "medium", "high"],
      );
      NodeAssert.equal(variant?.currentValue, "low");
      NodeAssert.ok(
        !snapshot.models
          .find((model) => model.isCustom)
          ?.capabilities?.optionDescriptors?.some((descriptor) => descriptor.id === "variant"),
      );
      NodeAssert.equal(runtimeMock.state.sdkClientInputs.length, 0);
    }),
  );

  it.effect("says so when an OpenCode 2 list is an old one, and keeps its models", () =>
    Effect.gen(function* () {
      runtimeMock.state.versionStdout = "opencode v2.0.18\n";
      const old = yield* checkProvider(
        makeOpenCodeSettings(),
        process.cwd(),
        undefined,
        undefined,
        Effect.succeed([
          { providerID: "opencode", id: "big-pickle", name: "Big Pickle", variants: [] },
        ]),
        false,
      );
      // Its models stay usable, but it does not read as just checked, and the
      // unknown sign-in keeps the timer checking again.
      NodeAssert.equal(old.status, "ready");
      NodeAssert.equal(old.auth.status, "unknown");
      NodeAssert.equal(
        old.message,
        "OpenCode was slow to answer, so these are the 1 model it listed before.",
      );
      NodeAssert.deepEqual(
        old.models.map((model) => model.slug),
        ["opencode/big-pickle"],
      );

      const none = yield* checkProvider(
        makeOpenCodeSettings(),
        process.cwd(),
        undefined,
        undefined,
        Effect.succeed([]),
        false,
      );
      NodeAssert.equal(none.status, "warning");
      NodeAssert.equal(
        none.message,
        "OpenCode is still starting, so its models are not listed yet.",
      );
    }),
  );

  it.effect("lists only the providers an instance is limited to", () =>
    Effect.gen(function* () {
      runtimeMock.state.versionStdout = "opencode v2.0.18\n";
      const snapshot = yield* checkProvider(
        makeOpenCodeSettings({ onlyProviders: ["blackwell-*", "studio-qwen"] }),
        process.cwd(),
        undefined,
        undefined,
        Effect.succeed([
          { providerID: "blackwell-glm", id: "glm-5.3-flash", name: "GLM 5.3 Flash", variants: [] },
          { providerID: "studio-qwen", id: "qwen3.8-27b", name: "Qwen3.8 27B", variants: [] },
          { providerID: "openrouter", id: "qwen/qwen3.8-27b", name: "Qwen3.8 27B", variants: [] },
          { providerID: "studio-other", id: "other", name: "Other", variants: [] },
        ]),
      );

      NodeAssert.deepEqual(
        snapshot.models.map((model) => model.slug),
        ["blackwell-glm/glm-5.3-flash", "studio-qwen/qwen3.8-27b"],
      );
    }),
  );

  it.effect("offers Off and On for a model that only switches reasoning", () =>
    Effect.gen(function* () {
      runtimeMock.state.versionStdout = "opencode v2.0.28\n";
      const snapshot = yield* checkProvider(
        makeOpenCodeSettings(),
        process.cwd(),
        undefined,
        undefined,
        Effect.succeed([
          {
            providerID: "blackwell-mimo",
            id: "mimo-v2.6-flash-mopd",
            name: "MiMo V2.6 Flash",
            // OpenCode's guessed efforts, then the switch a config added.
            variants: [
              { id: "low" },
              { id: "medium" },
              { id: "high" },
              { id: "none" },
              { id: "thinking" },
            ],
          },
        ]),
      );

      const variant = snapshot.models[0]?.capabilities?.optionDescriptors?.[0];
      NodeAssert.ok(variant?.type === "select");
      NodeAssert.deepEqual(
        variant.options.map((option) => [option.id, option.label]),
        [
          ["none", "Off"],
          ["thinking", "On"],
        ],
      );
      NodeAssert.equal(variant.currentValue, undefined);
    }),
  );

  it.effect("reports a failed OpenCode 2 model list without the server's response", () =>
    Effect.gen(function* () {
      runtimeMock.state.versionStdout = "opencode v2.0.18\n";
      const snapshot = yield* checkProvider(
        makeOpenCodeSettings(),
        process.cwd(),
        undefined,
        undefined,
        Effect.fail(
          new OpenCodeRuntime.OpenCodeRuntimeError({
            operation: "model.list",
            detail: 'status=500 body={"token":"leaked-response-body"}',
          }),
        ),
      );

      NodeAssert.equal(snapshot.status, "error");
      NodeAssert.equal(snapshot.message, "OpenCode could not load its model list.");
      // A failed catalog read still leaves the session able to compact.
      NodeAssert.deepEqual(
        snapshot.slashCommands.map((command) => command.name),
        ["compact"],
      );
    }),
  );

  it.effect("uses an environment-only password for local inventory", () =>
    Effect.gen(function* () {
      yield* checkProvider(makeOpenCodeSettings(), process.cwd(), {
        OPENCODE_SERVER_PASSWORD: "environment-password",
      });

      NodeAssert.deepEqual(runtimeMock.state.sdkClientInputs, [
        {
          baseUrl: "http://127.0.0.1:4301",
          directory: process.cwd(),
          serverPassword: "environment-password",
        },
      ]);
    }),
  );

  it.effect("uses the settings password when local environment auth differs", () =>
    Effect.gen(function* () {
      yield* checkProvider(
        makeOpenCodeSettings({ serverPassword: "settings-password" }),
        process.cwd(),
        { OPENCODE_SERVER_PASSWORD: "environment-password" },
      );

      NodeAssert.equal(runtimeMock.state.sdkClientInputs[0]?.serverPassword, "settings-password");
    }),
  );

  it.effect("reports local model inventory failures without treating them as empty", () =>
    Effect.gen(function* () {
      runtimeMock.state.inventoryError = new Error("opencode models failed");
      const snapshot = yield* checkProvider(makeOpenCodeSettings());

      NodeAssert.equal(snapshot.status, "error");
      NodeAssert.equal(snapshot.installed, true);
      NodeAssert.equal(snapshot.models.length, 0);
      NodeAssert.equal(
        snapshot.message,
        "OpenCode's models could not be loaded: opencode models failed",
      );
    }),
  );

  it.effect("speaks of macOS only on a Mac", () =>
    Effect.gen(function* () {
      const failed = "OpenCode server exited before startup completed: auth.json is corrupted";
      runtimeMock.state.inventoryError = new Error(failed);
      const check = checkProvider(makeOpenCodeSettings());
      const linux = yield* check.pipe(Effect.provideService(HostProcess.Platform, "linux"));
      NodeAssert.equal(linux.message, failed);
      const mac = yield* check.pipe(Effect.provideService(HostProcess.Platform, "darwin"));
      NodeAssert.match(mac.message ?? "", /^macOS stopped OpenCode/);
    }),
  );

  it.effect("does not call an OpenCode missing that only misses a file of its own", () =>
    Effect.gen(function* () {
      const failed =
        "OpenCode server exited before startup completed (code: 1).\n\nstderr:\nENOENT: no such file or directory, open '/home/me/.config/opencode/prompts/review.md'";
      runtimeMock.state.inventoryError = new Error(failed);
      const snapshot = yield* checkProvider(makeOpenCodeSettings());

      NodeAssert.equal(snapshot.installed, true);
      NodeAssert.equal(snapshot.version, "1.14.19");
      NodeAssert.equal(snapshot.message, failed);
    }),
  );
});

it.layer(layerTest)("checkOpenCodeProviderStatus with configured server URL", (it) => {
  it.effect("does not send a local environment password to a configured server", () =>
    Effect.gen(function* () {
      const snapshot = yield* checkProvider(
        makeOpenCodeSettings({ serverUrl: "http://127.0.0.1:9999" }),
        process.cwd(),
        { OPENCODE_SERVER_PASSWORD: "local-secret" },
      );

      NodeAssert.equal(snapshot.version, "1.14.19");
      NodeAssert.deepEqual(runtimeMock.state.sdkClientInputs, [
        {
          baseUrl: "http://127.0.0.1:9999",
          directory: process.cwd(),
        },
      ]);
    }),
  );

  it.effect("routes a configured OpenCode 2 server to the 2.x check, never via 1.x", () =>
    Effect.gen(function* () {
      const settings = makeOpenCodeSettings({
        serverUrl: "http://127.0.0.1:9999",
        serverPassword: "secret-password",
      });
      const snapshot = yield* checkProvider(
        settings,
        process.cwd(),
        undefined,
        replayOpenCodeServer(OPENCODE_2_RESPONSES, "secret-password"),
      );

      NodeAssert.equal(snapshot.status, "warning");
      NodeAssert.equal(snapshot.version, "2.0.18");
      NodeAssert.deepEqual(snapshot.supportedRuntimeModes, [
        "approval-required",
        "auto-accept-edits",
        "auto",
        "full-access",
      ]);
      NodeAssert.equal(runtimeMock.state.sdkClientInputs.length, 0);
    }),
  );

  it.effect("labels each model with the sub-provider that listed it", () =>
    Effect.gen(function* () {
      // Names come from the server's provider list; see openCode2Catalog.test.ts
      // for reading that list itself.
      const snapshot = yield* checkProvider(
        makeOpenCodeSettings({
          serverUrl: "http://127.0.0.1:9999",
          serverPassword: "secret-password",
        }),
        process.cwd(),
        undefined,
        replayOpenCodeServer(OPENCODE_2_RESPONSES, "secret-password"),
        Effect.succeed([
          {
            providerID: "openai",
            id: "gpt-5.4",
            name: "GPT-5.4",
            providerName: "OpenAI",
            variants: [],
          },
          {
            providerID: "custom",
            id: "m1",
            name: "Custom 1",
            providerName: "OpenCode",
            variants: [],
          },
          { providerID: "anthropic", id: "claude", name: "Claude", variants: [] },
        ]),
      );

      const subProviderFor = (slug: string) =>
        snapshot.models.find((model) => model.slug === slug)?.subProvider;
      NodeAssert.equal(subProviderFor("openai/gpt-5.4"), "OpenAI");
      // A provider called plain "OpenCode" would repeat the instance name.
      NodeAssert.equal(subProviderFor("custom/m1"), undefined);
      // The id stands in until the server names its providers.
      NodeAssert.equal(subProviderFor("anthropic/claude"), "anthropic");
    }),
  );

  it.effect("keeps an OpenCode 2 account whose config leaves a model's name empty", () =>
    Effect.gen(function* () {
      const snapshot = yield* checkProvider(
        makeOpenCodeSettings({
          serverUrl: "http://127.0.0.1:9999",
          serverPassword: "secret-password",
        }),
        process.cwd(),
        undefined,
        replayOpenCodeServer(OPENCODE_2_RESPONSES, "secret-password"),
        Effect.succeed([{ providerID: "local", id: "qwen", name: " ", variants: [] }]),
      );
      const provider = {
        ...snapshot,
        instanceId: ProviderInstanceId.make("opencode"),
        driver: ProviderDriverKind.make("opencode"),
      };
      // What clients get: an account that cannot be sent is left out without a word.
      const sent = encodeProviders([provider]);
      NodeAssert.deepEqual(
        sent.map((each) => each.models.map((model) => model.name)),
        [["qwen"]],
      );
    }),
  );

  it.effect("reports a rejected OpenCode 2 password as an auth error, not a version", () =>
    Effect.gen(function* () {
      const snapshot = yield* checkProvider(
        makeOpenCodeSettings({ serverUrl: "http://127.0.0.1:9999", serverPassword: "wrong" }),
        process.cwd(),
        undefined,
        replayOpenCodeServer(OPENCODE_2_RESPONSES, "secret-password"),
      );

      NodeAssert.equal(snapshot.status, "error");
      NodeAssert.equal(
        snapshot.message,
        "The OpenCode server did not accept the password. Check the server address and password.",
      );
    }),
  );

  it.effect("rejects an unsupported server before loading inventory", () =>
    Effect.gen(function* () {
      runtimeMock.state.connectionError = new Error(
        "OpenCode v1.14.18 is too old. Upgrade to v1.14.19 or newer.",
      );
      const snapshot = yield* checkProvider(
        makeOpenCodeSettings({ serverUrl: "http://127.0.0.1:9999" }),
      );

      NodeAssert.equal(snapshot.status, "error");
      NodeAssert.equal(snapshot.models.length, 0);
      NodeAssert.match(snapshot.message ?? "", /v1\.14\.18 is too old/);
      NodeAssert.equal(runtimeMock.state.sdkClientInputs.length, 0);
    }),
  );

  it.effect("surfaces a friendly auth error for configured servers", () =>
    Effect.gen(function* () {
      runtimeMock.state.connectionError = new Error("401 Unauthorized");
      const snapshot = yield* checkProvider(
        makeOpenCodeSettings({
          serverUrl: "http://127.0.0.1:9999",
          serverPassword: "secret-password",
        }),
      );

      NodeAssert.equal(snapshot.status, "error");
      NodeAssert.equal(snapshot.installed, true);
      NodeAssert.equal(
        snapshot.message,
        "The OpenCode server did not accept the password. Check the server address and password.",
      );
    }),
  );

  it.effect("surfaces a friendly connection error for configured servers", () =>
    Effect.gen(function* () {
      runtimeMock.state.connectionError = new Error(
        "fetch failed: connect ECONNREFUSED 127.0.0.1:9999",
      );
      const snapshot = yield* checkProvider(
        makeOpenCodeSettings({
          serverUrl: "http://127.0.0.1:9999",
          serverPassword: "secret-password",
        }),
      );

      NodeAssert.equal(snapshot.status, "error");
      NodeAssert.equal(snapshot.installed, true);
      NodeAssert.equal(
        snapshot.message,
        "The OpenCode server did not answer at http://127.0.0.1:9999. Check that it is running and that the address is right.",
      );
    }),
  );
});

const bigPickle: OpenCode2Model = {
  providerID: "opencode",
  id: "big-pickle",
  name: "Big Pickle",
  variants: [],
};

it.effect("waits for a fresh OpenCode 2 server to list its models", () =>
  Effect.gen(function* () {
    // A fresh server lists nothing until its catalog loads.
    const replies: Array<ReadonlyArray<OpenCode2Model>> = [[], [], [bigPickle]];
    const load = yield* makeOpenCode2ModelLoader(Effect.sync(() => replies.shift() ?? [bigPickle]));
    const fiber = yield* load.pipe(Effect.forkChild);
    yield* TestClock.adjust("1 second");
    NodeAssert.deepEqual(yield* Fiber.join(fiber), { models: [bigPickle], fresh: true });
  }).pipe(Effect.provide(TestClock.layer())),
);

it.effect("keeps the last OpenCode 2 model list while a fresh server's stays empty", () =>
  Effect.gen(function* () {
    let listed: ReadonlyArray<OpenCode2Model> = [bigPickle];
    const load = yield* makeOpenCode2ModelLoader(Effect.sync(() => listed));
    NodeAssert.deepEqual(yield* load, { models: [bigPickle], fresh: true });
    listed = [];
    const fiber = yield* load.pipe(Effect.forkChild);
    yield* TestClock.adjust("6 seconds");
    // The old list stands in, and says it is old.
    NodeAssert.deepEqual(yield* Fiber.join(fiber), { models: [bigPickle], fresh: false });
  }).pipe(Effect.provide(TestClock.layer())),
);

it.effect("gives a slow OpenCode 2 server time to start before reading its models", () =>
  Effect.gen(function* () {
    // A busy machine: the server needs 20 seconds to give its first answer.
    const load = yield* makeOpenCode2ModelLoader(
      Effect.succeed([bigPickle]).pipe(Effect.delay("20 seconds")),
    );
    const fiber = yield* load.pipe(Effect.forkChild);
    yield* TestClock.adjust("21 seconds");
    NodeAssert.deepEqual(yield* Fiber.join(fiber), { models: [bigPickle], fresh: true });
  }).pipe(Effect.provide(TestClock.layer())),
);

it.effect("reports an OpenCode 2 list as old when the server never answers in time", () =>
  Effect.gen(function* () {
    let delay: "0 seconds" | "5 minutes" = "0 seconds";
    const load = yield* makeOpenCode2ModelLoader(
      Effect.suspend(() => Effect.succeed([bigPickle]).pipe(Effect.delay(delay))),
    );
    NodeAssert.deepEqual(yield* load, { models: [bigPickle], fresh: true });
    delay = "5 minutes";
    const fiber = yield* load.pipe(Effect.forkChild);
    yield* TestClock.adjust("46 seconds");
    NodeAssert.deepEqual(yield* Fiber.join(fiber), { models: [bigPickle], fresh: false });
  }).pipe(Effect.provide(TestClock.layer())),
);

it.effect("keeps an instance's OpenCode 2 list when a settings change rebuilds its loader", () =>
  Effect.gen(function* () {
    const key = "rebuilt-instance";
    const first = yield* makeOpenCode2ModelLoader(Effect.succeed([bigPickle]), { key });
    NodeAssert.deepEqual(yield* first, { models: [bigPickle], fresh: true });

    // The rebuilt loader's first read is too slow; the list must not empty.
    const rebuilt = yield* makeOpenCode2ModelLoader(
      Effect.succeed([bigPickle]).pipe(Effect.delay("5 minutes")),
      { key },
    );
    const fiber = yield* rebuilt.pipe(Effect.forkChild);
    yield* TestClock.adjust("46 seconds");
    NodeAssert.deepEqual(yield* Fiber.join(fiber), { models: [bigPickle], fresh: false });

    // Another instance starts from nothing. It waits once more for the server,
    // then says the server was too slow.
    let reads = 0;
    const other = yield* makeOpenCode2ModelLoader(
      Effect.suspend(() => {
        reads += 1;
        return Effect.succeed([bigPickle]).pipe(Effect.delay("5 minutes"));
      }),
      { key: "other-instance" },
    );
    const otherFiber = yield* other.pipe(Effect.forkChild);
    yield* TestClock.adjust("95 seconds");
    NodeAssert.deepEqual(yield* Fiber.join(otherFiber), { models: [], fresh: false });
    NodeAssert.equal(reads, 2);
  }).pipe(Effect.provide(TestClock.layer())),
);

it.effect("falls back to the last OpenCode 2 list when a read fails, and fails with none", () =>
  Effect.gen(function* () {
    let fail = false;
    const load = yield* makeOpenCode2ModelLoader(
      Effect.suspend(() =>
        fail ? Effect.fail("unreachable" as const) : Effect.succeed([bigPickle]),
      ),
    );
    NodeAssert.deepEqual(yield* load, { models: [bigPickle], fresh: true });
    fail = true;
    NodeAssert.deepEqual(yield* load, { models: [bigPickle], fresh: false });

    // With no earlier list it tries a few more times before it gives up.
    let reads = 0;
    const never = yield* makeOpenCode2ModelLoader(
      Effect.suspend(() => {
        reads += 1;
        return Effect.fail("unreachable" as const);
      }),
    );
    const fiber = yield* Effect.flip(never).pipe(Effect.forkChild);
    yield* TestClock.adjust("12 seconds");
    NodeAssert.deepEqual(yield* Fiber.join(fiber), "unreachable");
    NodeAssert.equal(reads, 4);
  }).pipe(Effect.provide(TestClock.layer())),
);

it.effect("reads a first OpenCode 2 list again when the server was too slow to answer", () =>
  Effect.gen(function* () {
    // A busy machine: the first start takes longer than the wait, the next is quick.
    let reads = 0;
    const load = yield* makeOpenCode2ModelLoader(
      Effect.suspend(() => {
        reads += 1;
        return Effect.succeed([bigPickle]).pipe(
          Effect.delay(reads === 1 ? "5 minutes" : "2 seconds"),
        );
      }),
    );
    const fiber = yield* load.pipe(Effect.forkChild);
    yield* TestClock.adjust("52 seconds");
    NodeAssert.deepEqual(yield* Fiber.join(fiber), { models: [bigPickle], fresh: true });
    NodeAssert.equal(reads, 2);
  }).pipe(Effect.provide(TestClock.layer())),
);

it.effect("reads the OpenCode 2 list again when a server that is still starting fails", () =>
  Effect.gen(function* () {
    // After a restart the first reads fail while the server comes up.
    let reads = 0;
    const load = yield* makeOpenCode2ModelLoader(
      Effect.suspend(() => {
        reads += 1;
        return reads < 3 ? Effect.fail("starting" as const) : Effect.succeed([bigPickle]);
      }),
    );
    const fiber = yield* load.pipe(Effect.forkChild);
    yield* TestClock.adjust("8 seconds");
    NodeAssert.deepEqual(yield* Fiber.join(fiber), { models: [bigPickle], fresh: true });
    NodeAssert.equal(reads, 3);
  }).pipe(Effect.provide(TestClock.layer())),
);

// What 2.0.18 lists for a directory once it has scanned it (live, 2026-09-29).
const builtinCommands = [
  { name: "init", description: "guided AGENTS.md setup" },
  { name: "review", description: "review changes [commit|branch|pr], defaults to uncommitted" },
];
const builtinSkills = [
  { id: "opencode", name: "OpenCode", path: "/builtin/opencode.md" },
  { id: "report", name: "Report", path: "/builtin/report.md" },
];
const scanned: OpenCode2Workspace = {
  commands: [...builtinCommands, { name: "hello", description: "Say hello to the workspace" }],
  skills: [
    ...builtinSkills,
    {
      id: "greet",
      name: "greet",
      path: "/work/.opencode/skills/greet/SKILL.md",
      description: "Greets the user with the secret word MANGO.",
    },
  ],
};

it.effect("reads a fresh OpenCode 2 directory again once its scan has ended", () =>
  Effect.gen(function* () {
    // A directory the server has not served yet lists no commands until its scan ends.
    const reads: Array<OpenCode2Workspace> = [{ commands: [], skills: [] }, scanned];
    const scanEnded = yield* Deferred.make<void>();
    const load = yield* loadOpenCode2Workspace(
      Effect.sync(() => reads.shift()!),
      Deferred.await(scanEnded),
      false,
    ).pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    NodeAssert.equal(reads.length, 1);
    yield* Deferred.succeed(scanEnded, undefined);
    NodeAssert.deepEqual(yield* Fiber.join(load), scanned);
  }),
);

it.effect("waits for project skills even if an OpenCode 2 scan already lists built-ins", () =>
  Effect.gen(function* () {
    const reads: Array<OpenCode2Workspace> = [
      { commands: builtinCommands, skills: builtinSkills },
      scanned,
    ];
    const scanEnded = yield* Deferred.make<void>();
    const load = yield* loadOpenCode2Workspace(
      Effect.sync(() => reads.shift()!),
      Deferred.await(scanEnded),
      false,
    ).pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    NodeAssert.equal(reads.length, 1);
    yield* Deferred.succeed(scanEnded, undefined);
    NodeAssert.deepEqual(yield* Fiber.join(load), scanned);
  }),
);

it.effect("takes a served OpenCode 2 directory's first listing as is", () =>
  Effect.gen(function* () {
    const workspace = yield* loadOpenCode2Workspace(Effect.succeed(scanned), Effect.never, true);
    NodeAssert.deepEqual(workspace, scanned);
  }),
);

it("lists an OpenCode 2 directory's skills by id and its commands after /compact", () => {
  NodeAssert.deepEqual(
    openCode2SkillsToServerProviderSkills(scanned.skills).map((skill) => [
      skill.name,
      skill.displayName,
      skill.path,
    ]),
    [
      ["greet", undefined, "/work/.opencode/skills/greet/SKILL.md"],
      ["opencode", "OpenCode", "/builtin/opencode.md"],
      ["report", "Report", "/builtin/report.md"],
    ],
  );
  NodeAssert.deepEqual(
    openCode2SkillsToServerProviderSkills([{ id: "notes", name: "", path: "/s/notes.md" }]),
    [{ name: "notes", path: "/s/notes.md", enabled: true }],
  );
  NodeAssert.deepEqual(
    openCode2CommandsToServerProviderSlashCommands([
      ...scanned.commands,
      { name: "compact", description: "a workspace command named like T3's own" },
    ]).map((command) => command.name),
    ["compact", "init", "review", "hello"],
  );
});

it.effect("names the settings file OpenCode 2 leaves out because it is no valid JSON", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const folder = yield* fs.makeTempDirectoryScoped({ prefix: "opencode-config-" });
    const file = `${folder}/opencode.json`;
    const ready = {
      status: "ready",
      message: "OpenCode 2.6.0 lists 3 models.",
    } as ServerProviderDraft;
    const check = (text: string, provider = ready) =>
      fs
        .writeFileString(file, text)
        .pipe(Effect.andThen(nameBrokenOpenCodeConfig(provider, [`${folder}/none.json`, file])));
    for (const text of [
      "",
      '\uFEFF{ "model": "a/b", } // mine',
      '{ "port": {env:PORT}, "key": "{file:~/.key}", "url": "https://x" }',
    ])
      NodeAssert.equal(yield* check(text), ready, text);
    const broken = '{ "provider": { "mine": { "key": "secret" } ';
    NodeAssert.deepEqual(yield* check(broken), {
      status: "warning",
      message: `OpenCode ignores ${file} because it is not valid JSON. Fix the file, then check again.`,
    });
    const failed = { status: "error", message: "OpenCode is too old." } as ServerProviderDraft;
    NodeAssert.equal(yield* check(broken, failed), failed);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
