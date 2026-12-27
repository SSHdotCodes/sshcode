import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  E2eDeviceError,
  EnvironmentAuthorizationError,
  authScopeRequiredResponse,
  scopesGrant,
  type E2eDeviceListResult,
  type E2eDeviceRecord,
  type E2eDeviceRemoveInput,
  type E2eDeviceRemoveResult,
} from "@t3tools/contracts";
import { nodeNoisePrimitives } from "@t3tools/shared/e2e/node";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { E2eRequestSession } from "../auth/E2eRequestSession.ts";
import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as Devices from "./E2eDeviceStore.ts";

const E2E_DEVICE_SUBJECT_PREFIX = "e2e-device:";

export function currentE2eDeviceId(
  session: Pick<EnvironmentAuth.AuthenticatedSession, "subject">,
  devices?: ReadonlyArray<Pick<Devices.Device, "id" | "publicKey">>,
  devicePublicKey?: Uint8Array,
): string | undefined {
  if (session.subject.startsWith(E2E_DEVICE_SUBJECT_PREFIX)) {
    const id = session.subject.slice(E2E_DEVICE_SUBJECT_PREFIX.length);
    if (Devices.deviceIdPattern.test(id)) return id;
  }
  if (devicePublicKey !== undefined && devices !== undefined) {
    return devices.find((device) =>
      nodeNoisePrimitives.equal(Buffer.from(device.publicKey, "base64url"), devicePublicKey),
    )?.id;
  }
  return undefined;
}

export interface E2eDevicesRpcContext {
  readonly store: Devices.E2eDeviceStore["Service"] | undefined;
  readonly session: Pick<EnvironmentAuth.AuthenticatedSession, "subject" | "scopes">;
  readonly directOwner: boolean;
  readonly devicePublicKey?: Uint8Array | undefined;
}

const resolveRequestDevicePublicKey = (context: E2eDevicesRpcContext) =>
  context.devicePublicKey !== undefined
    ? Effect.succeed(context.devicePublicKey)
    : Effect.map(
        Effect.serviceOption(E2eRequestSession),
        (provided) => Option.getOrUndefined(provided)?.devicePublicKey,
      );

function toPublicDeviceRecord(
  device: Devices.Device,
  currentDeviceId: string | undefined,
): E2eDeviceRecord {
  return {
    id: device.id,
    label: device.label,
    kind: device.kind,
    enrolledAt: device.enrolledAt,
    enrolledVia: device.enrolledVia,
    ...(currentDeviceId === undefined ? {} : { current: device.id === currentDeviceId }),
  };
}

/**
 * Lists enrolled E2E devices for a direct owner with `access:read`.
 * Never includes public keys or web origins.
 */
export const listE2eDevices = (
  context: E2eDevicesRpcContext,
): Effect.Effect<E2eDeviceListResult, E2eDeviceError | EnvironmentAuthorizationError> =>
  Effect.gen(function* () {
    if (!scopesGrant(context.session.scopes, AuthAccessReadScope)) {
      return yield* new EnvironmentAuthorizationError({
        message: `The authenticated token is missing required scope: ${AuthAccessReadScope}.`,
        ...authScopeRequiredResponse(AuthAccessReadScope),
      });
    }
    if (!context.directOwner) {
      return yield* new EnvironmentAuthorizationError({
        message: "This only works in SSHCode on the computer itself, or on a phone you added.",
        ...authScopeRequiredResponse(AuthAccessReadScope),
      });
    }
    if (!context.store) {
      return { devices: [] };
    }
    const state = yield* context.store.state;
    if (state.status === "locked") {
      return { devices: [] };
    }
    const devicePublicKey = yield* resolveRequestDevicePublicKey(context);
    const currentDeviceId = currentE2eDeviceId(
      context.session,
      state.document.devices,
      devicePublicKey,
    );
    return {
      devices: state.document.devices.map((device) =>
        toPublicDeviceRecord(device, currentDeviceId),
      ),
    };
  });

/**
 * Removes an enrolled E2E device for a direct owner with `access:write`.
 * `E2eDeviceStore.removeDevice` updates state and notifies `awaitInvalidation` and
 * `changes`, which immediately closes the device's live encrypted sessions and channel grants.
 */
export const removeE2eDevice = (
  input: E2eDeviceRemoveInput,
  context: E2eDevicesRpcContext,
): Effect.Effect<E2eDeviceRemoveResult, E2eDeviceError | EnvironmentAuthorizationError> =>
  Effect.gen(function* () {
    if (!scopesGrant(context.session.scopes, AuthAccessWriteScope)) {
      return yield* new EnvironmentAuthorizationError({
        message: `The authenticated token is missing required scope: ${AuthAccessWriteScope}.`,
        ...authScopeRequiredResponse(AuthAccessWriteScope),
      });
    }
    if (!context.directOwner) {
      return yield* new EnvironmentAuthorizationError({
        message: "This only works in SSHCode on the computer itself, or on a phone you added.",
        ...authScopeRequiredResponse(AuthAccessWriteScope),
      });
    }
    if (!Devices.deviceIdPattern.test(input.id)) {
      return yield* new E2eDeviceError({
        message: "This device is not known here. Reload the page.",
      });
    }
    const subjectDeviceId = currentE2eDeviceId(context.session);
    if (subjectDeviceId !== undefined && input.id === subjectDeviceId) {
      return yield* new E2eDeviceError({ message: "You cannot remove the current device." });
    }
    if (!context.store) {
      return yield* new E2eDeviceError({ message: "End-to-end device management is unavailable." });
    }
    const devicePublicKey = yield* resolveRequestDevicePublicKey(context);
    if (devicePublicKey !== undefined) {
      const currentDevice = yield* context.store
        .findDevice(devicePublicKey)
        .pipe(Effect.mapError((error) => new E2eDeviceError({ message: error.message })));
      if (currentDevice !== undefined && currentDevice.id === input.id) {
        return yield* new E2eDeviceError({ message: "You cannot remove the current device." });
      }
    }
    const removed = yield* context.store
      .removeDevice(input.id)
      .pipe(Effect.mapError((error) => new E2eDeviceError({ message: error.message })));
    return { removed };
  });
