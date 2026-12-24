import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId } from "@t3tools/contracts";
import { deriveEnrollmentPsk, parseEnrollmentCode } from "@t3tools/shared/e2e/enrollment";
import { nodeNoisePrimitives } from "@t3tools/shared/e2e/node";
import {
  createNoiseHandshake,
  NoiseIdentity,
  sshCodeNoisePrologue,
} from "@t3tools/shared/e2e/noise";
import { expect, it } from "@effect/vitest";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as OwnerSession from "../auth/OwnerSession.ts";
import * as Secrets from "../auth/ServerSecretStore.ts";
import * as Config from "../config.ts";
import * as Environment from "../environment/ServerEnvironment.ts";
import * as Devices from "./E2eDeviceStore.ts";
import * as Enrollment from "./E2eEnrollment.ts";

const primitives = nodeNoisePrimitives;
const environmentId = EnvironmentId.make("enrollment-test");
const environment = Layer.succeed(Environment.ServerEnvironment, {
  getEnvironmentId: Effect.succeed(environmentId),
  // The production descriptor is unrelated to enrollment.
  getDescriptor: Effect.die("Unexpected descriptor request."),
});
const filesystem = Layer.mergeAll(
  NodeServices.layer,
  Config.layerTest(process.cwd(), { prefix: "t3-e2e-enrollment-" }).pipe(
    Layer.provide(NodeServices.layer),
  ),
  environment,
);
const core = Enrollment.layer.pipe(Layer.provideMerge(Devices.layer), Layer.provide(Secrets.layer));
const withCore = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provide(core));
const local = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provideService(OwnerSession.OwnerSession, { source: "control" }));

const allowed = { acceptsProtocol: (op: number) => op === 1, hasLiveGrant: () => false };
const payload = new TextEncoder().encode(
  '{"v":1,"vmax":1,"op":1,"client":{"surface":"mobile","appVersion":"fixture"},"enroll":{"label":"Fixture phone","kind":"ios"}}',
);
const startTyped = Effect.gen(function* () {
  const enrollment = yield* Enrollment.E2eEnrollment;
  const reply = yield* local(enrollment.start({ mode: "typed" }));
  if (reply.mode !== "typed") return yield* Effect.die("Expected typed enrollment.");
  return reply;
});

const identity = () =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const raw = primitives.randomBytes(32);
      try {
        return new NoiseIdentity(primitives, raw);
      } finally {
        raw.fill(0);
      }
    }),
    (local) => Effect.sync(local.close.bind(local)),
  );

const open = Effect.fnUntraced(function* (
  code: string,
  clientKey: NoiseIdentity,
  options: { readonly origin?: string; readonly peer?: "loopback" | "remote" } = {},
  qr?: { readonly token: Uint8Array; readonly pin: Uint8Array },
) {
  const enrollment = yield* Enrollment.E2eEnrollment;
  const client = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const secret = qr ? { kind: "token" as const, bytes: qr.token } : parseEnrollmentCode(code);
      const psk = deriveEnrollmentPsk(primitives, secret, environmentId);
      try {
        return createNoiseHandshake(primitives, {
          role: "initiator",
          pattern: "XXpsk3",
          identity: clientKey,
          psk,
          prologue: sshCodeNoisePrologue("XXpsk3", environmentId),
          ...(qr ? { expectedRemoteStaticKey: qr.pin } : {}),
        });
      } finally {
        if (!qr) secret.bytes.fill(0);
        psk.fill(0);
      }
    }),
    (client) => Effect.sync(client.close),
  );
  const message1 = yield* Effect.promise(() => client.writeMessage());
  const server = yield* Effect.acquireRelease(
    enrollment.begin({ message1, peer: "loopback", route: "lan", ...options }),
    (server) => Effect.sync(server.close),
  );
  yield* Effect.promise(() => client.readMessage(server.message2));
  const message3 = yield* Effect.promise(() => client.writeMessage(payload));
  return { client, server, message3 };
});

const ready = async (accepted: {
  readonly device: Devices.Device;
  readonly noise: {
    readonly transport: {
      readonly sendRecord: (frame: {
        readonly kind: number;
        readonly flags: number;
        readonly streamId: number;
        readonly data: Uint8Array;
      }) => Promise<Uint8Array>;
    };
  };
}) =>
  accepted.noise.transport.sendRecord({
    kind: 2,
    flags: 1,
    streamId: 0,
    data: new TextEncoder().encode(
      '{"t":"ready","v":1,"vmax":1,"require":false,"mixed":false,"deviceId":"' +
        accepted.device.id +
        '"}',
    ),
  });

it.effect(
  "typed code binds XXpsk3 and the core exposes the responder only after encrypted ready",
  () =>
    withCore(
      Effect.gen(function* () {
        const store = yield* Devices.E2eDeviceStore;
        const enrollment = yield* Enrollment.E2eEnrollment;
        const reply = yield* startTyped;
        const connection = yield* open(reply.typedCode, yield* identity());
        expect(connection.client.remoteStaticKey()).toBeUndefined();
        const initiated = yield* Effect.promise(() => connection.client.finish());
        if (initiated.state !== "awaiting-responder")
          return yield* Effect.die("Expected confirmation.");
        yield* Effect.addFinalizer(() => Effect.sync(initiated.close));
        const accepted = yield* connection.server.finish(connection.message3, allowed);
        yield* Effect.addFinalizer(() => Effect.sync(accepted.noise.transport.close));
        if (accepted.status !== "accepted") return yield* Effect.die("Expected enrollment.");
        expect(yield* store.state).toMatchObject({ document: { devices: [accepted.device] } });
        const confirmation = yield* Effect.promise(async () =>
          initiated.confirm(await ready(accepted)),
        );
        expect(confirmation.firstRecord).toMatchObject({ kind: 2, streamId: 0 });
        expect(new TextDecoder().decode(confirmation.firstRecord.data)).toContain(
          accepted.device.id,
        );
        expect(
          primitives.equal(
            confirmation.result.remoteStaticKey,
            yield* store.withIdentity((identity) => identity.publicKey()),
          ),
        ).toBe(true);
        const event = yield* local(enrollment.events(reply.id)).pipe(
          Effect.flatMap(Stream.runCollect),
        );
        expect(event).toMatchObject([
          { type: "added", device: { id: accepted.device.id }, route: "lan" },
        ]);
      }),
    ).pipe(Effect.provide(filesystem)),
);

const decodeQr = (text: string) => {
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  const bytes: number[] = [];
  let bits = 0;
  let buffer = 0;
  for (const char of text.slice(7)) {
    buffer = (buffer << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >>> bits) & 255);
    }
  }
  return Uint8Array.from(bytes);
};

it.effect(
  "QR uses the T3E2E1 binary layout with a 128-bit token, pin and route hint, with no web link",
  () =>
    withCore(
      Effect.gen(function* () {
        const enrollment = yield* Enrollment.E2eEnrollment;
        const reply = yield* local(
          enrollment.start({ hints: [{ kind: "tunnel", host: "fixture.example" }] }),
        );
        if (reply.mode !== "qr") return yield* Effect.die("Expected QR enrollment.");
        expect(reply.qrPayload.startsWith("T3E2E1:")).toBe(true);
        expect(URL.canParse(reply.qrPayload)).toBe(true);
        expect(new URL(reply.qrPayload).protocol).toBe("t3e2e1:");
        expect(reply.qrPayload.includes("token=")).toBe(false);
        const bytes = decodeQr(reply.qrPayload);
        expect(bytes[0]).toBe(1);
        const pastId = 2 + bytes[1]!;
        expect(new TextDecoder().decode(bytes.subarray(2, pastId))).toBe(environmentId);
        const pin = bytes.subarray(pastId, pastId + 32);
        const token = bytes.subarray(pastId + 32, pastId + 48);
        expect(token.length).toBe(16);
        expect([...bytes.subarray(pastId + 48, pastId + 51)]).toEqual([1, 1, 15]);
        expect(new TextDecoder().decode(bytes.subarray(pastId + 51))).toBe("fixture.example");
        const c = yield* open("", yield* identity(), {}, { token, pin });
        token.fill(0);
        const result = yield* c.server.finish(c.message3, allowed);
        yield* Effect.addFinalizer(() => Effect.sync(result.noise.transport.close));
        expect(result.status).toBe("accepted");
      }),
    ).pipe(Effect.provide(filesystem)),
);

it.effect(
  "lost ready can retry the same C exactly once per handshake; another C cannot reuse the code",
  () =>
    withCore(
      Effect.gen(function* () {
        const store = yield* Devices.E2eDeviceStore;
        const { typedCode } = yield* startTyped;
        const key = yield* identity();
        const complete = (key: NoiseIdentity) =>
          Effect.scoped(
            Effect.gen(function* () {
              const { server, message3 } = yield* open(typedCode, key);
              const result = yield* server.finish(message3, allowed);
              result.noise.transport.close();
              return result;
            }),
          );
        const first = yield* complete(key);
        const retry = yield* complete(key);
        const other = yield* complete(yield* identity());
        expect(first.status).toBe("accepted");
        expect(retry).toMatchObject({
          status: "accepted",
          device: first.status === "accepted" ? first.device : {},
        });
        expect(other).toMatchObject({ status: "refused", reason: "device-unknown" });
        expect(yield* store.state).toMatchObject({
          document: { generation: 2, devices: [expect.anything()] },
        });
        if (first.status !== "accepted") return yield* Effect.die("Expected first device.");
        yield* store.removeDevice(first.device.id);
        expect(yield* complete(key)).toMatchObject({ status: "refused", reason: "device-unknown" });
      }),
    ).pipe(Effect.provide(filesystem)),
);

it.effect.each(["replace", "expire", "cancel", "reset"] as const)(
  "%s closes a prior enrollment and its event stream",
  (end) =>
    withCore(
      Effect.gen(function* () {
        const enrollment = yield* Enrollment.E2eEnrollment;
        const store = yield* Devices.E2eDeviceStore;
        const { id, typedCode } = yield* startTyped;
        const c = yield* open(typedCode, yield* identity());
        const events = yield* local(enrollment.events(id));
        if (end === "replace") yield* startTyped;
        if (end === "expire") yield* TestClock.adjust("10 minutes");
        if (end === "cancel") yield* local(enrollment.cancel(id));
        if (end === "reset") yield* store.reset;
        const result = yield* c.server.finish(c.message3, allowed);
        result.noise.transport.close();
        expect(result).toMatchObject({ status: "refused", reason: "device-unknown" });
        expect(yield* Stream.runCollect(events)).toMatchObject([
          { type: end === "expire" ? "expired" : "cancelled" },
        ]);
        expect(yield* store.state).toMatchObject({ document: { devices: [] } });
      }),
    ).pipe(Effect.provide(filesystem)),
);

it.effect("a restart forgets the code and keeps the static identity", () =>
  Effect.gen(function* () {
    const before = yield* withCore(
      Effect.gen(function* () {
        const store = yield* Devices.E2eDeviceStore;
        return {
          ...(yield* startTyped),
          pin: yield* store.withIdentity((identity) => identity.publicKey()),
        };
      }),
    );
    yield* withCore(
      Effect.gen(function* () {
        const store = yield* Devices.E2eDeviceStore;
        const error = yield* open(before.typedCode, yield* identity()).pipe(Effect.flip);
        expect(error).toMatchObject({ reason: "unavailable" });
        expect(
          primitives.equal(
            before.pin,
            yield* store.withIdentity((identity) => identity.publicKey()),
          ),
        ).toBe(true);
      }),
    );
  }).pipe(Effect.provide(filesystem)),
);

it.effect(
  "rejects enrollment creation with weak code entropy and without Unix control authority",
  () =>
    Effect.gen(function* () {
      const crypto = yield* Crypto.Crypto;
      const weak = new Uint8Array(9).fill(99);
      yield* withCore(
        Effect.gen(function* () {
          const enrollment = yield* Enrollment.E2eEnrollment;
          const forbidden = yield* enrollment.start({ mode: "typed" }).pipe(Effect.flip);
          expect(forbidden).toMatchObject({ reason: "forbidden" });
          const error = yield* local(enrollment.start({ mode: "typed" })).pipe(Effect.flip);
          expect(error).toMatchObject({ reason: "invalid" });
          expect(weak.every((byte) => byte === 0)).toBe(true);
        }),
      ).pipe(
        Effect.provideService(Crypto.Crypto, {
          ...crypto,
          randomBytes: () => Effect.succeed(weak),
        }),
      );
    }).pipe(Effect.provide(filesystem)),
);

it.effect(
  "foreign Origin is refused before M2 and a burst of junk M1s on loopback does not lock out the real device",
  () =>
    withCore(
      Effect.gen(function* () {
        const enrollment = yield* Enrollment.E2eEnrollment;
        const { typedCode } = yield* startTyped;
        const key = yield* identity();
        const foreign = yield* open(typedCode, key, { origin: "https://foreign.example" }).pipe(
          Effect.flip,
        );
        expect(foreign).toMatchObject({ reason: "origin" });
        // More than the old BURST (20/s) of junk M1s within the same instant on loopback.
        yield* Effect.forEach(Array.from({ length: 50 }), () =>
          Effect.scoped(
            Effect.acquireRelease(
              enrollment.begin({
                message1: primitives.randomBytes(48),
                peer: "loopback",
                route: "loopback",
              }),
              (handshake) => Effect.sync(handshake.close),
            ).pipe(Effect.ignore),
          ),
        );
        const real = yield* open(typedCode, key);
        const result = yield* real.server.finish(real.message3, allowed);
        result.noise.transport.close();
        expect(result.status).toBe("accepted");
      }),
    ).pipe(Effect.provide(filesystem)),
);

it.effect("100 wrong M3s are counted and delayed without burning the code or disclosing it", () =>
  withCore(
    Effect.gen(function* () {
      const enrollment = yield* Enrollment.E2eEnrollment;
      const { id, typedCode } = yield* startTyped;
      const wrongCode = "0000-0000-0000-0000-0";
      const key = yield* identity();
      const events = yield* local(enrollment.events(id));
      for (let batch = 1; batch <= 5; batch++) {
        const errors = yield* Effect.forEach(
          Array.from({ length: 20 }),
          () =>
            Effect.scoped(
              Effect.gen(function* () {
                const c = yield* open(wrongCode, key);
                return yield* c.server.finish(c.message3, allowed).pipe(Effect.flip);
              }),
            ),
          { concurrency: "unbounded" },
        ).pipe(Effect.forkChild);
        yield* events.pipe(
          Stream.filter((event) => event.type === "attempt-failed" && event.count === batch * 20),
          Stream.runHead,
        );
        yield* TestClock.adjust("1 second");
        const failures = yield* Fiber.join(errors);
        expect(
          failures.every(
            (error) =>
              error.reason === "handshake" &&
              !String(error).includes(typedCode) &&
              !String(error).includes(wrongCode),
          ),
        ).toBe(true);
      }
      const correct = yield* open(typedCode, key);
      const result = yield* correct.server.finish(correct.message3, allowed);
      result.noise.transport.close();
      expect(result.status).toBe("accepted");
      expect(yield* Stream.runCollect(events)).toMatchObject([
        { type: "attempt-failed", count: 100 },
        { type: "added" },
      ]);
    }),
  ).pipe(Effect.provide(filesystem)),
);

it.effect.each(["static", "existing device", "live grant"] as const)(
  "refuses a device or key enrollment whose C collides with %s",
  (collision) =>
    withCore(
      Effect.gen(function* () {
        const store = yield* Devices.E2eDeviceStore;
        const enrollment = yield* Enrollment.E2eEnrollment;
        const key = yield* identity();
        const { typedCode } = yield* startTyped;
        if (collision === "static") {
          const publicKey = yield* store.withIdentity((identity) =>
            Buffer.from(identity.publicKey()).toString("base64url"),
          );
          const error = yield* local(enrollment.enrollKey({ publicKey, label: "Collision" })).pipe(
            Effect.flip,
          );
          expect(error).toMatchObject({ reason: "key-conflict" });
          return;
        }
        if (collision === "existing device")
          yield* store.addDevice(
            key.publicKey(),
            {
              label: "Existing",
              kind: "ios",
              enrolledVia: "qr",
            },
            { hasLiveGrant: () => false },
          );
        const c = yield* open(typedCode, key);
        const result = yield* c.server.finish(c.message3, {
          ...allowed,
          hasLiveGrant: (candidate) =>
            collision === "live grant" && primitives.equal(candidate, key.publicKey()),
        });
        result.noise.transport.close();
        expect(result).toMatchObject({ status: "refused", reason: "device-unknown" });
      }),
    ).pipe(Effect.provide(filesystem)),
);

it.effect("a device record whose directory fsync fails cannot be acknowledged or emit added", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* Config.ServerConfig;
    let failSync = false;
    const injected: FileSystem.FileSystem = {
      ...fs,
      open: (path, options) =>
        fs.open(path, options).pipe(
          Effect.map((file) =>
            failSync && path === config.secretsDir
              ? {
                  ...file,
                  sync: Effect.fail(
                    PlatformError.systemError({
                      _tag: "PermissionDenied",
                      module: "FileSystem",
                      method: "fsync",
                      description: "fixture private data",
                    }),
                  ),
                }
              : file,
          ),
        ),
    };
    yield* withCore(
      Effect.gen(function* () {
        const store = yield* Devices.E2eDeviceStore;
        const enrollment = yield* Enrollment.E2eEnrollment;
        const { id, typedCode } = yield* startTyped;
        const events = yield* local(enrollment.events(id));
        const c = yield* open(typedCode, yield* identity());
        failSync = true;
        const result = yield* c.server.finish(c.message3, allowed);
        result.noise.transport.close();
        expect(result).toMatchObject({ status: "refused", reason: "server-error" });
        expect(yield* store.requireState).toBe("locked");
        expect(yield* Stream.runCollect(events)).toMatchObject([{ type: "cancelled" }]);
      }),
    ).pipe(Effect.provideService(FileSystem.FileSystem, injected));
  }).pipe(Effect.provide(filesystem)),
);

it.effect("enrollment responses and errors keep secret values out of logs", () =>
  Effect.gen(function* () {
    const recorded: string[] = [];
    const log = Logger.make(({ message, cause }) => {
      recorded.push(String(message), String(cause));
    });
    const secrets = yield* withCore(
      Effect.gen(function* () {
        const enrollment = yield* Enrollment.E2eEnrollment;
        const typed = yield* startTyped;
        const qr = yield* local(enrollment.start({ mode: "qr" }));
        if (qr.mode !== "qr") return yield* Effect.die("Expected QR enrollment.");
        const publicKey = Buffer.from((yield* identity()).publicKey()).toString("base64url");
        yield* local(enrollment.enrollKey({ publicKey, label: "Fixture server" }));
        const invalid = yield* local(
          enrollment.enrollKey({
            publicKey: typed.typedCode,
            label: qr.qrPayload,
          }),
        ).pipe(Effect.flip);
        const error = String(invalid);
        expect(error.includes(typed.typedCode) || error.includes(qr.qrPayload)).toBe(false);
        return [typed.typedCode, qr.qrPayload];
      }),
    ).pipe(Effect.provide(Logger.layer([log])));
    expect(recorded).toContain("An end-to-end device was added by key.");
    expect(recorded.some((line) => secrets.some((secret) => line.includes(secret)))).toBe(false);
  }).pipe(Effect.provide(filesystem)),
);
