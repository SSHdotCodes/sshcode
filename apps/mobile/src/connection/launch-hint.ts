import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { usableDigest } from "@t3tools/client-runtime/platform";
import { type EnvironmentId, ORCHESTRATION_V2_WS_METHODS, WS_METHODS } from "@t3tools/contracts";

import * as NativeWebSocket from "../native/nativeWebSocket";
import { launchHintJson } from "../native/nativeWebSocketLaunchHint";
import { readBootSnapshotSync, type BootSnapshot } from "../persistence/boot-snapshot";
import { MOBILE_SERVER_CONFIG_SUBSCRIPTION_OPTIONS } from "./server-config-options";

/**
 * Encodes Effect `RpcSerialization.layerJson` Request frames matching the exact payloads
 * `RpcSession` and `EnvironmentShellState` issue on cold launch, so `BootstrapProtocolAdapter`
 * adopts the pre-sent native streams with zero payload drift.
 */
export function buildBootstrapFramesForEnvironment(
  environmentId: EnvironmentId,
  snapshot: BootSnapshot | null = readBootSnapshotSync(),
): ReadonlyArray<string> {
  const cursor = snapshot?.syncCursors?.[environmentId];
  const frames: Array<string> = [];

  // Only pipeline `boot:config` when `knownConfigDigest` is persisted so `session.ts` skips
  // disk `heldCatalogs` and sends the exact same payload shape on cold launch.
  const knownConfigDigest = usableDigest(cursor?.serverConfigDigest);
  if (knownConfigDigest !== undefined) {
    frames.push(
      JSON.stringify({
        _tag: "Request",
        id: "boot:config",
        tag: WS_METHODS.subscribeServerConfig,
        payload: {
          ...MOBILE_SERVER_CONFIG_SUBSCRIPTION_OPTIONS,
          reuseProviderCatalogs: true,
          reuseWorkspaceCatalogs: true,
          knownConfigDigest,
        },
        headers: [],
      }),
    );
  }

  if (
    typeof cursor?.shellSequence === "number" &&
    Number.isInteger(cursor.shellSequence) &&
    cursor.shellSequence > 0
  ) {
    const shellPayload: Record<string, unknown> = {
      afterSequence: cursor.shellSequence,
      ...(cursor.decorationCursor === undefined
        ? {}
        : { decorationCursor: cursor.decorationCursor }),
      ...(typeof cursor.knownProjectIdentities === "string" &&
      cursor.knownProjectIdentities.length > 0
        ? { knownProjectIdentities: cursor.knownProjectIdentities }
        : {}),
      ...(cursor.idleSubagentsOmitted === true ? { omitIdleSubagents: true } : {}),
      ...(cursor.idleAppOwnedSubagentsOmitted === true ? { omitIdleAppOwnedSubagents: true } : {}),
      requestCompletionMarker: true,
    };
    frames.push(
      JSON.stringify({
        _tag: "Request",
        id: "boot:shell",
        tag: ORCHESTRATION_V2_WS_METHODS.subscribeShell,
        payload: shellPayload,
        headers: [],
      }),
    );
  }

  return frames;
}

interface ValidatedHeaderSocket {
  readonly prepared: PreparedConnection;
  readonly socketUrl: string;
}

const validatedSockets = new Map<EnvironmentId, ValidatedHeaderSocket>();
let activeHintEnvironmentId: EnvironmentId | null = null;
let lastWrittenHintJson: string | null = null;

function writeHintForValidated(validated: ValidatedHeaderSocket): void {
  const bootstrapFrames = buildBootstrapFramesForEnvironment(validated.prepared.environmentId);
  const hint = launchHintJson(validated.prepared, validated.socketUrl, { bootstrapFrames });
  if (hint === null) {
    NativeWebSocket.forgetLaunchHint(validated.prepared.environmentId);
    if (activeHintEnvironmentId === validated.prepared.environmentId) {
      lastWrittenHintJson = null;
    }
    return;
  }
  if (hint === lastWrittenHintJson) return;
  lastWrittenHintJson = hint;
  NativeWebSocket.setLaunchHint(hint);
}

/**
 * Records a validated header-authorized socket and persists the native `T3EarlySocket` launch
 * hint (with pipelined bootstrap frames) when the endpoint is TLS or loopback.
 */
export function recordValidatedHeaderSocket(input: ValidatedHeaderSocket): void {
  if (input.prepared.e2e === true || input.prepared.plaintextChosen === true) {
    // This route connects inside the encrypted socket: this device remembers the server's
    // key. A hint from a plaintext socket would open that socket at the next launch and send
    // the first requests outside the encryption, so it goes, validated or not. That holds for
    // a plaintext socket its user chose as well: the choice is for when the encrypted one
    // cannot be made, and the launch has not tried it yet.
    forgetEnvironmentLaunchHint(input.prepared.environmentId);
    return;
  }
  const probeHint = launchHintJson(input.prepared, input.socketUrl);
  if (probeHint === null) {
    const existingTlsHint = validatedSockets.get(input.prepared.environmentId);
    if (existingTlsHint !== undefined) {
      // A temporary plain-HTTP fallback must not write an insecure hint or wipe a validated TLS hint.
      writeHintForValidated(existingTlsHint);
      return;
    }
    NativeWebSocket.forgetLaunchHint(input.prepared.environmentId);
    if (activeHintEnvironmentId === input.prepared.environmentId) {
      activeHintEnvironmentId = null;
      lastWrittenHintJson = null;
    }
    return;
  }
  validatedSockets.set(input.prepared.environmentId, input);
  activeHintEnvironmentId = input.prepared.environmentId;
  writeHintForValidated(input);
}

/**
 * Re-encodes and updates the native launch hint after boot-snapshot sync cursors advance
 * for the active hint environment.
 */
export function refreshLaunchHintForEnvironment(environmentId: EnvironmentId): void {
  if (activeHintEnvironmentId !== environmentId) return;
  const validated = validatedSockets.get(environmentId);
  if (validated === undefined) return;
  writeHintForValidated(validated);
}

/** Refreshes the active native launch hint (e.g. synchronously on AppState background). */
export function refreshActiveLaunchHint(): void {
  if (activeHintEnvironmentId === null) return;
  const validated = validatedSockets.get(activeHintEnvironmentId);
  if (validated === undefined) return;
  writeHintForValidated(validated);
}

/** Clears cached state and forgets any persisted native launch hint for an environment. */
export function forgetEnvironmentLaunchHint(environmentId: EnvironmentId): void {
  validatedSockets.delete(environmentId);
  if (activeHintEnvironmentId === environmentId) {
    activeHintEnvironmentId = null;
    lastWrittenHintJson = null;
  }
  NativeWebSocket.forgetLaunchHint(environmentId);
}

/** Resets module state between isolated unit tests. */
export function resetLaunchHintStateForTests(): void {
  validatedSockets.clear();
  activeHintEnvironmentId = null;
  lastWrittenHintJson = null;
}
