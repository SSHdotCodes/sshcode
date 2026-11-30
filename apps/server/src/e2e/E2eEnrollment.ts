import {
  deriveEnrollmentPsk,
  E2E_DESKTOP_ORIGINS,
  E2E_PHONE_ORIGIN,
  encodeEnrollmentCode,
} from "@t3tools/shared/e2e/enrollment";
import { nodeNoisePrimitives } from "@t3tools/shared/e2e/node";
import {
  createNoiseHandshake,
  sshCodeNoisePrologue,
  type NoiseHandshake,
  type NoiseHandshakeResult,
  type NoiseIdentity,
} from "@t3tools/shared/e2e/noise";
import * as Clock from "effect/Clock";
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
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as OwnerSession from "../auth/OwnerSession.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Devices from "./E2eDeviceStore.ts";

const LIFETIME = Duration.minutes(10);
const BURST = 20;
const QR_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const DESKTOP_ORIGINS = new Set(E2E_DESKTOP_ORIGINS);

/**
 * The §12 origin rule for a device kind, the same for enroll and main sessions (A-E5.4,
 * A-E10a ruling 2, review-1 H1). `origin` is the upgrade's `Origin` header, `codeOrigin` the
 * client's claim in message 3. Only a `web` device may come from an allowed web origin; a
 * phone sends none or the phone constant, a desktop none or a desktop origin, a server none.
 * Main sessions also hold a web device to the origin it enrolled with.
 */
export const originAllowedForKind = (
  kind: Devices.Device["kind"],
  origin: string | undefined,
  codeOrigin: string | undefined,
  allowedWebOrigins: ReadonlyArray<string>,
): boolean => {
  switch (kind) {
    case "ios":
    case "android":
      return origin === undefined || origin === E2E_PHONE_ORIGIN;
    case "desktop":
      return origin === undefined || (DESKTOP_ORIGINS.has(origin) && origin === codeOrigin);
    case "server":
      return origin === undefined;
    case "web":
      return (
        codeOrigin !== undefined &&
        codeOrigin !== E2E_PHONE_ORIGIN &&
        !DESKTOP_ORIGINS.has(codeOrigin) &&
        allowedWebOrigins.includes(codeOrigin) &&
        (origin === undefined || origin === codeOrigin)
      );
  }
};
const MESSAGE_2 = new TextEncoder().encode('{"v":1,"vmax":1}');
const RouteKind = Schema.Literals(["tunnel", "tailscale", "lan"]);
type RouteKind = typeof RouteKind.Type;
const routeIds = { tunnel: 1, tailscale: 2, lan: 3 } as const;
export const StartInput = Schema.Struct({
  mode: Schema.optional(Schema.Literals(["qr", "typed"])),
  hints: Schema.optional(
    Schema.Array(
      Schema.Struct({
        kind: RouteKind,
        host: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9.:[\]-]{1,255}$/)),
      }),
    ).check(Schema.isMaxLength(3)),
  ),
});
type StartInput = typeof StartInput.Type;
export const KeyInput = Schema.Struct({
  publicKey: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/)),
  label: Devices.DeviceLabel,
});
type KeyInput = typeof KeyInput.Type;
const isStartInput = Schema.is(StartInput);
const isKeyInput = Schema.is(KeyInput);

const Client = Schema.Struct({
  surface: Schema.String,
  appVersion: Schema.String,
  deviceModel: Schema.optional(Schema.String),
  os: Schema.optional(Schema.String),
  connectionMethod: Schema.optional(Schema.String),
  codeOrigin: Schema.optional(Schema.String.check(Schema.isMaxLength(255))),
});
const Payload3 = Schema.Struct({
  v: Schema.Literal(1),
  vmax: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  op: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  client: Client,
  enroll: Schema.Struct({ label: Devices.DeviceLabel, kind: Devices.DeviceKind }),
  channel: Schema.optional(Schema.Literal(false)),
});
type Client = typeof Client.Type;
const decodePayload = Schema.decodeUnknownOption(Schema.fromJsonString(Payload3));

type TerminalEvent =
  | { readonly type: "added"; readonly device: Devices.Device; readonly route: string }
  | { readonly type: "expired" | "cancelled" };

export type EnrollmentEvent =
  | { readonly type: "attempt-failed"; readonly count: number }
  | TerminalEvent;

interface PendingEnrollment {
  readonly id: string;
  readonly expires: bigint;
  readonly mode: "qr" | "typed";
  readonly identity: NoiseIdentity;
  readonly psk: Uint8Array;
  readonly stop: Deferred.Deferred<void>;
  readonly events: PubSub.PubSub<EnrollmentEvent>;
  failures: number;
  terminal?: TerminalEvent;
  ended: boolean;
}

type StartReply = {
  readonly id: string;
  readonly expiresAt: string;
  readonly environmentId: string;
} & (
  | { readonly mode: "qr"; readonly qrPayload: string }
  | {
      readonly mode: "typed";
      readonly typedCode: string;
      readonly allowedWebOrigins: ReadonlyArray<string>;
    }
);

type CloseReason =
  | "device-unknown"
  | "server-error"
  | "web-origin-not-allowed"
  | "protocol-incompatible";
type EnrollmentFinish =
  | {
      readonly status: "accepted";
      readonly device: Devices.Device;
      readonly client: Client;
      readonly noise: NoiseHandshakeResult;
    }
  | {
      readonly status: "refused";
      readonly reason: CloseReason;
      readonly noise: NoiseHandshakeResult;
    };

interface EnrollmentHandshake {
  readonly message2: Uint8Array;
  readonly finish: (
    message3: Uint8Array,
    policy: {
      readonly hasLiveGrant: (key: Uint8Array) => boolean;
      readonly acceptsProtocol: (version: number) => boolean;
    },
  ) => Effect.Effect<EnrollmentFinish, EnrollmentError>;
  readonly close: () => void;
}

export class EnrollmentError extends Schema.TaggedError<EnrollmentError>()("EnrollmentError", {
  reason: Schema.Literals([
    "unavailable",
    "invalid",
    "forbidden",
    "not-found",
    "limited",
    "origin",
    "handshake",
  ]),
}) {
  override get message(): string {
    return "End-to-end enrollment could not continue.";
  }
}

export class E2eEnrollment extends Context.Service<
  E2eEnrollment,
  {
    readonly start: (
      input: StartInput,
    ) => Effect.Effect<StartReply, EnrollmentError | Devices.DeviceStoreError>;
    readonly cancel: (id: string) => Effect.Effect<boolean, EnrollmentError>;
    readonly events: (id: string) => Effect.Effect<Stream.Stream<EnrollmentEvent>, EnrollmentError>;
    readonly enrollKey: (input: KeyInput) => Effect.Effect<
      {
        readonly device: Devices.Device;
        readonly environmentId: string;
        readonly publicKey: string;
      },
      EnrollmentError | Devices.DeviceStoreError
    >;
    /** The socket owns framing and deadlines. Scope the handshake to the socket until finish. */
    readonly begin: (input: {
      readonly message1: Uint8Array;
      readonly origin?: string;
      readonly peer: "loopback" | "remote";
      readonly route: string;
    }) => Effect.Effect<EnrollmentHandshake, EnrollmentError | Devices.DeviceStoreError>;
  }
>()("t3/e2e/E2eEnrollment") {}

function encodeQr(
  environmentId: string,
  key: Uint8Array,
  token: Uint8Array,
  hints: StartInput["hints"],
) {
  const id = new TextEncoder().encode(environmentId);
  const chunks: Uint8Array[] = [
    Uint8Array.of(1, id.length),
    id,
    key,
    token,
    Uint8Array.of(hints?.length ?? 0),
  ];
  for (const hint of hints ?? []) {
    const host = new TextEncoder().encode(hint.host);
    chunks.push(Uint8Array.of(routeIds[hint.kind], host.length), host);
  }
  let output = "T3E2E1:";
  let bits = 0;
  let buffer = 0;
  for (const bytes of chunks) {
    for (const byte of bytes) {
      buffer = (buffer << 8) | byte;
      bits += 8;
      while (bits >= 5) {
        bits -= 5;
        output += QR_ALPHABET[(buffer >>> bits) & 31];
      }
    }
  }
  if (bits > 0) output += QR_ALPHABET[(buffer << (5 - bits)) & 31];
  return output;
}

const requireControl = Effect.gen(function* () {
  const session = Option.getOrUndefined(yield* Effect.serviceOption(OwnerSession.OwnerSession));
  if (session?.source !== "control") return yield* new EnrollmentError({ reason: "forbidden" });
});

const make = Effect.gen(function* () {
  const store = yield* Devices.E2eDeviceStore;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const clock = yield* Clock.Clock;
  const crypto = yield* Crypto.Crypto;
  const scope = yield* Effect.scope;
  const mutex = yield* Semaphore.make(1);
  let current: PendingEnrollment | undefined;
  const limiter = {
    loopback: { tokens: BURST, last: 0n },
    remote: { tokens: BURST, last: 0n },
  };

  const end = Effect.fnUntraced(function* (entry: PendingEnrollment, terminal: TerminalEvent) {
    if (entry.ended) return;
    entry.ended = true;
    entry.psk.fill(0);
    if (!entry.terminal) {
      entry.terminal = terminal;
      yield* PubSub.publish(entry.events, terminal);
    }
    yield* Deferred.succeed(entry.stop, undefined);
  });

  yield* Effect.addFinalizer(() =>
    Effect.suspend(() => (current ? end(current, { type: "cancelled" }) : Effect.void)),
  );

  const active = Effect.fnUntraced(function* () {
    if (!current || current.ended) return undefined;
    const entry = current;
    if ((yield* clock.monotonicTimeNanos) >= entry.expires) {
      yield* end(entry, { type: "expired" });
      return undefined;
    }
    const sameIdentity = yield* store
      .withIdentity((identity) => identity === entry.identity)
      .pipe(Effect.orElseSucceed(() => false));
    if (!sameIdentity) {
      yield* end(entry, { type: "cancelled" });
      return undefined;
    }
    return entry;
  });

  // Store resets invalidate pending codes, including an enrollment with an open event stream.
  yield* store.changes.pipe(
    Stream.filter((change) => change.change === "reset"),
    Stream.runForEach(() => mutex.withPermits(1)(active().pipe(Effect.asVoid))),
    Effect.forkIn(scope),
  );

  const start: E2eEnrollment["Service"]["start"] = (input) =>
    requireControl.pipe(
      Effect.andThen(
        mutex.withPermits(1)(
          Effect.gen(function* () {
            if (
              !isStartInput(input) ||
              Buffer.byteLength(environmentId) > 255 ||
              environmentId.length === 0
            )
              return yield* new EnrollmentError({ reason: "invalid" });
            const mode = input.mode ?? "qr";
            const identity = yield* store.withIdentity((local) => local);
            const state = yield* store.state;
            if (state.status === "locked")
              return yield* new Devices.DeviceStoreError({ reason: "locked" });
            const size = mode === "qr" ? 16 : 10;
            const bytes = yield* crypto
              .randomBytes(size)
              .pipe(Effect.mapError(() => new EnrollmentError({ reason: "unavailable" })));
            let psk: Uint8Array | undefined;
            return yield* Effect.gen(function* () {
              // The caller never supplies secret material. Check even an injected generator's output.
              if (bytes.length !== size) return yield* new EnrollmentError({ reason: "invalid" });
              psk = deriveEnrollmentPsk(
                nodeNoisePrimitives,
                { kind: mode === "qr" ? "token" : "code", bytes },
                environmentId,
              );
              const id = Buffer.from(nodeNoisePrimitives.randomBytes(16)).toString("base64url");
              const started = yield* DateTime.now;
              const expires = (yield* clock.monotonicTimeNanos) + Duration.toNanosUnsafe(LIFETIME);
              const reply = {
                id,
                environmentId,
                expiresAt: DateTime.formatIso(DateTime.addDuration(started, LIFETIME)),
              };
              const result: StartReply =
                mode === "qr"
                  ? {
                      ...reply,
                      mode,
                      qrPayload: encodeQr(environmentId, identity.publicKey(), bytes, input.hints),
                    }
                  : {
                      ...reply,
                      mode,
                      typedCode: encodeEnrollmentCode(bytes),
                      allowedWebOrigins: state.document.allowedWebOrigins,
                    };
              if (current) yield* end(current, { type: "cancelled" });
              const entry: PendingEnrollment = {
                id,
                expires,
                mode,
                identity,
                psk,
                failures: 0,
                ended: false,
                events: yield* PubSub.sliding<EnrollmentEvent>(32),
                stop: yield* Deferred.make<void>(),
              };
              current = entry;
              psk = undefined;
              const expire = Effect.gen(function* () {
                const remaining = entry.expires - (yield* clock.monotonicTimeNanos);
                if (remaining > 0n) yield* clock.sleep(Duration.nanos(remaining));
                yield* mutex.withPermits(1)(end(entry, { type: "expired" }));
              });
              yield* Effect.raceFirst(expire, Deferred.await(entry.stop)).pipe(
                Effect.forkIn(scope, { uninterruptible: false }),
              );
              return result;
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  bytes.fill(0);
                  psk?.fill(0);
                }),
              ),
            );
          }).pipe(Effect.uninterruptible),
        ),
      ),
    );

  const countWrongAttempt = (entry: PendingEnrollment) =>
    mutex.withPermits(1)(
      Effect.gen(function* () {
        if ((yield* active()) !== entry) return;
        entry.failures++;
        yield* PubSub.publish(entry.events, { type: "attempt-failed", count: entry.failures });
      }),
    );

  const finish =
    (
      entry: PendingEnrollment,
      handshake: NoiseHandshake,
      input: Parameters<E2eEnrollment["Service"]["begin"]>[0],
    ): EnrollmentHandshake["finish"] =>
    (message3, policy) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          if (message3.length < 64 || message3.length > 4095) {
            handshake.close();
            return yield* new EnrollmentError({ reason: "handshake" });
          }
          const payload = yield* Effect.tryPromise({
            try: () => handshake.readMessage(message3),
            catch: () => new EnrollmentError({ reason: "handshake" }),
          }).pipe(
            Effect.tapError(() =>
              countWrongAttempt(entry).pipe(Effect.andThen(restore(Effect.sleep("1 second")))),
            ),
          );
          let decoded: typeof Payload3.Type | undefined;
          try {
            decoded = Option.getOrUndefined(
              decodePayload(new TextDecoder("utf-8", { fatal: true }).decode(payload)),
            );
          } catch {
            // Neither the input nor a JSON diagnostic is safe to attach to an error.
          } finally {
            payload.fill(0);
          }
          const result = yield* Effect.tryPromise({
            try: () => handshake.finish(),
            catch: () => new EnrollmentError({ reason: "handshake" }),
          });
          if (result.state !== "ready") {
            result.close();
            return yield* new EnrollmentError({ reason: "handshake" });
          }
          const noise = result.result;
          const refuse = (reason: CloseReason): EnrollmentFinish => ({
            status: "refused",
            reason,
            noise,
          });
          return yield* mutex
            .withPermits(1)(
              Effect.gen(function* (): Effect.fn.Return<EnrollmentFinish> {
                if (!decoded) return refuse("server-error");
                const state = yield* store.state;
                if (state.status === "locked") return refuse("server-error");
                if ((yield* active()) !== entry) return refuse("device-unknown");
                const { client, enroll, op } = decoded;
                // Checked again against the document the device is added under.
                const allowed = (doc: Pick<typeof state.document, "allowedWebOrigins">) =>
                  originAllowedForKind(
                    enroll.kind,
                    input.origin,
                    client.codeOrigin,
                    doc.allowedWebOrigins,
                  );
                if (!allowed(state.document)) return refuse("web-origin-not-allowed");
                const key = noise.remoteStaticKey;
                if (entry.terminal?.type === "added") {
                  const prior = entry.terminal.device;
                  const device = yield* store
                    .findDevice(key)
                    .pipe(Effect.orElseSucceed(() => undefined));
                  if (
                    device?.id !== prior.id ||
                    device.kind !== enroll.kind ||
                    (device.kind === "web" && device.codeOrigin !== client.codeOrigin)
                  ) {
                    return refuse("device-unknown");
                  }
                  return policy.acceptsProtocol(op)
                    ? { status: "accepted", device, client, noise }
                    : refuse("protocol-incompatible");
                }
                if (!policy.acceptsProtocol(op)) return refuse("protocol-incompatible");
                const added = yield* store
                  .addDevice(
                    key,
                    {
                      ...enroll,
                      ...(enroll.kind === "web" && client.codeOrigin !== undefined
                        ? { codeOrigin: client.codeOrigin }
                        : {}),
                      enrolledVia: entry.mode,
                    },
                    { hasLiveGrant: policy.hasLiveGrant, identity: entry.identity, allow: allowed },
                  )
                  .pipe(Effect.result);
                if (added._tag === "Failure") {
                  if ((yield* store.requireState) === "locked") {
                    yield* end(entry, { type: "cancelled" });
                  }
                  return refuse(
                    added.failure.reason === "key-conflict" ? "device-unknown" : "server-error",
                  );
                }
                const terminal = {
                  type: "added",
                  device: added.success,
                  route: input.route,
                } as const;
                entry.terminal = terminal;
                yield* PubSub.publish(entry.events, terminal);
                return { status: "accepted", device: added.success, client, noise };
              }),
            )
            .pipe(Effect.onError(() => Effect.sync(noise.transport.close)));
        }),
      ).pipe(Effect.ensuring(Effect.sync(handshake.close)));

  return E2eEnrollment.of({
    start,
    cancel: (id) =>
      requireControl.pipe(
        Effect.andThen(
          mutex.withPermits(1)(
            Effect.gen(function* () {
              const entry = yield* active();
              if (!entry || entry.id !== id) return false;
              yield* end(entry, { type: "cancelled" });
              return true;
            }).pipe(Effect.uninterruptible),
          ),
        ),
      ),
    events: (id) =>
      requireControl.pipe(
        Effect.andThen(Effect.sync(() => current)),
        Effect.flatMap((entry) => {
          if (!entry || entry.id !== id)
            return Effect.fail(new EnrollmentError({ reason: "not-found" }));
          return Effect.succeed(
            Stream.unwrap(
              mutex.withPermits(1)(
                Effect.gen(function* () {
                  const subscription = yield* PubSub.subscribe(entry.events);
                  const initial: EnrollmentEvent[] = [];
                  if (entry.failures)
                    initial.push({ type: "attempt-failed", count: entry.failures });
                  if (entry.terminal) initial.push(entry.terminal);
                  return Stream.fromIterable(initial).pipe(
                    Stream.concat(Stream.fromSubscription(subscription)),
                    Stream.takeUntil((event) => event.type !== "attempt-failed"),
                  );
                }),
              ),
            ),
          );
        }),
      ),
    enrollKey: (input) =>
      requireControl.pipe(
        Effect.andThen(
          Effect.gen(function* () {
            if (!isKeyInput(input)) return yield* new EnrollmentError({ reason: "invalid" });
            const identity = yield* store.withIdentity((local) => local);
            const device = yield* store.addDevice(
              Buffer.from(input.publicKey, "base64url"),
              {
                label: input.label,
                kind: "server",
                enrolledVia: "key",
              },
              { identity, hasLiveGrant: () => false },
            );
            yield* Effect.logInfo("An end-to-end device was added by key.");
            return {
              device,
              environmentId,
              publicKey: Buffer.from(identity.publicKey()).toString("base64url"),
            };
          }),
        ),
      ),
    begin: (input) =>
      Effect.gen(function* () {
        if (input.message1.length !== 48)
          return yield* new EnrollmentError({ reason: "handshake" });
        const prepared = yield* mutex.withPermits(1)(
          Effect.gen(function* () {
            const state = yield* store.state;
            if (state.status === "locked")
              return yield* new Devices.DeviceStoreError({ reason: "locked" });
            const entry = yield* active();
            if (!entry) return yield* new EnrollmentError({ reason: "unavailable" });
            if (
              input.origin !== undefined &&
              input.origin !== E2E_PHONE_ORIGIN &&
              !DESKTOP_ORIGINS.has(input.origin) &&
              !state.document.allowedWebOrigins.includes(input.origin)
            ) {
              return yield* new EnrollmentError({ reason: "origin" });
            }
            const now = yield* clock.monotonicTimeNanos;
            const bucket = limiter[input.peer];
            bucket.tokens = Math.min(
              BURST,
              bucket.tokens + (Number(now - bucket.last) * BURST) / 1e9,
            );
            bucket.last = now;
            if (bucket.tokens < 1) return yield* new EnrollmentError({ reason: "limited" });
            bucket.tokens--;
            return {
              entry,
              handshake: createNoiseHandshake(nodeNoisePrimitives, {
                role: "responder",
                pattern: "XXpsk3",
                identity: entry.identity,
                prologue: sshCodeNoisePrologue("XXpsk3", environmentId),
                psk: entry.psk,
              }),
            };
          }),
        );
        const { entry, handshake } = prepared;
        return yield* Effect.tryPromise({
          try: async () => {
            const first = await handshake.readMessage(input.message1);
            first.fill(0);
            return await handshake.writeMessage(MESSAGE_2);
          },
          catch: () => new EnrollmentError({ reason: "handshake" }),
        }).pipe(
          Effect.map((message2) => ({
            message2,
            finish: finish(entry, handshake, input),
            close: handshake.close,
          })),
          Effect.onError(() => Effect.sync(handshake.close)),
        );
      }),
  });
});

export const layer = Layer.effect(E2eEnrollment, make);
