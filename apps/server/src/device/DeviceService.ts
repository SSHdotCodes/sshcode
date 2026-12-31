/**
 * Device discovery, per-thread device sessions, and the state stream clients
 * render the Device panel from.
 *
 * Discovery and boot go through expo-device-hub's JSON API rather than
 * shelling out to simctl and adb here: the hub already normalizes both
 * platforms into one device shape and is the process that has to know a
 * device is booted before it can stream it. Sessions are the server's own
 * bookkeeping — which thread is looking at which device — so the panel and
 * the `device_*` tools agree, and so a `device_open` from an agent surfaces in
 * every connected client the way `preview_open` does.
 */
import {
  type DeviceActionInput,
  type DeviceCloseInput,
  type DeviceConfigureInput,
  type DeviceDetail,
  type DeviceDetailInput,
  type DeviceError,
  type DeviceHostId,
  type DeviceId,
  DeviceBootError,
  DeviceHostUnavailableError,
  DeviceNotFoundError,
  DeviceOperationError,
  type DeviceOpenInput,
  type DevicePlatform,
  DevicePlatformUnavailableError,
  type DeviceServiceState,
  type DeviceSession,
  type DeviceShutdownInput,
  type DeviceSummary,
  type SshDeviceHostConfig,
  type DeviceHostSummary,
  LOCAL_DEVICE_HOST_ID,
  type ThreadId,
} from "@t3tools/contracts";
import * as FileSystem from "effect/FileSystem";
import { resolveNodeExecutable, nodeRuntimeUnavailableMessage } from "@t3tools/shared/nodeRuntime";
import * as Path from "effect/Path";
import { ensureAgentDevice, ensureDeviceHub } from "./DeviceToolchain.ts";
import * as ServerConfig from "../config.ts";
import {
  agentDeviceConfigPath,
  agentDeviceSession,
  writeAgentDeviceConfig,
} from "./AgentDeviceTarget.ts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as ServerSettings from "../serverSettings.ts";
import { isLocalSshDeviceHost, remoteSshDeviceHosts } from "./localSshDeviceHost.ts";

import { readDeviceDetail, runDeviceAction } from "./DeviceActions.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as DeviceHost from "./DeviceHost.ts";
import * as SshDeviceHost from "./SshDeviceHost.ts";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as JoinNext from "../orchestration-v2/joinNext.ts";
import * as LocalDeviceHost from "./LocalDeviceHost.ts";
import * as AnswerSoon from "../utils/answerSoon.ts";

/** Origin-relative prefix the hub is proxied under. See DeviceHubProxy. */
export const DEVICE_HUB_ROUTE_PREFIX = "/api/device-hub";

const BOOT_TIMEOUT = Duration.minutes(3);
const SCREENSHOT_TIMEOUT = Duration.seconds(20);
/** The hub gives an emulator half a minute to save its state and stop. */
const SHUTDOWN_TIMEOUT = Duration.seconds(45);
/** Longer than SSH needs to give up on a computer that is off, so that is reported as such. */
const LIST_ANSWER_WITHIN = Duration.seconds(20);
/** While a simulator boots or installs an app, Apple's service answers nobody else for up to a minute. */
const LIST_TIMEOUT = Duration.seconds(90);
/** A device list that takes longer than this is said to be under way. */
const LIST_SLOW_AFTER = Duration.seconds(5);
const LIST_MAY_BE_OLD = "This list may be old.";
/** More hosts than anyone configures: each start takes one permit, a change to the hosts all. */
const LIFECYCLE_PERMITS = 1_024;

const HubDevice = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  version: Schema.String,
  platform: Schema.Literals(["ios", "android"]),
  booted: Schema.Boolean,
  physical: Schema.Boolean,
});
const HubDeviceList = Schema.Struct({
  simulators: Schema.Array(HubDevice),
  emulators: Schema.Array(HubDevice),
  errors: Schema.optional(Schema.Array(Schema.Struct({ message: Schema.String }))),
});
const HubActionResult = Schema.Struct({
  ok: Schema.Boolean,
  id: Schema.optional(Schema.String),
  serial: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
});
const SimctlDevice = Schema.Struct({
  udid: Schema.String,
  name: Schema.optional(Schema.String),
  state: Schema.optional(Schema.String),
  isAvailable: Schema.optional(Schema.Boolean),
});
const SimctlDeviceList = Schema.Struct({
  devices: Schema.Record(Schema.String, Schema.Array(SimctlDevice)),
});
const decodeSimctlDeviceList = Schema.decodeUnknownOption(Schema.fromJsonString(SimctlDeviceList));

function parseAvailableIosSimulators(
  stdout: string,
  hostId: DeviceHostId,
): Array<DeviceSummary> | undefined {
  const decoded = decodeSimctlDeviceList(stdout);
  if (Option.isNone(decoded)) return undefined;
  const simulators: Array<DeviceSummary> = [];
  for (const [runtimeIdentifier, entries] of Object.entries(decoded.value.devices)) {
    const runtimeName = runtimeIdentifier.replace("com.apple.CoreSimulator.SimRuntime.", "");
    const separator = runtimeName.indexOf("-");
    if (separator < 1 || runtimeName.slice(0, separator) !== "iOS") continue;
    const osVersion = runtimeName.slice(separator + 1).replaceAll("-", ".");
    const version = osVersion.length > 0 ? `iOS ${osVersion}` : "iOS";
    for (const entry of entries) {
      if (entry.isAvailable !== true || entry.udid.length === 0) continue;
      simulators.push({
        hostId,
        id: entry.udid,
        platform: "ios",
        name: entry.name && entry.name.length > 0 ? entry.name : "Simulator",
        version,
        booted: entry.state?.toLowerCase() === "booted",
        physical: false,
      });
    }
  }
  return simulators;
}

/** Why the devices shown for a host are not the current ones, if they are not. */
export const whyListIsNotCurrent = (
  status: DeviceServiceState["hostStatuses"][string] | undefined,
): string | undefined =>
  status?.detail === undefined
    ? undefined
    : status.status !== "ready"
      ? status.detail
      : status.detail.endsWith(LIST_MAY_BE_OLD)
        ? status.detail.slice(0, -LIST_MAY_BE_OLD.length).trimEnd()
        : undefined;

/** An emulator goes by its name while it is off and by a serial once it runs. Both find it. */
export const findDevice = (
  state: Pick<DeviceServiceState, "devices">,
  hostId: DeviceHostId,
  deviceId: DeviceId,
): DeviceSummary | undefined => {
  const onHost = state.devices.filter((device) => device.hostId === hostId);
  return (
    onHost.find((device) => device.id === deviceId) ??
    onHost.find((device) => device.platform === "android" && device.name === deviceId)
  );
};

/** Whether a session shows the device that goes by this id, or by this name. */
export const isSessionOf = (
  state: Pick<DeviceServiceState, "devices">,
  session: DeviceSession,
  deviceId: DeviceId,
): boolean => session.deviceId === (findDevice(state, session.hostId, deviceId)?.id ?? deviceId);

export interface DeviceScreenshot {
  readonly device: DeviceSummary;
  readonly png: Uint8Array;
}

export interface DeviceReadiness extends DeviceHost.DeviceHostReady {
  readonly hostId: DeviceHostId;
}

export interface DeviceAgentReadiness extends DeviceReadiness {
  readonly agentDevice: DeviceHost.AgentDeviceEndpoint;
}

export class DeviceService extends Context.Service<
  DeviceService,
  {
    readonly agentCli: Effect.Effect<string, DeviceError>;
    readonly testHost: (
      config: SshDeviceHostConfig,
    ) => Effect.Effect<DeviceHostSummary, DeviceError>;
    readonly agentTarget: (input: {
      threadId: ThreadId;
      hostId: DeviceHostId;
      deviceId: DeviceId;
    }) => Effect.Effect<ReadonlyArray<string>, DeviceError>;
    readonly state: Effect.Effect<DeviceServiceState>;
    readonly subscribe: Effect.Effect<PubSub.Subscription<DeviceServiceState>, never, Scope.Scope>;
    readonly configure: (
      input: DeviceConfigureInput,
    ) => Effect.Effect<DeviceServiceState, DeviceError>;
    /** Refreshes devices only after device support has been enabled. */
    readonly list: Effect.Effect<DeviceServiceState, DeviceError>;
    /**
     * `list` for a caller that must not hang: answers after 20 seconds with the hosts that are
     * done. The others carry on, and their status says so.
     */
    readonly listSoon: Effect.Effect<DeviceServiceState, DeviceError>;
    /** `listSoon` for one host. */
    readonly listHostSoon: (hostId: DeviceHostId) => Effect.Effect<DeviceServiceState, DeviceError>;
    /** Refreshes one host, without waiting for the others. */
    readonly listHost: (
      hostId: DeviceHostId,
      deviceId?: DeviceId,
    ) => Effect.Effect<DeviceServiceState, DeviceError>;
    readonly updateTool: (tool: "hub" | "agent") => Effect.Effect<DeviceServiceState, DeviceError>;
    readonly inspect: Effect.Effect<DeviceServiceState>;
    readonly retryHost: (hostId: DeviceHostId) => Effect.Effect<DeviceServiceState, DeviceError>;
    readonly open: (input: DeviceOpenInput) => Effect.Effect<DeviceSession, DeviceError>;
    readonly close: (input: DeviceCloseInput) => Effect.Effect<void, DeviceError>;
    readonly shutdown: (input: DeviceShutdownInput) => Effect.Effect<void, DeviceError>;
    /** Current settings and foreground app for one device. */
    readonly detail: (input: DeviceDetailInput) => Effect.Effect<DeviceDetail, DeviceError>;
    /** Runs one action, then returns the refreshed detail. */
    readonly action: (input: DeviceActionInput) => Effect.Effect<DeviceDetail, DeviceError>;
    readonly screenshot: (input: {
      readonly hostId?: DeviceHostId | undefined;
      readonly deviceId: DeviceId;
    }) => Effect.Effect<DeviceScreenshot, DeviceError>;
    /** Host endpoints for the proxy and the provider environment. */
    readonly readiness: (hostId?: DeviceHostId) => Effect.Effect<DeviceReadiness, DeviceError>;
    /**
     * `readiness` only when the host can run at least one platform; a machine
     * with no simulator toolchain never installs or starts anything.
     */
    readonly readinessIfSupported: (
      hostId?: DeviceHostId,
    ) => Effect.Effect<DeviceReadiness | null, DeviceError>;
    readonly agentReadinessIfSupported: (
      hostId?: DeviceHostId,
    ) => Effect.Effect<DeviceAgentReadiness | null, DeviceError>;
    readonly currentReadiness: (hostId?: DeviceHostId) => Effect.Effect<DeviceReadiness | null>;
    readonly sessionsForThread: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<DeviceSession>>;
  }
>()("t3/device/DeviceService") {}

interface ServiceState {
  readonly state: DeviceServiceState;
}

const TURNED_OFF = {
  support: "Device support was turned off.",
  agent: "Agent access to devices was turned off.",
};

const vendorPrefix = (platform: DevicePlatform) =>
  platform === "ios" ? "/vendor/serve-sim" : "/vendor/serve-emu";

export const makeWithHosts = Effect.fn("DeviceService.makeWithHosts")(function* (
  hosts: ReadonlyMap<DeviceHostId, DeviceHost.DeviceHost["Service"]>,
  testHost: DeviceService["Service"]["testHost"] = (host) =>
    Effect.fail(
      new DeviceHostUnavailableError({
        hostId: host.id,
        reason: "SSH probing is unavailable in this device service.",
      }),
    ),
  configureAgent: (
    hostId: DeviceHostId,
    ready: DeviceHost.DeviceHostAgentReady,
  ) => Effect.Effect<string, DeviceError> = (hostId) =>
    Effect.fail(
      new DeviceHostUnavailableError({
        hostId,
        reason: "Agent configuration is unavailable in this device service.",
      }),
    ),
  installTool?: (tool: "hub" | "agent") => Effect.Effect<unknown, DeviceError>,
) {
  const settings = yield* ServerSettings.ServerSettingsService;
  const crypto = yield* Crypto.Crypto;
  const serviceScope = yield* Effect.scope;
  const lifecycleLock = yield* Semaphore.make(LIFECYCLE_PERMITS);
  // Hosts start side by side: one that is slow to connect or install must not hold up devices
  // elsewhere. Each host queues its own starts.
  const withHostsKept = lifecycleLock.withPermits(1);
  const withLifecycleLock = lifecycleLock.withPermits(LIFECYCLE_PERMITS);
  /**
   * Done once device support or agent access is being turned off. A running start ends then:
   * installing, or a computer that stopped answering, can take 20 minutes, and `configure` would
   * wait for it.
   */
  const turningOff = {
    support: yield* Deferred.make<void>(),
    agent: yield* Deferred.make<void>(),
  };
  const readDeviceSettings = settings.getSettings.pipe(
    Effect.map((value) => ({
      enabled: value.enableDeviceSupport,
      agentAccessEnabled: value.enableAgentDeviceAccess,
      onboardingCompleted: value.deviceOnboardingCompleted,
    })),
    Effect.mapError(
      (cause) =>
        new DeviceOperationError({ operation: "settings", reason: "settings_failed", cause }),
    ),
  );
  const initialSettings = yield* readDeviceSettings;

  const httpClient = (yield* HttpClient.HttpClient).pipe(HttpClient.withScope);
  const statePubSub = yield* PubSub.unbounded<DeviceServiceState>();
  const initialHosts = yield* Effect.forEach(hosts.values(), (host) => host.summary);
  let publishedHosts = new Map(hosts);
  const stateRef = yield* SynchronizedRef.make<ServiceState>({
    state: {
      supportsHostRetry: true,
      supportsToolUpdate: installTool !== undefined,
      supportsToolInspection: true,
      hosts: initialHosts,
      hostStatus: initialSettings.enabled ? "idle" : "disabled",
      hostStatuses: {},
      devices: [],
      sessions: [],
      onboardingCompleted: initialSettings.onboardingCompleted,
      agentAccessEnabled: initialSettings.agentAccessEnabled,
      hubBasePath: DEVICE_HUB_ROUTE_PREFIX,
      revision: 0,
    },
  });

  const publish = (update: (state: DeviceServiceState) => DeviceServiceState) =>
    SynchronizedRef.updateAndGetEffect(stateRef, ({ state }) => {
      const next = { ...update(state), revision: state.revision + 1 };
      return PubSub.publish(statePubSub, next).pipe(Effect.as({ state: next }));
    }).pipe(Effect.map(({ state }) => state));

  const resolveHost = (hostId: DeviceHostId | undefined) =>
    Effect.gen(function* () {
      const id = hostId ?? LOCAL_DEVICE_HOST_ID;
      const host = hosts.get(id);
      if (!host) {
        return yield* new DeviceHostUnavailableError({ hostId: id, reason: "Unknown host." });
      }
      return host;
    });

  const setHostStatus = (
    hostId: DeviceHostId,
    status: DeviceServiceState["hostStatuses"][string],
  ) =>
    Effect.suspend(() =>
      !hosts.has(hostId)
        ? SynchronizedRef.get(stateRef).pipe(Effect.map(({ state }) => state))
        : publish((state) => ({
            ...state,
            ...(hostId === LOCAL_DEVICE_HOST_ID
              ? { hostStatus: status.status, hostStatusDetail: status.detail }
              : {}),
            hostStatuses: { ...state.hostStatuses, [hostId]: status },
          })),
    );

  /** `start`, until it is turned off. The change that does so can fail, so the status is put right here. */
  const untilTurnedOff = <A, E, R>(
    kind: keyof typeof turningOff,
    host: DeviceHost.DeviceHost["Service"],
    start: Effect.Effect<A, E, R>,
  ) =>
    Effect.raceFirst(
      Effect.map(start, Option.some),
      Effect.as(Deferred.await(turningOff[kind]), Option.none<A>()),
    ).pipe(
      Effect.flatMap(
        Option.match({
          onSome: Effect.succeed,
          onNone: () =>
            host.current.pipe(
              Effect.flatMap((ready) =>
                setHostStatus(host.id, { status: ready ? "ready" : "idle" }),
              ),
              Effect.andThen(
                Effect.fail(
                  new DeviceHostUnavailableError({ hostId: host.id, reason: TURNED_OFF[kind] }),
                ),
              ),
            ),
        }),
      ),
    );

  const readiness: DeviceService["Service"]["readiness"] = Effect.fn("DeviceService.readiness")(
    function* (hostId) {
      const host = yield* resolveHost(hostId);
      if (!(yield* readDeviceSettings).enabled) {
        return yield* new DeviceHostUnavailableError({
          hostId: host.id,
          reason:
            "Device support is off. Enable it in the Device panel before installing or starting device tools.",
        });
      }
      const ready = yield* untilTurnedOff(
        "support",
        host,
        host
          .ensureReady((status, detail) =>
            setHostStatus(host.id, { status, detail }).pipe(Effect.asVoid),
          )
          .pipe(
            Effect.tapError((error) =>
              setHostStatus(host.id, { status: "failed", detail: error.message }),
            ),
            Effect.mapError(
              (error) =>
                new DeviceHostUnavailableError({
                  hostId: host.id,
                  reason:
                    error._tag === "NodeRuntimeUnavailableError"
                      ? nodeRuntimeUnavailableMessage("Local device support")
                      : error.step === "probe"
                        ? "Could not connect to this host over SSH."
                        : `Device support failed during ${error.step}.`,
                  cause: error,
                }),
            ),
          ),
      );
      if (hosts.get(host.id) !== host)
        return yield* new DeviceHostUnavailableError({
          hostId: host.id,
          reason: "The device settings of this computer changed. Try again.",
        });
      const { state } = yield* SynchronizedRef.get(stateRef);
      if (state.hostStatuses[host.id]?.status !== "ready") {
        yield* setHostStatus(host.id, { status: "ready" });
      }
      return { hostId: host.id, ...ready };
    },
    withHostsKept,
  );

  const readinessIfSupported: DeviceService["Service"]["readinessIfSupported"] = Effect.fn(
    "DeviceService.readinessIfSupported",
  )(function* (hostId) {
    if (!(yield* readDeviceSettings).enabled) return null;
    const host = yield* resolveHost(hostId);
    const summary = yield* host.summary;
    if (summary.kind === "local" && !summary.platforms.some((platform) => platform.available))
      return null;
    return yield* readiness(host.id);
  });

  const agentReadinessIfSupported: DeviceService["Service"]["agentReadinessIfSupported"] =
    Effect.fn("DeviceService.agentReadinessIfSupported")(function* (hostId) {
      const deviceSettings = yield* readDeviceSettings;
      if (!deviceSettings.enabled || !deviceSettings.agentAccessEnabled) return null;
      const host = yield* resolveHost(hostId);
      const summary = yield* host.summary;
      if (summary.kind === "local" && !summary.platforms.some((platform) => platform.available))
        return null;
      const ready = yield* untilTurnedOff(
        "agent",
        host,
        host
          .ensureAgentReady((phase, detail) =>
            setHostStatus(host.id, { status: phase, detail }).pipe(Effect.asVoid),
          )
          .pipe(
            Effect.tapError((error) =>
              setHostStatus(host.id, { status: "failed", detail: error.message }),
            ),
            Effect.mapError(
              (error) =>
                new DeviceHostUnavailableError({
                  hostId: host.id,
                  reason:
                    error._tag === "NodeRuntimeUnavailableError"
                      ? nodeRuntimeUnavailableMessage("Local device support")
                      : error._tag === "DeviceHostTimeoutError"
                        ? `Agent tools did not start within ${error.timeoutMs} ms.`
                        : error._tag === "AgentDeviceStartError"
                          ? error.message
                          : error.step === "probe"
                            ? "Could not connect to this host over SSH."
                            : `Device support failed during ${error.step}.`,
                  cause: error,
                }),
            ),
          ),
      );
      const hostSummaries = yield* Effect.forEach(hosts.values(), (candidate) => candidate.summary);
      yield* publish((state) => ({ ...state, hosts: hostSummaries }));
      yield* setHostStatus(host.id, { status: "ready" });
      return { hostId: host.id, ...ready };
    }, withHostsKept);

  const currentReadiness: DeviceService["Service"]["currentReadiness"] = (hostId) =>
    resolveHost(hostId).pipe(
      Effect.flatMap((host) =>
        host.current.pipe(Effect.map((ready) => (ready ? { hostId: host.id, ...ready } : null))),
      ),
      Effect.orElseSucceed(() => null),
    );

  const hubRequest = (ready: DeviceReadiness, request: HttpClientRequest.HttpClientRequest) =>
    HttpClientRequest.setHeaders(request, DeviceHost.hubAuthorization(ready.hub));

  const hubJson = <A, I>(
    ready: DeviceReadiness,
    request: HttpClientRequest.HttpClientRequest,
    schema: Schema.Codec<A, I>,
    operation: string,
    timeout: Duration.Input = Duration.seconds(15),
  ) =>
    httpClient.execute(hubRequest(ready, request)).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
      Effect.scoped,
      Effect.timeout(timeout),
      Effect.mapError(
        (cause) =>
          new DeviceOperationError({
            operation,
            reason: "request_failed",
            cause,
          }),
      ),
    );

  const fetchDevices = Effect.fn("DeviceService.fetchDevices")(function* (
    ready: DeviceReadiness,
    wanted?: DeviceId,
  ) {
    const list = yield* hubJson(
      ready,
      HttpClientRequest.get(`${ready.hub.origin}/api/devices`),
      HubDeviceList,
      "list",
      LIST_TIMEOUT,
    );
    const toSummary = (device: typeof HubDevice.Type): DeviceSummary => ({
      hostId: ready.hostId,
      id: device.id,
      platform: device.platform,
      name: device.name,
      version: device.version,
      booted: device.booted,
      physical: device.physical,
    });
    const devices = [...list.simulators, ...list.emulators].map(toSummary);
    const host = yield* resolveHost(ready.hostId);
    if ((yield* host.platformAvailability("ios")).available) {
      // expo-device-hub omits simulators with no lastUsedAt/lastBootedAt in device.plist,
      // which hides freshly created or cloned simulators until they have been booted once.
      const read = () => ready.run("xcrun", ["simctl", "list", "devices", "available", "--json"]);
      const parse = (result: { code: number; stdout: string }) =>
        result.code === 0 ? parseAvailableIosSimulators(result.stdout, ready.hostId) : undefined;
      let simulators = parse(yield* read());
      // Immediately after simctl create the first list can still omit this UDID.
      // Repeat only the lookup, never the boot or a request for a different device.
      if (
        wanted &&
        /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(wanted) &&
        !findDevice({ devices }, ready.hostId, wanted) &&
        !simulators?.some((device) => device.id === wanted)
      ) {
        const retry = yield* read();
        simulators = parse(retry);
        if (!simulators) {
          return yield* new DeviceHostUnavailableError({
            hostId: ready.hostId,
            reason: "Could not list simulators.",
            cause: retry,
          });
        }
      }
      for (const simulator of simulators ?? []) {
        if (!devices.some((device) => device.platform === "ios" && device.id === simulator.id)) {
          devices.push(simulator);
        }
      }
    }
    const problems = list.errors?.map((error) => error.message) ?? [];
    if ((yield* host.platformAvailability("android")).available) {
      const avds = yield* ready.run("emulator", ["-list-avds"]);
      if (avds.code !== 0) {
        // A broken Android tool says nothing about the iPhones and the emulators that run.
        problems.push(
          `The stopped Android emulators could not be listed (exit code ${avds.code}).`,
        );
        yield* Effect.logWarning("Listing Android virtual devices failed", { cause: avds });
      }
      for (const name of (avds.code === 0 ? avds.stdout : "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)) {
        if (!devices.some((device) => device.platform === "android" && device.name === name)) {
          devices.push({
            hostId: ready.hostId,
            id: name,
            name,
            platform: "android",
            version: "Android",
            booted: false,
            physical: false,
          });
        }
      }
    }
    return { devices, detail: problems.join("\n") || undefined };
  });

  const currentState = SynchronizedRef.get(stateRef).pipe(Effect.map(({ state }) => state));

  /** Says why a host has no current list. The last known one stays, and stays usable. */
  const noteStaleList = (
    hostId: DeviceHostId,
    host: DeviceHost.DeviceHost["Service"] | undefined,
    withoutList: "starting" | "failed",
    reason: string,
  ) =>
    withHostsKept(
      Effect.gen(function* () {
        if (!(yield* readDeviceSettings).enabled || !host || hosts.get(hostId) !== host) return;
        const known = (yield* currentState).devices.some((device) => device.hostId === hostId);
        yield* setHostStatus(
          hostId,
          known
            ? { status: "ready", detail: `${reason} ${LIST_MAY_BE_OLD}` }
            : { status: withoutList, detail: reason },
        );
      }),
    ).pipe(Effect.ignore);

  const refresh = Effect.fn("DeviceService.refresh")(function* (
    ready: DeviceReadiness,
    wanted?: DeviceId,
  ) {
    const host = hosts.get(ready.hostId);
    const busy = Effect.suspend(() => host?.platformAvailability("ios") ?? Effect.never).pipe(
      Effect.map(({ available }) => `The ${available ? "simulator" : "emulator"} service is busy.`),
    );
    const { devices, detail } = yield* Effect.scoped(
      Effect.gen(function* () {
        yield* busy.pipe(
          Effect.delay(LIST_SLOW_AFTER),
          Effect.flatMap((reason) => noteStaleList(ready.hostId, host, "starting", reason)),
          Effect.forkScoped,
        );
        return yield* fetchDevices(ready, wanted);
      }),
    ).pipe(
      Effect.tapError((error) =>
        (error._tag === "DeviceOperationError" && Cause.isTimeoutError(error.cause)
          ? busy
          : Effect.succeed(
              error._tag === "DeviceOperationError" && error.reason === "request_failed"
                ? "Could not communicate with device support."
                : error._tag === "DeviceHostUnavailableError"
                  ? error.reason
                  : error.message,
            )
        ).pipe(Effect.flatMap((reason) => noteStaleList(ready.hostId, host, "failed", reason))),
      ),
    );
    const hostSummaries = yield* Effect.forEach(hosts.values(), (host) => host.summary);
    return yield* withHostsKept(
      Effect.gen(function* () {
        if (!(yield* readDeviceSettings).enabled || !host || hosts.get(ready.hostId) !== host)
          return (yield* SynchronizedRef.get(stateRef)).state;
        return yield* publish((state) => {
          // The hub answers with an error and no devices for a platform it could not read.
          const unread =
            detail === undefined
              ? []
              : state.devices.filter(
                  (device) =>
                    device.hostId === ready.hostId &&
                    !devices.some((read) => read.platform === device.platform),
                );
          const shown = unread.length > 0 ? `${detail} ${LIST_MAY_BE_OLD}` : detail;
          return {
            ...state,
            hosts: hostSummaries,
            ...(ready.hostId === LOCAL_DEVICE_HOST_ID
              ? { hostStatus: "ready" as const, hostStatusDetail: shown }
              : {}),
            devices: [
              ...state.devices.filter((device) => device.hostId !== ready.hostId),
              ...unread,
              ...devices,
            ],
            hostStatuses: {
              ...state.hostStatuses,
              [ready.hostId]: { status: "ready", ...(shown ? { detail: shown } : {}) },
            },
          };
        });
      }),
    );
  });

  /** The refresh itself says in the host's status why it failed. */
  const refreshWhenReady = <E extends DeviceError>(
    hostId: DeviceHostId,
    readiness: Effect.Effect<DeviceReadiness | null, E>,
    wanted?: DeviceId,
  ) =>
    readiness.pipe(
      Effect.matchEffect({
        onSuccess: (ready) => (ready ? refresh(ready, wanted).pipe(Effect.ignore) : Effect.void),
        onFailure: (error) => {
          const detail = error._tag === "DeviceHostUnavailableError" ? error.reason : error.message;
          return detail === TURNED_OFF.support || detail === TURNED_OFF.agent
            ? Effect.void
            : setHostStatus(hostId, { status: "failed", detail }).pipe(Effect.asVoid);
        },
      }),
    );

  /** Never fails: a host that cannot be listed says why in its status. */
  const refreshHost = (hostId: DeviceHostId) =>
    refreshWhenReady(hostId, readinessIfSupported(hostId));

  const list: DeviceService["Service"]["list"] = Effect.gen(function* () {
    if (!(yield* readDeviceSettings).enabled) return yield* currentState;
    yield* Effect.forEach(hosts.keys(), refreshHost, { concurrency: 4, discard: true });
    return yield* currentState;
  }).pipe(Effect.withSpan("DeviceService.list"));

  const listHost: DeviceService["Service"]["listHost"] = Effect.fn("DeviceService.listHost")(
    function* (hostId, deviceId) {
      if ((yield* readDeviceSettings).enabled && hosts.has(hostId))
        yield* refreshWhenReady(hostId, readinessIfSupported(hostId), deviceId);
      return yield* currentState;
    },
  );

  // Callers share a host's next refresh, so asking again about one that hangs adds no more waits.
  const joinRefresh = yield* JoinNext.makeRead(refreshHost);
  const refreshSoon = Effect.fn("DeviceService.listSoon")(function* (
    hostIds: ReadonlyArray<DeviceHostId>,
  ) {
    if (!(yield* readDeviceSettings).enabled) return yield* currentState;
    const refreshes = yield* Effect.forEach(hostIds, (hostId) =>
      joinRefresh(hostId).pipe(
        Effect.forkIn(serviceScope),
        Effect.map((fiber) => ({ hostId, fiber })),
      ),
    );
    yield* Effect.forEach(refreshes, ({ fiber }) => Fiber.await(fiber), {
      concurrency: "unbounded",
      discard: true,
    }).pipe(Effect.timeoutOption(LIST_ANSWER_WITHIN));
    const state = yield* currentState;
    const waiting = refreshes.filter(
      ({ hostId, fiber }) => hosts.has(hostId) && fiber.pollUnsafe() === undefined,
    );
    if (waiting.length === 0) return state;
    return {
      ...state,
      hostStatuses: {
        ...state.hostStatuses,
        ...Object.fromEntries(
          waiting.map(({ hostId }) => {
            const known = state.hostStatuses[hostId];
            if (known?.status === "ready" && whyListIsNotCurrent(known) !== undefined)
              return [hostId, { ...known, detail: `${known.detail} List again in a moment.` }];
            const status =
              known?.status === "installing" ? ("installing" as const) : ("starting" as const);
            const doing =
              known?.status === status && known.detail ? known.detail : "Still connecting.";
            return [hostId, { status, detail: `${doing} List again in a moment.` }];
          }),
        ),
      },
    };
  });
  const listSoon: DeviceService["Service"]["listSoon"] = Effect.suspend(() =>
    refreshSoon([...hosts.keys()]),
  );
  const listHostSoon: DeviceService["Service"]["listHostSoon"] = (hostId) =>
    refreshSoon(hosts.has(hostId) ? [hostId] : []);

  const inspect = Effect.gen(function* () {
    yield* Effect.forEach(
      hosts.values(),
      (host) =>
        Effect.gen(function* () {
          const result = yield* (host.inspect ?? host.summary).pipe(Effect.result);
          if (hosts.get(host.id) !== host) return;
          if (result._tag === "Failure") {
            yield* publish((state) => ({
              ...state,
              hosts: state.hosts.map((value) =>
                value.id === host.id
                  ? {
                      ...value,
                      toolInspectionError:
                        "Cannot check versions. Reconnect the host and check again. Installed tools have not been changed.",
                    }
                  : value,
              ),
            }));
            return;
          }
          yield* publish((state) => ({
            ...state,
            hosts: state.hosts.map((value) => (value.id === host.id ? result.success : value)),
          }));
        }),
      { concurrency: 4 },
    );
    return (yield* SynchronizedRef.get(stateRef)).state;
  });

  const retryHost: DeviceService["Service"]["retryHost"] = Effect.fn("DeviceService.retryHost")(
    function* (hostId) {
      yield* resolveHost(hostId);
      if (!(yield* readDeviceSettings).enabled) return (yield* SynchronizedRef.get(stateRef)).state;
      yield* refreshWhenReady(
        hostId,
        agentReadinessIfSupported(hostId).pipe(
          Effect.flatMap((ready) => (ready ? Effect.succeed(ready) : readinessIfSupported(hostId))),
        ),
      );
      return (yield* SynchronizedRef.get(stateRef)).state;
    },
  );

  const configure: DeviceService["Service"]["configure"] = Effect.fn("DeviceService.configure")(
    function* (input) {
      const ending = [
        ...(input.enabled === false ? (["support", "agent"] as const) : []),
        ...(input.agentAccessEnabled === false ? (["agent"] as const) : []),
      ];
      const signals = ending.map((kind) => [kind, turningOff[kind]] as const);
      for (const [, signal] of signals) yield* Deferred.succeed(signal, undefined);
      // Starts are allowed again once this change has its turn, or was given up before it.
      const allowStarts = Effect.gen(function* () {
        for (const [kind, signal] of signals)
          if (turningOff[kind] === signal) turningOff[kind] = yield* Deferred.make<void>();
      });
      const { nextEnabled, nextAgentAccess } = yield* withLifecycleLock(
        Effect.gen(function* () {
          yield* allowStarts;
          // Read here: another change can have been saved while this one waited.
          const currentSettings = yield* readDeviceSettings;
          const nextEnabled = input.enabled ?? currentSettings.enabled;
          const nextAgentAccess = input.agentAccessEnabled ?? currentSettings.agentAccessEnabled;
          yield* settings
            .updateSettings({
              ...(input.enabled === undefined ? {} : { enableDeviceSupport: input.enabled }),
              ...(input.agentAccessEnabled === undefined
                ? {}
                : { enableAgentDeviceAccess: input.agentAccessEnabled }),
              ...(input.onboardingCompleted === undefined
                ? {}
                : { deviceOnboardingCompleted: input.onboardingCompleted }),
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new DeviceOperationError({
                    operation: "configure",
                    reason: "settings_failed",
                    cause,
                  }),
              ),
            );
          if (!nextEnabled) {
            yield* Effect.forEach(hosts.values(), (host) => host.stop, { discard: true });
          } else if (input.agentAccessEnabled === false) {
            yield* Effect.forEach(hosts.values(), (host) => host.stopAgent, { discard: true });
          }
          yield* publish((state) => ({
            ...state,
            hostStatus: nextEnabled ? "idle" : "disabled",
            hostStatusDetail: undefined,
            hostStatuses: {},
            devices: nextEnabled ? state.devices : [],
            sessions: nextEnabled ? state.sessions : [],
            bootingDevices: nextEnabled ? state.bootingDevices : [],
            agentAccessEnabled: nextAgentAccess,
            onboardingCompleted: input.onboardingCompleted ?? state.onboardingCompleted,
          }));
          return { nextEnabled, nextAgentAccess };
        }),
      ).pipe(Effect.ensuring(allowStarts));
      if (nextEnabled && nextAgentAccess && input.agentAccessEnabled === true) {
        yield* agentReadinessIfSupported();
      }
      return yield* list;
    },
  );

  const ensurePlatform = Effect.fn("DeviceService.ensurePlatform")(function* (
    host: DeviceHost.DeviceHost["Service"],
    platform: DevicePlatform,
  ) {
    const availability = yield* host.platformAvailability(platform);
    if (!availability.available) {
      return yield* new DevicePlatformUnavailableError({
        hostId: host.id,
        platform,
        reason: availability.reason ?? "Platform toolchain missing.",
      });
    }
  });

  // A running simulator still needs serve-sim to attach its stream. Even a successful
  // HTTP response can report that the helper refused to start.
  const attachSimulator = Effect.fnUntraced(function* (ready: DeviceReadiness, udid: DeviceId) {
    const result = yield* HttpClientRequest.post(
      `${ready.hub.origin}${vendorPrefix("ios")}/grid/api/start`,
    ).pipe(
      HttpClientRequest.bodyJson({ udid }),
      Effect.mapError(
        (cause) =>
          new DeviceOperationError({
            operation: "attach stream",
            reason: "invalid_payload",
            cause,
          }),
      ),
      Effect.flatMap((request) =>
        hubJson(ready, request, HubActionResult, "attach stream", BOOT_TIMEOUT),
      ),
    );
    if (!result.ok)
      return yield* new DeviceOperationError({
        operation: "attach stream",
        reason: "hub_rejected",
        cause: result,
      });
  });

  /**
   * Boot through the hub so its device list and the streaming helper both see
   * the device come up. Android AVDs change id when they boot (AVD name to
   * emulator serial), so the returned id is authoritative.
   */
  const boot = Effect.fn("DeviceService.boot")(function* (
    ready: DeviceReadiness,
    device: DeviceSummary,
  ) {
    const result = yield* HttpClientRequest.post(`${ready.hub.origin}/api/devices/boot`).pipe(
      HttpClientRequest.bodyJson({ platform: device.platform, id: device.id, name: device.name }),
      Effect.mapError(
        (cause) =>
          new DeviceOperationError({ operation: "boot", reason: "invalid_payload", cause }),
      ),
      Effect.flatMap((request) => hubJson(ready, request, HubActionResult, "boot", BOOT_TIMEOUT)),
    );
    if (!result.ok) {
      return yield* new DeviceBootError({
        hostId: ready.hostId,
        deviceId: device.id,
        reason: /insufficient.*(?:disk|space)|not enough.*(?:disk|space)|no space left/i.test(
          result.error ?? "",
        )
          ? "disk_space"
          : /timed? out|timeout/i.test(result.error ?? "")
            ? "timeout"
            : "launch_failed",
        cause: result,
      });
    }
    if (device.platform === "ios") yield* attachSimulator(ready, device.id);
    return result.serial ?? result.id ?? device.id;
  });

  /** The booted device, under the id it has from then on. */
  const bootListed = Effect.fnUntraced(function* (ready: DeviceReadiness, device: DeviceSummary) {
    // Another chat's boot may have ended after this one read its list.
    const known = findDevice(yield* currentState, ready.hostId, device.id);
    if (known?.booted) return known;
    const bootedId = yield* boot(ready, device);
    const state = yield* refresh(ready, bootedId);
    const booted =
      findDevice(state, ready.hostId, bootedId) ?? findDevice(state, ready.hostId, device.id);
    return booted ?? (yield* new DeviceNotFoundError({ hostId: ready.hostId, deviceId: bootedId }));
  });

  /**
   * Chats that open the same device at once share one boot: a second emulator of the same virtual
   * device only fails. Every step has its own time limit, so waiting for it needs none.
   */
  const bootOnce = yield* AnswerSoon.make<DeviceSummary, DeviceError>({
    within: Duration.infinity,
    keep: () => false,
    keepFor: 0,
  });

  const open: DeviceService["Service"]["open"] = Effect.fn("DeviceService.open")(function* (input) {
    const host = yield* resolveHost(input.hostId);
    yield* ensurePlatform(host, input.platform);
    const ready = yield* readiness(host.id);
    let device = findDevice(yield* refresh(ready, input.deviceId), host.id, input.deviceId);
    if (!device) {
      return yield* new DeviceNotFoundError({ hostId: host.id, deviceId: input.deviceId });
    }
    if (!device.booted && input.boot !== false) {
      const booting = { ...device, threadId: input.threadId };
      const others = (current: DeviceServiceState) =>
        (current.bootingDevices ?? []).filter(
          (entry) =>
            entry.hostId !== booting.hostId ||
            entry.id !== booting.id ||
            entry.threadId !== booting.threadId,
        );
      yield* publish((current) => ({ ...current, bootingDevices: [...others(current), booting] }));
      device = yield* bootOnce({
        key: [host.id, device.platform, device.platform === "ios" ? device.id : device.name].join(
          "\n",
        ),
        work: bootListed(ready, device),
        still: () => Effect.never,
      }).pipe(
        Effect.ensuring(publish((current) => ({ ...current, bootingDevices: others(current) }))),
      );
    } else if (device.platform === "ios" && device.booted) {
      yield* attachSimulator(ready, device.id);
    }
    if (hosts.get(host.id) !== host)
      return yield* new DeviceHostUnavailableError({
        hostId: host.id,
        reason: "The device settings of this computer changed. Try again.",
      });
    const openedAt = DateTime.formatIso(yield* DateTime.now);
    const session: DeviceSession = {
      threadId: input.threadId,
      hostId: host.id,
      deviceId: device.id,
      platform: device.platform,
      openedAt,
    };
    yield* withHostsKept(
      Effect.gen(function* () {
        if (!(yield* readDeviceSettings).enabled)
          return yield* new DeviceHostUnavailableError({
            hostId: host.id,
            reason: "Device support was turned off while the device was opening.",
          });
        yield* publish((current) => ({
          ...current,
          sessions: [
            ...current.sessions.filter(
              (existing) =>
                !(
                  existing.threadId === session.threadId &&
                  existing.hostId === session.hostId &&
                  existing.deviceId === session.deviceId
                ),
            ),
            session,
          ],
        }));
      }),
    );
    return session;
  });

  const shutdownDevice = Effect.fn("DeviceService.shutdownDevice")(function* (
    hostId: DeviceHostId,
    deviceId: DeviceId,
    platform: DevicePlatform,
  ) {
    const ready = yield* readiness(hostId);
    const postShutdown = (path: string, body: Record<string, string>) =>
      HttpClientRequest.post(`${ready.hub.origin}${path}`).pipe(
        HttpClientRequest.bodyJson(body),
        Effect.mapError(
          (cause) =>
            new DeviceOperationError({ operation: "shutdown", reason: "invalid_payload", cause }),
        ),
        Effect.flatMap((request) =>
          hubJson(ready, request, HubActionResult, "shutdown", SHUTDOWN_TIMEOUT),
        ),
        Effect.flatMap((result) =>
          result.ok
            ? Effect.void
            : Effect.fail(
                new DeviceOperationError({
                  operation: "shutdown",
                  reason: "hub_rejected",
                  cause: result,
                }),
              ),
        ),
      );
    // serve-sim's shutdown closes its in-process capture session before it runs
    // `simctl shutdown`; the hub's generic shutdown can leave that session cached
    // across a reboot. serve-sim runs simctl bare, though, so a simulator that is
    // already off fails there. Accept that failure only when the hub confirms
    // the simulator is off; a failure on a running one still surfaces.
    yield* platform === "ios"
      ? postShutdown(`${vendorPrefix("ios")}/grid/api/shutdown`, { udid: deviceId }).pipe(
          Effect.catch((cause) =>
            fetchDevices(ready).pipe(
              Effect.flatMap(({ devices }) =>
                devices.find((device) => device.id === deviceId)?.booted === false
                  ? Effect.logInfo("iOS simulator was already shut down", { deviceId })
                  : Effect.fail(cause),
              ),
            ),
          ),
        )
      : postShutdown("/api/devices/shutdown", { platform, id: deviceId });
    yield* publish((state) => ({
      ...state,
      devices: state.devices.map((device) =>
        device.hostId === ready.hostId && device.id === deviceId
          ? { ...device, booted: false }
          : device,
      ),
      sessions: state.sessions.filter(
        (session) => !(session.hostId === ready.hostId && session.deviceId === deviceId),
      ),
    }));
    // Discovery can stall while an emulator saves its snapshot. The device is off either way, so
    // nobody waits for it, and a failed refresh is no failed shutdown.
    yield* refresh(ready).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Device discovery unavailable after shutdown", { cause }),
      ),
      Effect.forkIn(serviceScope),
    );
  });

  const close: DeviceService["Service"]["close"] = Effect.fn("DeviceService.close")(
    function* (input) {
      const { state } = yield* SynchronizedRef.get(stateRef);
      const closing = state.sessions.filter(
        (session) =>
          session.threadId === input.threadId &&
          (input.hostId === undefined || session.hostId === input.hostId) &&
          (input.deviceId === undefined || isSessionOf(state, session, input.deviceId)),
      );
      if (closing.length === 0) {
        // Closing a panel twice, or retrying a completed shutdown, is harmless.
        // A named device still running without a session here must be opened again first.
        const { deviceId, hostId } = input;
        if (
          input.shutdown &&
          deviceId !== undefined &&
          state.devices.some(
            (device) =>
              device.booted &&
              (hostId === undefined || device.hostId === hostId) &&
              (device.id === deviceId ||
                (device.platform === "android" && device.name === deviceId)),
          )
        ) {
          return yield* new DeviceOperationError({
            operation: "shutdown.lookupSession",
            reason: "command_failed",
            cause: { hostId, deviceId },
          });
        }
        return;
      }
      if (input.shutdown) {
        // shutdownDevice removes every viewer once the device is off. Keep each session
        // until then so a failed power-off can be tried again from the same panel.
        return yield* Effect.forEach(
          closing,
          (session) => shutdownDevice(session.hostId, session.deviceId, session.platform),
          { discard: true },
        );
      }
      yield* publish((current) => ({
        ...current,
        sessions: current.sessions.filter((session) => !closing.includes(session)),
      }));
    },
  );

  const shutdown: DeviceService["Service"]["shutdown"] = Effect.fn("DeviceService.shutdown")(
    function* (input) {
      const host = yield* resolveHost(input.hostId);
      yield* shutdownDevice(host.id, input.deviceId, input.platform);
      // Sessions on a powered-off device are stale in every thread.
      yield* publish((current) => ({
        ...current,
        sessions: current.sessions.filter(
          (session) => !(session.hostId === host.id && session.deviceId === input.deviceId),
        ),
      }));
    },
  );

  const screenshot: DeviceService["Service"]["screenshot"] = Effect.fn("DeviceService.screenshot")(
    function* (input) {
      const { ready, device } = yield* resolveDevice(input.hostId, input.deviceId);
      const url = `${ready.hub.origin}${vendorPrefix(device.platform)}/api/screenshot?device=${encodeURIComponent(device.id)}`;
      const png = yield* httpClient.execute(hubRequest(ready, HttpClientRequest.post(url))).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.arrayBuffer),
        Effect.map((buffer) => new Uint8Array(buffer)),
        Effect.scoped,
        Effect.timeout(SCREENSHOT_TIMEOUT),
        Effect.mapError(
          (cause) =>
            new DeviceOperationError({
              operation: "screenshot",
              reason: "request_failed",
              cause,
            }),
        ),
      );
      return { device, png };
    },
  );

  const resolveDevice = Effect.fn("DeviceService.resolveDevice")(function* (
    hostId: DeviceHostId | undefined,
    deviceId: DeviceId,
  ) {
    const host = yield* resolveHost(hostId);
    const ready = yield* readiness(host.id);
    const { state } = yield* SynchronizedRef.get(stateRef);
    const device =
      findDevice(state, host.id, deviceId) ?? findDevice(yield* refresh(ready), host.id, deviceId);
    if (!device) return yield* new DeviceNotFoundError({ hostId: host.id, deviceId });
    return { ready, device };
  });

  const detail: DeviceService["Service"]["detail"] = Effect.fn("DeviceService.detail")(
    function* (input) {
      const { ready, device } = yield* resolveDevice(input.hostId, input.deviceId);
      const read = yield* readDeviceDetail(ready, device.platform, device.id);
      return {
        hostId: ready.hostId,
        deviceId: device.id,
        settings: read.settings,
        foregroundApp: read.foregroundApp,
        readAt: DateTime.formatIso(yield* DateTime.now),
      };
    },
  );

  const action: DeviceService["Service"]["action"] = Effect.fn("DeviceService.action")(
    function* (input) {
      const { ready, device } = yield* resolveDevice(input.hostId, input.deviceId);
      yield* runDeviceAction(ready, device.platform, { ...input, deviceId: device.id });
      return yield* detail({ hostId: ready.hostId, deviceId: device.id });
    },
  );

  const sessionsForThread: DeviceService["Service"]["sessionsForThread"] = (threadId) =>
    SynchronizedRef.get(stateRef).pipe(
      Effect.map(({ state }) => state.sessions.filter((session) => session.threadId === threadId)),
    );

  return {
    ...DeviceService.of({
      testHost,
      updateTool: (tool) =>
        withLifecycleLock(
          Effect.gen(function* () {
            if (!installTool)
              return yield* new DeviceOperationError({
                operation: "update device tool",
                reason: "request_failed",
                cause: new Error("Tool installation is unavailable in this device service."),
              });
            yield* installTool(tool);
            return yield* inspect;
          }),
        ),
      retryHost,
      inspect,
      agentCli: Effect.fail(
        new DeviceHostUnavailableError({
          hostId: LOCAL_DEVICE_HOST_ID,
          reason: "Agent CLI installation is unavailable in this device service.",
        }),
      ),
      agentTarget: (input) =>
        Effect.gen(function* () {
          const host = yield* resolveHost(input.hostId);
          const ready = yield* agentReadinessIfSupported(input.hostId);
          if (!ready)
            return yield* new DeviceHostUnavailableError({
              hostId: input.hostId,
              reason:
                "Agent device access requires enabled device support, agent access, and an available simulator platform on this host.",
            });
          const configPath = yield* withHostsKept(
            Effect.gen(function* () {
              if (hosts.get(host.id) !== host)
                return yield* new DeviceHostUnavailableError({
                  hostId: host.id,
                  reason: "The device settings of this computer changed. Try again.",
                });
              return yield* configureAgent(input.hostId, ready);
            }),
          );
          const session = yield* agentDeviceSession(
            input.threadId,
            input.hostId,
            input.deviceId,
          ).pipe(Effect.provideService(Crypto.Crypto, crypto));
          return ["--config", configPath, "--session", session];
        }),
      state: SynchronizedRef.get(stateRef).pipe(Effect.map(({ state }) => state)),
      subscribe: PubSub.subscribe(statePubSub),
      configure,
      list,
      listSoon,
      listHostSoon,
      listHost,
      open,
      close,
      shutdown,
      detail,
      action,
      screenshot,
      readiness,
      readinessIfSupported,
      agentReadinessIfSupported,
      currentReadiness,
      sessionsForThread,
    }),
    setHostStatus,
    withLifecycleLock,
    refreshHosts: Effect.gen(function* () {
      const summaries = yield* Effect.forEach(hosts.values(), (host) => host.summary);
      const unchanged = (id: DeviceHostId) =>
        hosts.has(id) && hosts.get(id) === publishedHosts.get(id);
      yield* publish((state) => ({
        ...state,
        hosts: summaries,
        hostStatuses: Object.fromEntries(
          Object.entries(state.hostStatuses).filter(([id]) => unchanged(id)),
        ),
        devices: state.devices.filter((device) => unchanged(device.hostId)),
        sessions: state.sessions.filter((session) => unchanged(session.hostId)),
      }));
      publishedHosts = new Map(hosts);
    }),
  };
});

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const localHost = yield* DeviceHost.DeviceHost;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const settings = yield* ServerSettings.ServerSettingsService;
  const scope = yield* Scope.Scope;
  const hosts = new Map<DeviceHostId, DeviceHost.DeviceHost["Service"]>([
    [localHost.id, localHost],
  ]);
  const crypto = yield* Crypto.Crypto;
  const configPath = (hostId: DeviceHostId) =>
    agentDeviceConfigPath(config.stateDir, hostId, path).pipe(
      Effect.provideService(Crypto.Crypto, crypto),
    );
  const configureAgent = (hostId: DeviceHostId, ready: DeviceHost.DeviceHostAgentReady) =>
    Effect.gen(function* () {
      const file = yield* configPath(hostId);
      yield* writeAgentDeviceConfig(file, ready.agentDevice);
      return file;
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) =>
          new DeviceOperationError({
            operation: "configure agent",
            reason: "settings_failed",
            cause,
          }),
      ),
    );
  const probeContext =
    yield* Effect.context<Effect.Services<ReturnType<typeof SshDeviceHost.probe>>>();
  const localTargetContext =
    yield* Effect.context<Effect.Services<ReturnType<typeof isLocalSshDeviceHost>>>();
  const service = yield* makeWithHosts(
    hosts,
    (host) =>
      Effect.gen(function* () {
        if (yield* isLocalSshDeviceHost(host).pipe(Effect.provide(localTargetContext))) {
          return yield* localHost.summary;
        }
        return yield* SshDeviceHost.probe(host).pipe(Effect.provide(probeContext));
      }).pipe(
        Effect.mapError(
          (error) =>
            new DeviceOperationError({
              operation: "probe host",
              reason: "request_failed",
              cause: error,
            }),
        ),
      ),
    configureAgent,
    (tool) =>
      (tool === "hub" ? ensureDeviceHub(config.baseDir) : ensureAgentDevice(config.baseDir)).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.provideService(ProcessRunner.ProcessRunner, runner),
        Effect.mapError(
          (cause) =>
            new DeviceOperationError({
              operation: "update device tool",
              reason: "command_failed",
              cause,
            }),
        ),
      ),
  );
  const hostContext =
    yield* Effect.context<Effect.Services<ReturnType<typeof SshDeviceHost.make>>>();
  const configured = new Map<string, { config: SshDeviceHostConfig; scope: Scope.Closeable }>();
  const reconcile = (configuredHosts: ReadonlyArray<SshDeviceHostConfig>) =>
    Effect.gen(function* () {
      const next = yield* remoteSshDeviceHosts(configuredHosts).pipe(
        Effect.provide(localTargetContext),
      );
      const removed = yield* service.withLifecycleLock(
        Effect.gen(function* () {
          const removed: Array<{ id: string; scope: Scope.Closeable }> = [];
          for (const [id, previous] of configured) {
            if (
              next.some(
                (host) =>
                  host.id === id &&
                  host.label === previous.config.label &&
                  host.target === previous.config.target &&
                  host.port === previous.config.port &&
                  host.identityFile === previous.config.identityFile,
              )
            )
              continue;
            hosts.delete(id);
            configured.delete(id);
            removed.push({ id, scope: previous.scope });
          }
          if (removed.length > 0) yield* service.refreshHosts;
          return removed;
        }),
      );
      // Stop old writers before deleting config files or publishing replacements, without blocking healthy hosts.
      yield* Effect.forEach(
        removed,
        ({ id, scope }) =>
          Effect.gen(function* () {
            yield* Scope.close(scope, Exit.void);
            yield* fs.remove(yield* configPath(id), { force: true }).pipe(Effect.ignore);
          }),
        { concurrency: 4, discard: true },
      );
      yield* service.withLifecycleLock(
        Effect.gen(function* () {
          let added = false;
          for (const host of next) {
            if (configured.has(host.id)) continue;
            added = true;
            const hostScope = yield* Scope.fork(scope);
            const instance = yield* SshDeviceHost.make(
              host,
              (ready) =>
                configureAgent(host.id, ready).pipe(
                  Effect.asVoid,
                  Effect.mapError(
                    (error) =>
                      new DeviceHost.DeviceHostError({
                        hostId: host.id,
                        step: "configuring agent access",
                        cause: error,
                      }),
                  ),
                ),
              (status, detail) =>
                service
                  .setHostStatus(host.id, { status, ...(detail ? { detail } : {}) })
                  .pipe(Effect.asVoid),
            ).pipe(Effect.provideService(Scope.Scope, hostScope), Effect.provide(hostContext));
            hosts.set(host.id, instance);
            configured.set(host.id, { config: host, scope: hostScope });
          }
          // Refresh again after removed scopes closed so a late status write from an old host cannot linger.
          if (added || removed.length > 0) yield* service.refreshHosts;
        }),
      );
    });
  const changes = yield* settings.subscribeChanges;
  yield* reconcile((yield* settings.getSettings).deviceHosts);
  yield* changes.pipe(
    Stream.runForEach((value) => reconcile(value.deviceHosts)),
    Effect.forkIn(scope),
  );
  yield* Effect.addFinalizer(() =>
    Effect.forEach(configured.values(), (value) => Scope.close(value.scope, Exit.void), {
      discard: true,
      concurrency: 4,
    }),
  );
  return {
    ...service,
    agentCli: resolveNodeExecutable("Device automation").pipe(
      Effect.andThen(ensureAgentDevice(config.baseDir)),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.map((tool) => tool.entryPath),
      Effect.mapError((error) =>
        error._tag === "NodeRuntimeUnavailableError"
          ? new DeviceHostUnavailableError({
              hostId: LOCAL_DEVICE_HOST_ID,
              reason: nodeRuntimeUnavailableMessage("Device automation"),
              cause: error,
            })
          : new DeviceOperationError({
              operation: "install agent CLI",
              reason: "command_failed",
              cause: error,
            }),
      ),
    ),
  };
});

export const layer = Layer.effect(DeviceService, make).pipe(Layer.provide(LocalDeviceHost.layer));

/** State stream for WS subscribers: current snapshot first, then every change. */
export const stateStream = (service: DeviceService["Service"]): Stream.Stream<DeviceServiceState> =>
  Stream.unwrap(
    Effect.gen(function* () {
      // Subscribe before reading the snapshot so no change between the two
      // is lost; the scope lives as long as the stream does.
      const subscription = yield* service.subscribe;
      const initial = yield* service.state;
      return Stream.concat(Stream.make(initial), Stream.fromSubscription(subscription));
    }),
  ).pipe(Stream.scoped);
