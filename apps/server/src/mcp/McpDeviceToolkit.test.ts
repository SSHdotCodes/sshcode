import { testThreadLink } from "./McpToolAccess.testkit.ts";
import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  DeviceHostUnavailableError,
  DeviceOperationError,
  DeviceId,
  type DeviceServiceState,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import { McpSchema, McpServer } from "effect/ai";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import type * as DeviceHost from "../device/DeviceHost.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { agentDeviceReminder } from "./toolkits/device/handlers.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";
import { CommandId, type OrchestrationV2ThreadShell } from "@t3tools/contracts";

const environmentId = EnvironmentId.make("environment-device-test");
const threadId = ThreadId.make("thread-device-test");
const invocation = (capabilities: ReadonlyArray<McpInvocationContext.McpCapability>) => ({
  environmentId,
  requestNamespace: "provider-session-device-test",
  thread: {
    threadId,
    providerSessionId: "provider-session-device-test",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(capabilities),
  issuedAt: 1,
});
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const device = {
  hostId: "local",
  id: "UDID-1",
  platform: "ios" as const,
  name: "iPhone 17 Pro",
  version: "iOS 27.0",
  booted: true,
  physical: false,
};
const state = {
  hosts: [
    {
      id: "local",
      kind: "local" as const,
      label: "This machine",
      platforms: [
        { platform: "ios" as const, available: true },
        { platform: "android" as const, available: false, reason: "No SDK" },
      ],
      hubInstalled: true,
      agentDeviceInstalled: true,
    },
  ],
  hostStatus: "ready" as const,
  hostStatuses: { local: { status: "ready" as const } },
  devices: [device],
  sessions: [],
  onboardingCompleted: true,
  agentAccessEnabled: true,
  hubBasePath: "/api/device-hub",
  revision: 1,
};
const makePng = (width: number, height: number) => {
  const bytes = new Uint8Array(8 + 25 + 16 + 12);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x89504e47);
  view.setUint32(4, 0x0d0a1a0a);
  // IHDR (13 bytes)
  view.setUint32(8, 13);
  view.setUint32(12, 0x49484452);
  view.setUint32(16, width);
  view.setUint32(20, height);
  // IDAT (4 bytes payload)
  view.setUint32(33, 4);
  view.setUint32(37, 0x49444154);
  // IEND (0 bytes, standard CRC 0xae426082)
  view.setUint32(49, 0);
  view.setUint32(53, 0x49454e44);
  view.setUint32(57, 0xae426082);
  return bytes;
};
const png = makePng(1206, 2622);

const layerDeviceServiceMock = Layer.mock(DeviceService.DeviceService)({
  state: Effect.succeed(state),
  listSoon: Effect.succeed(state),
  listHostSoon: () => Effect.succeed(state),
  listHost: () => Effect.succeed(state),
  open: (input) =>
    Effect.succeed({
      threadId: input.threadId,
      hostId: "local",
      deviceId: input.deviceId,
      platform: input.platform,
      openedAt: "2026-09-08T00:00:00.000Z",
    }),
  // UDID-1 is open in the test thread; UDID-2 exists but belongs to another thread.
  sessionsForThread: (id) =>
    Effect.succeed(
      id === threadId
        ? [
            {
              threadId,
              hostId: "local",
              deviceId: DeviceId.make("UDID-1"),
              platform: "ios" as const,
              openedAt: "2026-09-08T00:00:00.000Z",
            },
          ]
        : [],
    ),
  screenshot: () => Effect.succeed({ device, png }),
  close: () => Effect.void,
  agentCli: Effect.succeed("/cli"),
  testHost: () => Effect.die("not used"),
  agentTarget: () => Effect.succeed(["--config", "/host.json", "--session", "thread-device"]),
});

const layerTest = McpHttpServer.layerDeviceToolkit.pipe(
  Layer.provideMerge(McpServer.McpServer.layer),
  Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
  Layer.provideMerge(layerDeviceServiceMock),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-device-toolkit-test-" })),
  Layer.provide(NodeServices.layer),
);

it.effect("registers the device tools and returns the screenshot as image content", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const names = server.tools.map(({ tool }) => tool.name).toSorted();
      expect(names).toEqual(["device_close", "device_list", "device_open", "device_screenshot"]);

      const callWith = (capabilities: ReadonlyArray<McpInvocationContext.McpCapability>) =>
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(capabilities));

      const opened = yield* server
        .callTool({ name: "device_open", arguments: { platform: "ios" } })
        .pipe(callWith(["device"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(opened.isError).toBe(false);
      const openedContent = opened.structuredContent as { quickStart: string };
      expect(openedContent.quickStart).toContain("--udid UDID-1");

      const shot = yield* server
        .callTool({ name: "device_screenshot", arguments: { deviceId: "UDID-1" } })
        .pipe(callWith(["device"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(shot.isError).toBe(false);
      expect(shot.content.map((entry) => entry.type)).toEqual(["text", "image"]);
      expect(shot.structuredContent).toMatchObject({
        screenshot: { mimeType: "image/png", width: 1206, height: 2622 },
      });

      const foreign = yield* server
        .callTool({ name: "device_screenshot", arguments: { deviceId: "UDID-2" } })
        .pipe(callWith(["device"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(foreign.isError).toBe(true);
      expect(foreign.content.map((entry) => entry.type)).toEqual(["text"]);
      expect(foreign.content).toEqual([
        {
          type: "text",
          text: "Device UDID-2 on host local is not open in this thread. Call device_open first.",
        },
      ]);
      expect(foreign.structuredContent).toMatchObject({
        error: {
          message:
            "Device UDID-2 on host local is not open in this thread. Call device_open first.",
        },
      });

      const denied = yield* server
        .callTool({ name: "device_list", arguments: {} })
        .pipe(callWith(["preview"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(denied.isError).toBe(true);
    }),
  ).pipe(Effect.provide(layerTest), Effect.provideService(HostProcess.Platform, "darwin")),
);

it.effect("lists devices without what is usual, and explains agent-device once an hour", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const call = (name: string, arguments_: Record<string, unknown> = {}) =>
        server.callTool({ name, arguments: arguments_ }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(["device"])),
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.map((result) => result.structuredContent),
        );
      const phone = { id: "UDID-1", name: "iPhone 17 Pro", version: "iOS 27.0", booted: true };
      expect(yield* call("device_list")).toEqual({
        hostStatuses: { local: { status: "ready" } },
        hosts: [{ id: "local", label: "This machine", platforms: state.hosts[0]!.platforms }],
        devices: [
          phone,
          { id: "UDID-3", name: "Pixel", version: "Android 16", hostId: "lab", physical: true },
          { id: "emulator-5554", platform: "android", name: "Medium_Phone", version: "36" },
        ],
        open: [{ deviceId: "UDID-1" }, { hostId: "lab", deviceId: "UDID-3" }],
      });

      const open = () => call("device_open", { platform: "ios" });
      const first = yield* open();
      expect(first).toMatchObject({
        device: phone,
        agentDevice: { targetArgs: expect.arrayContaining(["--udid", "UDID-1", "--session"]) },
        quickStart: expect.stringContaining("snapshot -i"),
      });
      // What pins a command to the device comes with every open.
      const { quickStart: _guide, ...pinned } = first as Record<string, unknown>;
      expect(yield* open()).toEqual({ ...pinned, quickStart: agentDeviceReminder });
      yield* TestClock.adjust("61 minutes");
      expect(yield* open()).toEqual(first);
    }),
  ).pipe(
    Effect.provide(
      McpHttpServer.layerDeviceToolkit.pipe(
        Layer.provideMerge(McpServer.McpServer.layer),
        Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(
          Layer.mock(DeviceService.DeviceService)({
            listSoon: Effect.succeed({
              ...state,
              devices: [
                device,
                {
                  hostId: "lab",
                  id: "UDID-3",
                  platform: "android",
                  name: "Pixel",
                  version: "Android 16",
                  booted: false,
                  physical: true,
                },
                {
                  hostId: "local",
                  id: "emulator-5554",
                  platform: "android",
                  name: "Medium_Phone",
                  version: "36",
                  booted: false,
                  physical: false,
                },
              ],
              sessions: [
                { hostId: "local", deviceId: "UDID-1", platform: "ios" as const },
                { hostId: "lab", deviceId: "UDID-3", platform: "android" as const },
              ].map((session) => ({ ...session, threadId, openedAt: "2026-09-08T00:00:00.000Z" })),
            }),
            state: Effect.succeed(state),
            listHost: () => Effect.succeed(state),
            agentTarget: () => Effect.succeed(["--config", "/host.json", "--session", "s"]),
            agentCli: Effect.succeed("/cli"),
            open: (input) =>
              Effect.succeed({
                threadId: input.threadId,
                hostId: "local",
                deviceId: input.deviceId,
                platform: input.platform,
                openedAt: "2026-09-08T00:00:00.000Z",
              }),
          }),
        ),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-device-words-" })),
        Layer.provide(NodeServices.layer),
      ),
    ),
    Effect.provideService(HostProcess.Platform, "darwin"),
  ),
);

it.effect("screenshots an emulator by the name it was opened with", () =>
  Effect.gen(function* () {
    const emulator = {
      ...device,
      id: DeviceId.make("emulator-5554"),
      platform: "android" as const,
      name: "Pixel_API_35",
    };
    const devices = Layer.mock(DeviceService.DeviceService)({
      state: Effect.succeed({ ...state, devices: [emulator] }),
      sessionsForThread: () =>
        Effect.succeed([
          {
            threadId,
            hostId: "local",
            deviceId: emulator.id,
            platform: "android" as const,
            openedAt: "2026-09-08T00:00:00.000Z",
          },
        ]),
      screenshot: (target) =>
        Effect.sync(() => {
          expect(target.deviceId).toBe("emulator-5554");
          return { device: emulator, png };
        }),
    });
    const shot = yield* McpServer.McpServer.pipe(
      Effect.flatMap((server) =>
        server.callTool({ name: "device_screenshot", arguments: { deviceId: "Pixel_API_35" } }),
      ),
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(["device"])),
      Effect.provideService(McpSchema.McpServerClient, client),
      Effect.provide(
        McpHttpServer.layerDeviceToolkit.pipe(
          Layer.provideMerge(McpServer.McpServer.layer),
          Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
          Layer.provide(devices),
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-device-name-" })),
          Layer.provide(NodeServices.layer),
        ),
      ),
    );
    expect(shot.isError).toBe(false);
  }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "darwin")),
);

it.effect.each([
  new DeviceHostUnavailableError({
    hostId: "local",
    reason: "Install device support, then retry.",
  }),
  new DeviceOperationError({
    operation: "screenshot",
    reason: "request_failed",
    cause: new Error("private command output"),
  }),
])("forwards the safe device screenshot reason %#", (error) => {
  const failingDevices = Layer.mock(DeviceService.DeviceService)({
    state: Effect.succeed(state),
    sessionsForThread: () =>
      Effect.succeed([
        {
          threadId,
          hostId: "local",
          deviceId: DeviceId.make("UDID-1"),
          platform: "ios" as const,
          openedAt: "2026-09-08T00:00:00.000Z",
        },
      ]),
    screenshot: () => Effect.fail(error),
  });
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "device_screenshot", arguments: {} })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(["device"])),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: error.message }]);
    expect(result.structuredContent).toMatchObject({ error: { message: error.message } });
    expect(JSON.stringify(result)).not.toContain("private command output");
  }).pipe(
    Effect.scoped,
    Effect.provideService(HostProcess.Platform, "darwin"),
    Effect.provide(
      McpHttpServer.layerDeviceToolkit.pipe(
        Layer.provideMerge(McpServer.McpServer.layer),
        Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(failingDevices),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-device-failure-" })),
        Layer.provide(NodeServices.layer),
      ),
    ),
  );
});

it.effect("rejects unavailable agent access before booting or opening a device", () => {
  const layerUnavailable = Layer.mock(DeviceService.DeviceService)({
    listHost: () => Effect.succeed(state),
    agentTarget: () =>
      Effect.fail(
        new DeviceHostUnavailableError({ hostId: "local", reason: "Agent access is disabled." }),
      ),
    open: () => Effect.die("Must not boot or register a device when agent access fails"),
  });
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "device_open", arguments: { platform: "ios" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(["device"])),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.isError).toBe(true);
    expect(result.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "text",
          text: expect.stringContaining("Agent access is disabled."),
        }),
      ]),
    );
  }).pipe(
    Effect.scoped,
    Effect.provideService(HostProcess.Platform, "darwin"),
    Effect.provide(
      McpHttpServer.layerDeviceToolkit.pipe(
        Layer.provideMerge(McpServer.McpServer.layer),
        Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(layerUnavailable),
        Layer.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-device-toolkit-test-" }),
        ),
        Layer.provide(NodeServices.layer),
      ),
    ),
  );
});

it.effect("a slow device_open says what it waits for, and the next call joins it", () =>
  Effect.gen(function* () {
    const installed = yield* Deferred.make<void>();
    const booting = yield* Deferred.make<void>();
    const booted = yield* Deferred.make<void>();
    const calls: Array<string> = [];
    let now: DeviceServiceState = {
      ...state,
      hostStatus: "installing",
      hostStatuses: { local: { status: "installing", detail: "Installing device hub 0.10.1…" } },
    };
    const slowDevices = Layer.mock(DeviceService.DeviceService)({
      state: Effect.sync(() => now),
      listHost: () =>
        Effect.suspend(() => {
          calls.push("list");
          return Deferred.await(installed).pipe(Effect.as(state));
        }),
      agentTarget: () => Effect.succeed(["--config", "/host.json", "--session", "s"]),
      agentCli: Effect.succeed("/cli"),
      open: (input) =>
        Effect.gen(function* () {
          calls.push("open");
          now = { ...state, bootingDevices: [{ ...device, threadId }] };
          yield* Deferred.succeed(booting, undefined);
          yield* Deferred.await(booted);
          now = state;
          return {
            threadId: input.threadId,
            hostId: "local",
            deviceId: input.deviceId,
            platform: input.platform,
            openedAt: "2026-09-08T00:00:00.000Z",
          };
        }),
    });
    yield* Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const open = server
        .callTool({ name: "device_open", arguments: { platform: "ios" } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(["device"])),
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.forkChild({ startImmediately: true }),
        );
      const text = (result: { readonly content: ReadonlyArray<unknown> }) =>
        (result.content[0] as { readonly text: string }).text;

      const first = yield* open;
      yield* TestClock.adjust("50 seconds");
      expect(text(yield* Fiber.join(first))).toBe(
        "Installing device hub 0.10.1… It goes on; call device_open again to wait for it.",
      );
      const second = yield* open;
      yield* Deferred.succeed(installed, undefined);
      yield* Deferred.await(booting);
      yield* TestClock.adjust("50 seconds");
      expect(text(yield* Fiber.join(second))).toBe(
        "iPhone 17 Pro is booting. It goes on; call device_open again to wait for it.",
      );
      const third = yield* open;
      // Let the new call join the pending boot before the device answers.
      yield* TestClock.adjust(0);
      yield* Deferred.succeed(booted, undefined);
      const opened = yield* Fiber.join(third);
      expect(opened.isError).toBe(false);
      expect(opened.structuredContent).toMatchObject({ device: { id: "UDID-1" } });
      expect(calls).toEqual(["list", "open"]);
    }).pipe(
      Effect.provideService(HostProcess.Platform, "darwin"),
      Effect.provide(
        McpHttpServer.layerDeviceToolkit.pipe(
          Layer.provideMerge(McpServer.McpServer.layer),
          Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
          Layer.provide(slowDevices),
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-device-slow-" })),
          Layer.provide(NodeServices.layer),
        ),
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect("a slow screenshot or shutdown answers in time, and the next call joins it", () =>
  Effect.gen(function* () {
    const shown = yield* Deferred.make<void>();
    const off = yield* Deferred.make<void>();
    const calls: Array<string> = [];
    const slowDevices = Layer.mock(DeviceService.DeviceService)({
      state: Effect.succeed(state),
      sessionsForThread: () =>
        Effect.succeed([
          {
            threadId,
            hostId: "local",
            deviceId: DeviceId.make("UDID-1"),
            platform: "ios" as const,
            openedAt: "2026-09-08T00:00:00.000Z",
          },
        ]),
      screenshot: () =>
        Effect.suspend(() => {
          calls.push("screenshot");
          return Deferred.await(shown).pipe(Effect.as({ device, png }));
        }),
      close: () =>
        Effect.suspend(() => {
          calls.push("close");
          return Deferred.await(off).pipe(
            Effect.andThen(
              Effect.fail(
                new DeviceHostUnavailableError({
                  hostId: "local",
                  reason: "It did not shut down.",
                }),
              ),
            ),
          );
        }),
    });
    yield* Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const call = (name: string, args: Record<string, unknown>) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(
              McpInvocationContext.McpInvocationContext,
              invocation(["device"]),
            ),
            Effect.provideService(McpSchema.McpServerClient, client),
            Effect.forkChild({ startImmediately: true }),
          );
      const text = (result: { readonly content: ReadonlyArray<unknown> }) =>
        (result.content[0] as { readonly text: string }).text;

      const firstShot = yield* call("device_screenshot", {});
      const firstClose = yield* call("device_close", { shutdown: true });
      yield* TestClock.adjust("45 seconds");
      expect(text(yield* Fiber.join(firstShot))).toBe(
        "The device has not answered yet. It goes on; call device_screenshot again to wait for it.",
      );
      expect(text(yield* Fiber.join(firstClose))).toBe(
        "The device is still shutting down. It goes on; call device_close again to wait for it.",
      );

      const secondShot = yield* call("device_screenshot", {});
      yield* TestClock.adjust("1 second");
      yield* Deferred.succeed(shown, undefined);
      expect((yield* Fiber.join(secondShot)).isError).toBe(false);
      // It failed while nobody waited. The next call hears of it.
      yield* Deferred.succeed(off, undefined);
      yield* TestClock.adjust("1 second");
      expect(text(yield* Fiber.join(yield* call("device_close", { shutdown: true })))).toContain(
        "It did not shut down.",
      );
      expect(calls).toEqual(["screenshot", "close"]);
    }).pipe(
      Effect.provideService(HostProcess.Platform, "darwin"),
      Effect.provide(
        McpHttpServer.layerDeviceToolkit.pipe(
          Layer.provideMerge(McpServer.McpServer.layer),
          Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
          Layer.provide(slowDevices),
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-device-slow-" })),
          Layer.provide(NodeServices.layer),
        ),
      ),
    );
  }).pipe(Effect.scoped),
);

/** Advance in steps so each simulated hub response can start the next request. */
const later = (seconds: number) =>
  Effect.gen(function* () {
    for (let second = 0; second < seconds; second++) yield* TestClock.adjust("1 second");
    yield* TestClock.adjust(0);
  });

/** The real service over a hub that answers its device list as late as Apple's simulator service. */
const busyHub = Effect.gen(function* () {
  let listTakes: Duration.Input = 0;
  let refuses = false;
  let failure: string | undefined;
  let simctlList = () => ({ stdout: "", stderr: "", code: 1 });
  let boots = 0;
  let missingCli = false;
  let screenshot: string | Uint8Array<ArrayBuffer> = "";
  const listRequests = yield* Queue.unbounded<void>();
  const ready = {
    nodePath: process.execPath,
    hub: { origin: "http://hub.test", token: Redacted.make("hub-token") },
    agentDevice: { baseUrl: "http://agent.test", token: "test", entryPath: "/agent-device" },
    run: () => Effect.sync(simctlList),
    helpers: { serveSimAxSettings: null, serveSimCli: null },
  };
  const host: DeviceHost.DeviceHost["Service"] = {
    id: "local",
    summary: Effect.succeed(state.hosts[0]!),
    platformAvailability: (platform) => Effect.succeed({ platform, available: platform === "ios" }),
    ensureReady: () => Effect.succeed(ready),
    ensureAgentReady: () => Effect.succeed(ready),
    current: Effect.succeed(ready),
    stopAgent: Effect.void,
    stop: Effect.void,
  };
  const http = HttpClient.make((request) =>
    Effect.suspend(() => {
      if (request.url.endsWith("/api/devices/boot")) boots++;
      if (request.url.includes("/api/screenshot?"))
        return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(screenshot)));
      const listing = request.url.endsWith("/api/devices");
      const answer = HttpClientResponse.fromWeb(
        request,
        listing && refuses
          ? new Response("down", { status: 503 })
          : Response.json(
              !listing
                ? { ok: true }
                : failure === undefined
                  ? { simulators: [device], emulators: [] }
                  : { simulators: [], emulators: [], errors: [{ message: failure }] },
            ),
      );
      return (listing ? Queue.offer(listRequests, undefined) : Effect.void).pipe(
        Effect.andThen(Effect.sleep(listing ? listTakes : 0)),
        Effect.as(answer),
      );
    }),
  );
  const service = yield* DeviceService.makeWithHosts(new Map([["local", host]]), undefined, () =>
    Effect.succeed("/host-config.json"),
  ).pipe(
    Effect.provide(NodeCrypto.layer),
    Effect.provideService(HttpClient.HttpClient, http),
    Effect.provide(
      ServerSettings.layerTest({ enableDeviceSupport: true, enableAgentDeviceAccess: true }),
    ),
  );
  const layer = McpHttpServer.layerDeviceToolkit.pipe(
    Layer.provideMerge(McpServer.McpServer.layer),
    Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
    Layer.provide(
      Layer.succeed(DeviceService.DeviceService, {
        ...service,
        agentCli: Effect.suspend(() =>
          missingCli
            ? Effect.fail(
                new DeviceHostUnavailableError({
                  hostId: "local",
                  reason: "Launcher unavailable.",
                }),
              )
            : Effect.succeed("/cli"),
        ),
      }),
    ),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-device-busy-" })),
    Layer.provide(NodeServices.layer),
  );
  const context = yield* Layer.build(layer);
  const call = (name: string, args: Record<string, unknown>) =>
    McpServer.McpServer.pipe(
      Effect.flatMap((server) => server.callTool({ name, arguments: args })),
      Effect.provide(context),
      Effect.provideService(HostProcess.Platform, "darwin"),
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(["device"])),
      Effect.provideService(McpSchema.McpServerClient, client),
    );
  return {
    service,
    call,
    /** Freeze the clock at the deadline while real work (writing the launcher) finishes. */
    ask: (name: string, args: Record<string, unknown>, afterSeconds: number) =>
      Effect.gen(function* () {
        const fiber = yield* call(name, args).pipe(Effect.forkChild({ startImmediately: true }));
        yield* later(afterSeconds);
        const result = yield* Fiber.join(fiber);
        return result.isError === true
          ? (result.content[0] as { readonly text: string }).text
          : (result.structuredContent as Record<string, unknown>);
      }),
    listTakes: (duration: Duration.Input) => void (listTakes = duration),
    refuseLists: () => void (refuses = true),
    simctl: (list: typeof simctlList) => void (simctlList = list),
    boots: () => boots,
    removeCli: () => void (missingCli = true),
    screenshot: (body: typeof screenshot) => void (screenshot = body),
    failLists: (message: string) => void (failure = message),
    nextListRequest: Queue.take(listRequests),
  };
});

it.effect("device_open leaves the device closed if the launcher cannot be prepared", () =>
  Effect.gen(function* () {
    const hub = yield* busyHub;
    hub.removeCli();
    const result = yield* hub.call("device_open", { deviceId: device.id });
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({
      text: expect.stringContaining("Launcher unavailable."),
    });
    expect((yield* hub.service.state).sessions).toEqual([]);
    expect(hub.boots()).toBe(0);
  }).pipe(Effect.scoped),
);

const midCutPng = (() => {
  // IDAT declares 500 bytes, truncated in the middle (even if tail bytes spell IEND).
  const cut = new Uint8Array(png);
  new DataView(cut.buffer).setUint32(33, 500);
  return cut;
})();
const noIdatPng = (() => {
  const bytes = new Uint8Array(8 + 25 + 12);
  bytes.set(png.subarray(0, 33), 0);
  bytes.set(png.subarray(49, 61), 33);
  return bytes;
})();

it.effect.each(["", "gateway down", png.slice(0, -12), midCutPng, noIdatPng])(
  "device_screenshot refuses an empty or invalid hub response %#",
  (body) =>
    Effect.gen(function* () {
      const hub = yield* busyHub;
      const opened = yield* hub.call("device_open", { deviceId: device.id });
      expect(opened.isError).toBe(false);
      hub.screenshot(body);
      const shot = yield* hub.call("device_screenshot", { deviceId: device.id });
      expect(shot.isError).toBe(true);
      expect(shot.content).toEqual([{ type: "text", text: expect.stringContaining("PNG") }]);
    }).pipe(Effect.scoped),
);

it.effect("device_open closes the opened session if cancelled before finishing", () =>
  Effect.gen(function* () {
    const opened = yield* Deferred.make<void>();
    const closed: Array<string> = [];
    let didOpen = false;
    const service = Layer.mock(DeviceService.DeviceService)({
      listHost: () => Effect.succeed(state),
      agentTarget: () => Effect.succeed(["--session", "s1"]),
      agentCli: Effect.succeed("/cli"),
      open: (input) =>
        Effect.sync(() => {
          didOpen = true;
          return {
            threadId: input.threadId,
            hostId: input.hostId ?? "local",
            deviceId: input.deviceId,
            platform: input.platform,
            openedAt: "2026-09-08T00:00:00.000Z",
          };
        }),
      state: Effect.suspend(() =>
        didOpen
          ? Deferred.succeed(opened, undefined).pipe(Effect.andThen(Effect.never))
          : Effect.succeed(state),
      ),
      close: (input) =>
        Effect.sync(() => {
          closed.push(input.deviceId ?? "all");
        }),
    });
    const layer = McpHttpServer.layerDeviceToolkit.pipe(
      Layer.provideMerge(McpServer.McpServer.layer),
      Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
      Layer.provide(service),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-device-cancel-" })),
      Layer.provide(NodeServices.layer),
    );
    yield* Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const fiber = yield* server
        .callTool({ name: "device_open", arguments: { deviceId: device.id } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(["device"])),
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.forkChild({ startImmediately: true }),
        );
      yield* Deferred.await(opened);
      yield* Fiber.interrupt(fiber);
      expect(closed).toEqual([device.id]);
    }).pipe(Effect.provideService(HostProcess.Platform, "darwin"), Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect(
  "device_open finds a newly created simulator missing on the first read without repeating the boot",
  () =>
    Effect.gen(function* () {
      const hub = yield* busyHub;
      const deviceId = "11111111-2222-3333-4444-555555555555";
      let reads = 0;
      hub.simctl(() => {
        reads++;
        // The hub only knows an older phone. simctl misses the new one immediately
        // after creation and is busy when open checks again before boot.
        if (reads === 3) return { stdout: "", stderr: "", code: 1 };
        const simulator = {
          udid: deviceId,
          name: "New phone",
          isAvailable: true,
          state: hub.boots() === 0 ? "Shutdown" : "Booted",
        };
        return {
          stdout: JSON.stringify({
            devices: {
              "com.apple.CoreSimulator.SimRuntime.iOS-27-0": reads === 1 ? [] : [simulator],
            },
          }),
          stderr: "",
          code: 0,
        };
      });
      expect((yield* hub.call("device_open", { deviceId })).structuredContent).toMatchObject({
        device: { id: deviceId, booted: true },
      });
      expect(hub.boots()).toBe(1);
      expect((yield* hub.service.state).sessions).toMatchObject([{ deviceId }]);
    }).pipe(Effect.scoped),
);

it.effect("device_open distinguishes a failed simulator lookup from a missing id", () =>
  Effect.gen(function* () {
    const hub = yield* busyHub;
    const deviceId = "11111111-2222-3333-4444-555555555555";
    const failed = yield* hub.call("device_open", { deviceId });
    expect(failed.content).toEqual([
      { type: "text", text: "Could not list simulators. Call device_open again in a minute." },
    ]);
    hub.simctl(() => ({ code: 0, stdout: '{"devices":{}}', stderr: "" }));
    const missing = yield* hub.call("device_open", { deviceId });
    expect(missing.content).toEqual([
      {
        type: "text",
        text: `No device ${deviceId} on host local. Call device_list for current ids.`,
      },
    ]);
    expect(hub.boots()).toBe(0);
  }).pipe(Effect.scoped),
);

it.effect("device_open waits for a busy simulator service instead of saying 'no device'", () =>
  Effect.gen(function* () {
    const hub = yield* busyHub;
    hub.listTakes("40 seconds");
    // Nothing was ever listed, and the id is right.
    const first = yield* hub
      .call("device_open", { deviceId: "UDID-1" })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* hub.nextListRequest;
    yield* later(40);
    // Wait for launcher disk I/O to finish and devices.open's refresh to register on TestClock.
    yield* hub.nextListRequest;
    yield* later(5);
    const firstResult = yield* Fiber.join(first);
    expect((firstResult.content[0] as { readonly text: string }).text).toBe(
      "The device is still opening. It goes on; call device_open again to wait for it.",
    );
    expect(yield* hub.ask("device_open", { deviceId: "UDID-1" }, 44)).toMatchObject({
      device: { id: "UDID-1" },
    });
    // A list that did arrive still tells a wrong id.
    hub.listTakes(0);
    expect(yield* hub.ask("device_open", { deviceId: "UDID-9" }, 0)).toBe(
      "No device UDID-9 on host local. Call device_list for current ids.",
    );
  }).pipe(Effect.scoped),
);

it.effect("device_open says why the list failed, not that the device is missing", () =>
  Effect.gen(function* () {
    const hub = yield* busyHub;
    hub.listTakes("10 minutes");
    expect(yield* hub.ask("device_open", { deviceId: "UDID-1" }, 45)).toBe(
      "The simulator service is busy. It goes on; call device_open again to wait for it.",
    );
    const waiting = yield* hub
      .call("device_open", { deviceId: "UDID-1" })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* later(44);
    expect(waiting.pollUnsafe()).toBeUndefined();
    expect(yield* hub.ask("device_open", { deviceId: "UDID-1" }, 10)).toBe(
      "The simulator service is busy. Call device_open again in a minute.",
    );
    yield* Fiber.join(waiting);
    hub.listTakes(0);
    hub.refuseLists();
    expect(yield* hub.ask("device_open", { platform: "ios" }, 0)).toBe(
      "Could not communicate with device support. Call device_open again in a minute.",
    );
  }).pipe(Effect.scoped),
);

it.effect("device_list and the Device panel keep the last known list while a new one is slow", () =>
  Effect.gen(function* () {
    const hub = yield* busyHub;
    hub.listTakes("40 seconds");
    // Nothing known yet: still finding devices, not "none found".
    expect(yield* hub.ask("device_list", {}, 20)).toMatchObject({
      devices: [],
      hostStatuses: {
        local: {
          status: "starting",
          detail: "The simulator service is busy. List again in a moment.",
        },
      },
    });
    yield* later(25);
    const listed = yield* hub.service.state;
    expect(listed).toMatchObject({ hostStatus: "ready", devices: [{ id: "UDID-1" }] });
    expect(listed.hostStatusDetail).toBeUndefined();

    expect(yield* hub.ask("device_list", {}, 20)).toMatchObject({
      devices: [{ id: "UDID-1" }],
      hostStatuses: {
        local: {
          status: "ready",
          detail: "The simulator service is busy. This list may be old. List again in a moment.",
        },
      },
    });
    expect(yield* hub.service.state).toMatchObject({
      hostStatus: "ready",
      hostStatusDetail: "The simulator service is busy. This list may be old.",
      devices: [{ id: "UDID-1" }],
    });
    yield* later(25);
    expect((yield* hub.service.state).hostStatusDetail).toBeUndefined();

    // One that never comes leaves the old list too, and says so.
    hub.refuseLists();
    expect(yield* hub.ask("device_list", {}, 40)).toMatchObject({
      devices: [{ id: "UDID-1" }],
    });
    yield* later(45);
    expect(yield* hub.service.state).toMatchObject({
      hostStatus: "ready",
      hostStatusDetail: "Could not communicate with device support. This list may be old.",
      devices: [{ id: "UDID-1" }],
    });
    // Switched off while a list is under way, it stays off.
    hub.listTakes("40 seconds");
    const listing = yield* hub.service.list.pipe(Effect.forkChild({ startImmediately: true }));
    yield* hub.service.configure({ enabled: false });
    yield* later(45);
    yield* Fiber.join(listing);
    expect(yield* hub.service.state).toMatchObject({ hostStatus: "disabled", hostStatuses: {} });
  }).pipe(Effect.scoped),
);

it.effect("a list the hub could not read does not empty the one shown", () =>
  Effect.gen(function* () {
    const hub = yield* busyHub;
    yield* hub.ask("device_list", {}, 1);
    hub.failLists("CoreSimulatorService connection became invalid.");
    expect(yield* hub.ask("device_list", {}, 1)).toMatchObject({
      devices: [{ id: "UDID-1" }],
      hostStatuses: {
        local: {
          status: "ready",
          detail: "CoreSimulatorService connection became invalid. This list may be old.",
        },
      },
    });
  }).pipe(Effect.scoped),
);

it.effect("refuses all device_* tools (including shutdown and remote hosts) for linked chats", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const sharedId = ThreadId.make("thread:device-shared");
      const sharedSubId = ThreadId.make("thread:device-shared-sub");
      const linkedLeftId = ThreadId.make("thread:device-linked-left");
      const linkedRightId = ThreadId.make("thread:device-linked-right");
      const ownId = ThreadId.make("thread:device-own");

      const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
        [
          sharedId,
          {
            ...McpToolAccessTestkit.liveThreadShell(sharedId),
            threadLink: testThreadLink(sharedId),
          },
        ],
        [
          sharedSubId,
          {
            ...McpToolAccessTestkit.liveThreadShell(sharedSubId),
            lineage: {
              rootThreadId: sharedId,
              parentThreadId: sharedId,
              relationshipToParent: "subagent",
            },
          },
        ],
        [
          linkedLeftId,
          {
            ...McpToolAccessTestkit.liveThreadShell(linkedLeftId),
            threadLink: {
              id: CommandId.make("link:device"),
              memberIds: [linkedLeftId, linkedRightId],
              anchorThreadId: linkedLeftId,
            },
          },
        ],
        [
          linkedRightId,
          {
            ...McpToolAccessTestkit.liveThreadShell(linkedRightId),
            threadLink: {
              id: CommandId.make("link:device"),
              memberIds: [linkedLeftId, linkedRightId],
              anchorThreadId: linkedLeftId,
            },
          },
        ],
        [ownId, McpToolAccessTestkit.liveThreadShell(ownId)],
      ]);

      const deviceCalls: Array<string> = [];
      const threadsLayer = Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (id) => Effect.succeed(shells.get(id) ?? null),
        mayHaveThreadLink: () => Effect.succeed(true),
      });
      const spyDevices = Layer.mock(DeviceService.DeviceService)({
        state: Effect.succeed(state),
        listSoon: Effect.sync(() => {
          deviceCalls.push("list");
          return state;
        }),
        listHost: () =>
          Effect.sync(() => {
            deviceCalls.push("list");
            return state;
          }),
        listHostSoon: () =>
          Effect.sync(() => {
            deviceCalls.push("list");
            return state;
          }),
        open: (input) =>
          Effect.sync(() => {
            const hostId = input.hostId ?? "local";
            deviceCalls.push(`open:${hostId}:${input.deviceId}`);
            return {
              threadId: input.threadId,
              hostId,
              deviceId: input.deviceId,
              platform: input.platform,
              openedAt: "2026-09-08T00:00:00.000Z",
            };
          }),
        sessionsForThread: () =>
          Effect.sync(() => {
            deviceCalls.push("sessionsForThread");
            return [];
          }),
        screenshot: () =>
          Effect.sync(() => {
            deviceCalls.push("screenshot");
            return { device, png };
          }),
        close: (input) =>
          Effect.sync(() => {
            deviceCalls.push(`close:${input.hostId ?? "any"}:${input.shutdown === true}`);
          }),
        agentCli: Effect.succeed("/cli"),
        agentTarget: () => Effect.succeed(["--config", "/host.json", "--session", "s"]),
      });

      const layer = McpHttpServer.layerDeviceToolkit.pipe(
        Layer.provideMerge(McpServer.McpServer.layer),
        Layer.provideMerge(threadsLayer),
        Layer.provideMerge(spyDevices),
        Layer.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-device-sec14-test-" }),
        ),
        Layer.provide(NodeServices.layer),
      );

      const callFor = (callerId: ThreadId, name: string, args: Record<string, unknown>) =>
        Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          return yield* server.callTool({ name, arguments: args });
        }).pipe(
          Effect.provide(layer),
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            ...invocation(["device"]),
            thread: {
              threadId: callerId,
              providerSessionId: `ps:${callerId}`,
              providerInstanceId: ProviderInstanceId.make("codex"),
            },
          }),
        );

      for (const caller of [sharedId, sharedSubId, linkedLeftId]) {
        for (const [tool, args] of [
          ["device_list", { hostId: "ssh:mac-mini" }],
          ["device_open", { hostId: "ssh:mac-mini", deviceId: "UDID-1", platform: "ios" }],
          ["device_screenshot", { hostId: "ssh:mac-mini", deviceId: "UDID-1" }],
          ["device_close", { hostId: "ssh:mac-mini", deviceId: "UDID-1", shutdown: true }],
        ] as const) {
          const res = yield* callFor(caller, tool, args);
          expect(res.isError, `${caller} -> ${tool}`).toBe(true);
          expect(JSON.stringify(res), `${caller} -> ${tool}`).toContain(
            "Device tools are not available in a linked chat.",
          );
        }
      }
      expect(deviceCalls).toEqual([]);

      // Unshared chat still works normally.
      const ownList = yield* callFor(ownId, "device_list", {});
      expect(ownList.isError).toBe(false);
      expect(deviceCalls).toEqual(["list"]);
    }),
  ),
);
