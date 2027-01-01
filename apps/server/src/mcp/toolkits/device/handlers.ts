import {
  type DeviceError,
  type DeviceHostId,
  type DeviceHostSummary,
  type DeviceId,
  type DevicePlatform,
  type DeviceServiceState,
  type DeviceSummary,
  type DeviceToolCloseInput,
  type DeviceToolDevice,
  type DeviceToolError,
  type DeviceToolHost,
  type DeviceToolOpenInput,
  type DeviceToolOpenResult,
  type DeviceToolScreenshotResult,
  type DeviceToolTargetInput,
  DeviceToolUnavailableError,
  LOCAL_DEVICE_HOST_ID,
  type OrchestratorMcpFailure,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ServerConfig from "../../../config.ts";
import { ensureAgentDeviceShim } from "../../../device/AgentDeviceShim.ts";
import { nodeRuntimeUnavailableMessage } from "@t3tools/shared/nodeRuntime";

import * as DeviceService from "../../../device/DeviceService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as AnswerSoon from "../../../utils/answerSoon.ts";
import { loadCaller, refuseRestrictedCaller } from "../../threadAccess.ts";
import { DeviceScreenshotToolkit, DeviceStandardToolkit, DeviceToolkit } from "./tools.ts";

const otherHost = (hostId: DeviceHostId) => (hostId === LOCAL_DEVICE_HOST_ID ? {} : { hostId });

const toolDevice = (device: DeviceSummary): DeviceToolDevice => ({
  id: device.id,
  ...(device.version.toLowerCase().includes(device.platform) ? {} : { platform: device.platform }),
  name: device.name,
  version: device.version,
  ...otherHost(device.hostId),
  ...(device.booted ? { booted: true } : {}),
  ...(device.physical ? { physical: true } : {}),
});

const toolHost = (host: DeviceHostSummary): DeviceToolHost => ({
  id: host.id,
  label: host.label,
  platforms: host.platforms,
  ...(host.toolInspectionError === undefined
    ? {}
    : { toolInspectionError: host.toolInspectionError }),
  ...(host.hubInstalled ? {} : { hubInstalled: false }),
  ...(host.agentDeviceInstalled ? {} : { agentDeviceInstalled: false }),
});

/** The flags that pin every agent-device command to one device. */
export function agentDeviceTargetArgs(device: DeviceSummary): ReadonlyArray<string> {
  return device.platform === "ios"
    ? ["--platform", "ios", "--udid", device.id]
    : ["--platform", "android", "--serial", device.id];
}

/**
 * Just-in-time guidance returned from `device_open`. This is the one place
 * the agent learns how to drive the device, so it lives with the tool result
 * rather than in the always-on prompt block; threads that never open a device
 * never pay for it.
 */
export function agentDeviceQuickStart(
  device: DeviceSummary,
  targetArgs = agentDeviceTargetArgs(device),
  command = "agent-device",
): string {
  const executable = /^[a-zA-Z0-9_./:-]+$/.test(command)
    ? command
    : "'" + command.replaceAll("'", "'\"'\"'") + "'";
  const target = targetArgs
    .map((arg) =>
      /^[a-zA-Z0-9_./:-]+$/.test(arg) ? arg : "'" + arg.replaceAll("'", "'\"'\"'") + "'",
    )
    .join(" ");
  const platformNotes =
    device.platform === "ios"
      ? "First use builds an XCTest runner and can take a couple of minutes; later commands are fast."
      : "The Android snapshot runner installs itself on first use.";
  return [
    `The user is watching ${device.name} (${device.version}) in the Device panel.`,
    `Use the returned agentDevice.command (${executable}) with EVERY agentDevice.targetArgs (${target}) on every command, including --config and --session. Login shells may reset PATH.`,
    "Subcommands (append to that launcher, with all target args):",
    "  open <bundle-or-package-id> [<deep-link-url>]",
    "  snapshot -i                  # accessibility tree with @eN refs",
    "  click @e3",
    '  fill @e5 "text"',
    "  screenshot /tmp/shot.png     # or call device_screenshot",
    "  install <app> <path-to-.app-or-.apk>",
    "  help                        # workflow guides; <command> --help for flags",
    "Prefer snapshot refs over coordinates and agent-device for driving. simctl, adb, and xcrun remain available for anything it does not cover.",
    "For remote hosts, arrange builds, app installation, and Metro reverse forwarding yourself. SSHCode provides discovery, streaming, and control only.",
    "Target args isolate concurrent devices and hosts; opening another does not switch these commands.",
    platformNotes,
  ].join("\n");
}

/** What a chat that was given the guide above reads for its next devices. */
export const agentDeviceReminder =
  "As before: every agentDevice.targetArgs on every command. Subcommand `help` lists the others.";

const requireDeviceAccess = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.requireThreadMcpCapability("device").pipe(
    Effect.mapError(
      () =>
        new DeviceToolUnavailableError({
          reason: "Agent device access is turned off for this environment.",
        }),
    ),
  );
  const caller = yield* loadCaller();
  yield* refuseRestrictedCaller(
    caller.threads,
    caller.caller,
    "Device tools are not available in a linked chat.",
  );
  return scope;
});

const pickDevice = (
  devices: ReadonlyArray<DeviceSummary>,
  input: {
    readonly deviceId?: DeviceId | undefined;
    readonly platform?: DevicePlatform | undefined;
    readonly hostId?: DeviceHostId | undefined;
  },
): Effect.Effect<DeviceSummary, DeviceToolUnavailableError> =>
  Effect.gen(function* () {
    const hostId = input.hostId ?? LOCAL_DEVICE_HOST_ID;
    if (input.deviceId !== undefined) {
      const match = DeviceService.findDevice({ devices }, hostId, input.deviceId);
      if (match) return match;
      return yield* new DeviceToolUnavailableError({
        reason: `No device ${input.deviceId} on host ${hostId}. Call device_list for current ids.`,
      });
    }
    const candidates = devices.filter(
      (device) =>
        device.hostId === hostId &&
        (input.platform === undefined || device.platform === input.platform),
    );
    if (candidates.length === 0) {
      return yield* new DeviceToolUnavailableError({
        reason:
          input.platform === undefined
            ? "No simulators or emulators were found. Call device_list to see why."
            : `No ${input.platform} devices were found on host ${hostId}. Call device_list to see why.`,
      });
    }
    const platforms = new Set(candidates.map((device) => device.platform));
    if (input.platform === undefined && platforms.size > 1) {
      return yield* new DeviceToolUnavailableError({
        reason: "Both iOS and Android devices are available; pass platform or deviceId.",
      });
    }
    return candidates.find((device) => device.booted) ?? candidates[0]!;
  });

const toolError = (error: DeviceError | DeviceToolUnavailableError | OrchestratorMcpFailure) =>
  error;

/** What a `device_open` that is not done yet waits for, from what the Device panel shows. */
const stillOpening = (state: DeviceServiceState, threadId: ThreadId, hostId: DeviceHostId) => {
  const booting = state.bootingDevices?.find(
    (device) => device.threadId === threadId && device.hostId === hostId,
  );
  const waitsFor =
    booting !== undefined
      ? `${booting.name} is booting.`
      : (DeviceService.whyListIsNotCurrent(state.hostStatuses[hostId]) ??
        "The device is still opening.");
  return new DeviceToolUnavailableError({
    reason: `${waitsFor} It goes on; call device_open again to wait for it.`,
  });
};

const openDevice = Effect.fnUntraced(function* (threadId: ThreadId, input: DeviceToolOpenInput) {
  const devices = yield* DeviceService.DeviceService;
  const state = yield* devices.listHost(input.hostId ?? LOCAL_DEVICE_HOST_ID, input.deviceId);
  if (state.hostStatus === "disabled") {
    return yield* new DeviceToolUnavailableError({
      reason:
        "Device support is off. Ask the user to enable it in the Device panel before installing or starting device tools.",
    });
  }
  const notCurrent = DeviceService.whyListIsNotCurrent(
    state.hostStatuses[input.hostId ?? LOCAL_DEVICE_HOST_ID],
  );
  const target = yield* pickDevice(state.devices, input).pipe(
    // Missing from a list that did not arrive says nothing about the device.
    Effect.mapError((missing) =>
      notCurrent === undefined
        ? missing
        : new DeviceToolUnavailableError({
            reason: `${notCurrent} Call device_open again in a minute.`,
          }),
    ),
  );
  // Resolve consent and agent connectivity before booting or registering a session.
  const agentArgs = yield* devices.agentTarget({
    threadId,
    hostId: target.hostId,
    deviceId: target.id,
  });
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const shimDir = yield* ensureAgentDeviceShim({
    entryPath: yield* devices.agentCli,
    stateDir: config.stateDir,
  }).pipe(
    Effect.mapError(
      (error) =>
        new DeviceToolUnavailableError({
          reason:
            error._tag === "NodeRuntimeUnavailableError"
              ? nodeRuntimeUnavailableMessage("Device automation")
              : "Could not prepare the agent-device launcher.",
          cause: error,
        }),
    ),
  );
  const command = path.join(shimDir, platform === "win32" ? "agent-device.cmd" : "agent-device");
  const session = yield* devices.open({
    threadId,
    hostId: target.hostId,
    deviceId: target.id,
    platform: target.platform,
  });
  const after = yield* devices.state.pipe(
    Effect.onError(() =>
      devices
        .close({ threadId, hostId: session.hostId, deviceId: session.deviceId })
        .pipe(Effect.ignoreCause),
    ),
  );
  const device =
    after.devices.find(
      (candidate) => candidate.hostId === session.hostId && candidate.id === session.deviceId,
    ) ?? target;
  const targetArgs = [...agentDeviceTargetArgs(device), ...agentArgs];
  return {
    device: toolDevice(device),
    agentDevice: { command, targetArgs },
    quickStart: agentDeviceQuickStart(device, targetArgs, command),
  };
});

const GUIDE_KNOWN_MS = 60 * 60_000;

/** A finished open is quick to ask for again; after a failed one that would install or boot anew. */
const makeDeviceOpen = AnswerSoon.make<DeviceToolOpenResult, DeviceToolError>({
  keep: Exit.isFailure,
  keepFor: "5 minutes",
}).pipe(
  Effect.map((openSoon) => {
    // By chat and platform. Told anew each hour: compaction may have dropped it by then.
    const toldAt = new Map<string, number>();
    return McpToolAccess.actsAsCaller((input: DeviceToolOpenInput) =>
      Effect.gen(function* () {
        const scope = yield* requireDeviceAccess;
        const { threadId } = scope.thread;
        const hostId = input.hostId ?? LOCAL_DEVICE_HOST_ID;
        const devices = yield* DeviceService.DeviceService;
        const opened = yield* openSoon({
          key: [threadId, hostId, input.platform ?? "", input.deviceId ?? ""].join("\n"),
          work: openDevice(threadId, input),
          still: () =>
            Effect.flatMap(devices.state, (state) =>
              Effect.fail(stillOpening(state, threadId, hostId)),
            ),
        });
        const now = yield* Clock.currentTimeMillis;
        const [, platform] = opened.agentDevice.targetArgs;
        const guide = `${threadId}\n${platform}`;
        const told = toldAt.get(guide);
        if (told !== undefined && now - told < GUIDE_KNOWN_MS)
          return { ...opened, quickStart: agentDeviceReminder };
        toldAt.set(guide, now);
        return opened;
      }).pipe(Effect.mapError(toolError)),
    );
  }),
);

/** Walks PNG chunk framing so a response cut off mid-IDAT or missing IDAT/IEND is rejected. */
const isCompletePng = (png: Buffer): boolean => {
  if (png.length < 45) return false;
  let offset = 8;
  let hasIdat = false;
  while (offset + 12 <= png.length) {
    const length = png.readUInt32BE(offset);
    if (length > 0x7fffffff || offset + 12 + length > png.length) return false;
    for (let i = offset + 4; i < offset + 8; i++) {
      const byte = png[i]!;
      if (!((byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a))) return false;
    }
    const type = png.subarray(offset + 4, offset + 8).toString("latin1");
    if (offset === 8 && (type !== "IHDR" || length !== 13)) return false;
    if (type === "IDAT" && length > 0) hasIdat = true;
    const next = offset + 12 + length;
    if (type === "IEND") {
      return (
        hasIdat &&
        length === 0 &&
        png.readUInt32BE(offset + 8) === 0xae426082 &&
        next === png.length
      );
    }
    offset = next;
  }
  return false;
};

const takeScreenshot = Effect.fnUntraced(function* (
  threadId: ThreadId,
  input: DeviceToolTargetInput,
) {
  const devices = yield* DeviceService.DeviceService;
  const sessions = yield* devices.sessionsForThread(threadId);
  const state = yield* devices.state;
  // Only devices this thread opened: another thread's device is not this agent's to watch.
  const hostId =
    input.deviceId === undefined ? input.hostId : (input.hostId ?? LOCAL_DEVICE_HOST_ID);
  const target = sessions.findLast(
    (session) =>
      (hostId === undefined || session.hostId === hostId) &&
      (input.deviceId === undefined || DeviceService.isSessionOf(state, session, input.deviceId)),
  );
  if (!target) {
    return yield* new DeviceToolUnavailableError({
      reason:
        input.deviceId === undefined
          ? "No device is open in this thread. Call device_open first."
          : `Device ${input.deviceId} on host ${hostId} is not open in this thread. Call device_open first.`,
    });
  }
  const shot = yield* devices.screenshot(target);
  const png = Buffer.from(shot.png.buffer, shot.png.byteOffset, shot.png.byteLength);
  const dimensions = pngDimensions(png);
  if (!dimensions.width || !dimensions.height || !isCompletePng(png))
    return yield* new DeviceToolUnavailableError({
      reason: "The device returned no usable PNG. Try device_screenshot again.",
    });
  return {
    device: toolDevice(shot.device),
    screenshot: {
      mimeType: "image/png" as const,
      data: png.toString("base64"),
      ...dimensions,
    },
  };
});

const stillWorking = (reason: string) => () =>
  Effect.fail(new DeviceToolUnavailableError({ reason }));

const makeDeviceScreenshot = AnswerSoon.make<DeviceToolScreenshotResult, DeviceToolError>({
  // A picture nobody waited for is out of date.
  keep: () => false,
  keepFor: 0,
}).pipe(
  Effect.map((screenshotSoon) =>
    McpToolAccess.readsAsCaller((input: DeviceToolTargetInput) =>
      Effect.gen(function* () {
        const scope = yield* requireDeviceAccess;
        const { threadId } = scope.thread;
        return yield* screenshotSoon({
          key: [threadId, input.hostId ?? "", input.deviceId ?? ""].join("\n"),
          work: takeScreenshot(threadId, input),
          still: stillWorking(
            "The device has not answered yet. It goes on; call device_screenshot again to wait for it.",
          ),
        });
      }).pipe(Effect.mapError(toolError)),
    ),
  ),
);

/** The device leaves the thread at once, so only a kept failure tells of a shutdown that failed. */
const makeDeviceClose = AnswerSoon.make<Record<string, never>, DeviceToolError>({
  keep: Exit.isFailure,
  keepFor: "5 minutes",
}).pipe(
  Effect.map((closeSoon) =>
    McpToolAccess.actsAsCaller((input: DeviceToolCloseInput) =>
      Effect.gen(function* () {
        const scope = yield* requireDeviceAccess;
        const { threadId } = scope.thread;
        const devices = yield* DeviceService.DeviceService;
        return yield* closeSoon({
          key: [threadId, input.hostId ?? "", input.deviceId ?? "", input.shutdown === true].join(
            "\n",
          ),
          work: devices
            .close({
              threadId,
              ...(input.hostId === undefined ? {} : { hostId: input.hostId }),
              ...(input.deviceId === undefined ? {} : { deviceId: input.deviceId }),
              ...(input.shutdown === undefined ? {} : { shutdown: input.shutdown }),
            })
            .pipe(Effect.as({})),
          still: stillWorking(
            "The device is still shutting down. It goes on; call device_close again to wait for it.",
          ),
        });
      }).pipe(Effect.mapError(toolError)),
    ),
  ),
);

const handlers = {
  device_list: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireDeviceAccess;
      const devices = yield* DeviceService.DeviceService;
      const hostId = input?.hostId;
      const state = yield* hostId === undefined ? devices.listSoon : devices.listHostSoon(hostId);
      if (state.hostStatus === "disabled") {
        return yield* new DeviceToolUnavailableError({
          reason:
            "Device support is off. Ask the user to enable it in the Device panel before installing or starting device tools.",
        });
      }
      const open = state.sessions
        .filter((session) => session.threadId === scope.thread.threadId)
        .map((session) => ({ ...otherHost(session.hostId), deviceId: session.deviceId }));
      return {
        hostStatuses: Object.fromEntries(
          Object.entries(state.hostStatuses).filter(([id]) => !hostId || id === hostId),
        ),
        hosts: state.hosts.filter((host) => !hostId || host.id === hostId).map(toolHost),
        devices: state.devices
          .filter((device) => !hostId || device.hostId === hostId)
          .map(toolDevice),
        open,
      };
    }).pipe(Effect.mapError(toolError)),
  ),
} satisfies Pick<McpToolAccess.Handlers<typeof DeviceToolkit.tools>, "device_list">;

/** Width and height from the IHDR chunk; a PNG that lacks one reports 0×0. */
export function pngDimensions(png: Uint8Array): { width: number; height: number } {
  if (png.length < 24) return { width: 0, height: 0 };
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const isPng =
    view.getUint32(0) === 0x89504e47 &&
    view.getUint32(4) === 0x0d0a1a0a &&
    view.getUint32(12) === 0x49484452;
  return isPng
    ? { width: view.getUint32(16), height: view.getUint32(20) }
    : { width: 0, height: 0 };
}

export const layerStandard = McpToolAccess.toLayer(
  DeviceStandardToolkit,
  Effect.gen(function* () {
    return {
      ...handlers,
      device_open: yield* makeDeviceOpen,
      device_close: yield* makeDeviceClose,
    };
  }),
);

export const layerScreenshot = McpToolAccess.toLayer(
  DeviceScreenshotToolkit,
  Effect.map(makeDeviceScreenshot, (device_screenshot) => ({ device_screenshot })),
);
