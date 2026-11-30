// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Real Node server and raw WebSocket upgrades.
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts";
import { deriveEnrollmentPsk, parseEnrollmentCode } from "@t3tools/shared/e2e/enrollment";
import { nodeNoisePrimitives } from "@t3tools/shared/e2e/node";
import {
  createNoiseHandshake,
  NoiseIdentity,
  sshCodeNoisePrologue,
} from "@t3tools/shared/e2e/noise";
import { createStreamSession, type ControlMessage } from "@t3tools/shared/e2e/streams";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServer } from "effect/http";

import * as OwnerSession from "../auth/OwnerSession.ts";
import * as Secrets from "../auth/ServerSecretStore.ts";
import * as Config from "../config.ts";
import * as Environment from "../environment/ServerEnvironment.ts";
import * as Devices from "./E2eDeviceStore.ts";
import * as Enrollment from "./E2eEnrollment.ts";
import { E2E_SOCKET_PATH, HalfOpenTables, serveE2eSocket } from "./E2eSocket.ts";

const primitives = nodeNoisePrimitives;
const environmentId = EnvironmentId.make("e2e-origin-review-1");
const encoder = new TextEncoder();
const WEB_ORIGIN = "https://web.example.invalid";

const newIdentity = () => {
  const raw = primitives.randomBytes(32);
  try {
    return new NoiseIdentity(primitives, raw);
  } finally {
    raw.fill(0);
  }
};

const concat = (prefix: ReadonlyArray<number>, bytes: Uint8Array) => {
  const out = new Uint8Array(prefix.length + bytes.length);
  out.set(prefix);
  out.set(bytes, prefix.length);
  return out;
};

const sleep = (ms: number) =>
  new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), ms));

const startServer = () =>
  Effect.gen(function* () {
    const tables = new HalfOpenTables();
    const route = HttpRouter.add(
      "GET",
      E2E_SOCKET_PATH,
      serveE2eSocket({
        tables,
        serveRpc: () => Effect.never,
      }),
    );
    const core = Enrollment.layer.pipe(
      Layer.provideMerge(Devices.layer.pipe(Layer.provide(Secrets.layer))),
    );
    const services = yield* Layer.build(
      HttpRouter.serve(route, {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(
        Layer.provideMerge(core),
        Layer.provideMerge(
          NodeHttpServer.layer(() => NodeHttp.createServer(), {
            port: 0,
            host: "127.0.0.1",
          }),
        ),
        Layer.provideMerge(
          Layer.mergeAll(
            Config.layerTest(process.cwd(), { prefix: "t3-e2e-origin-review1-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
            NodeServices.layer,
            Layer.succeed(Environment.ServerEnvironment, {
              getEnvironmentId: Effect.succeed(environmentId),
              getDescriptor: Effect.die("unused"),
            }),
          ),
        ),
      ),
    );
    const server = Context.get(services, HttpServer.HttpServer);
    const address = server.address;
    if (!("port" in address)) return yield* Effect.die("Expected TCP address");
    const store = Context.get(services, Devices.E2eDeviceStore);
    const enrollment = Context.get(services, Enrollment.E2eEnrollment);
    const serverKey = yield* store.withIdentity((identity) => identity.publicKey());
    return {
      url: `ws://127.0.0.1:${address.port}${E2E_SOCKET_PATH}`,
      store,
      enrollment,
      serverKey,
    };
  });

async function connectOutcome(
  url: string,
  options: {
    readonly identity: NoiseIdentity;
    readonly pin: Uint8Array;
    readonly origin: string;
    readonly payload: Record<string, unknown>;
    readonly code?: string;
  },
): Promise<string | undefined> {
  const ws = new WebSocket(url, { headers: { origin: options.origin } } as never);
  ws.binaryType = "arraybuffer";
  const inbox: Uint8Array[] = [];
  let wake: (() => void) | undefined;
  let deliver: ((bytes: Uint8Array) => void) | undefined;
  const controls: ControlMessage[] = [];
  const waiters = new Set<() => void>();
  const state = { closed: false };
  const closed = new Promise<number>((resolve) =>
    ws.addEventListener("close", (event) => {
      state.closed = true;
      resolve(event.code);
      wake?.();
      for (const w of waiters) w();
      waiters.clear();
    }),
  );
  ws.addEventListener("message", (event) => {
    const bytes = new Uint8Array(event.data as ArrayBuffer);
    if (deliver) deliver(bytes);
    else inbox.push(bytes);
    wake?.();
  });
  const opened = new Promise<boolean>((resolve) => {
    ws.addEventListener("open", () => resolve(true));
    ws.addEventListener("error", () => resolve(false));
  });
  const next = async (ms = 5_000): Promise<Uint8Array | undefined> => {
    const deadline = sleep(ms);
    while (inbox.length === 0 && !state.closed) {
      const woke = new Promise<void>((resolve) => {
        wake = resolve;
      });
      if ((await Promise.race([woke, deadline])) === "timeout") return undefined;
    }
    return inbox.shift();
  };
  const enroll = options.code !== undefined;
  const pattern = enroll ? "XXpsk3" : "XX";
  const psk = enroll
    ? deriveEnrollmentPsk(primitives, parseEnrollmentCode(options.code!), environmentId)
    : undefined;
  const handshake = createNoiseHandshake(primitives, {
    role: "initiator",
    identity: options.identity,
    prologue: sshCodeNoisePrologue(pattern, environmentId),
    expectedRemoteStaticKey: options.pin,
    ...(psk ? { pattern: "XXpsk3" as const, psk } : { pattern: "XX" as const }),
  });
  try {
    if (!(await opened)) return undefined;
    const m1 = await handshake.writeMessage();
    ws.send(concat([0x54, 0x33, 0x45, 0x32, 1, enroll ? 2 : 1], m1));
    const m2 = await next();
    if (!m2 || m2[0] !== 2) return undefined;
    await handshake.readMessage(m2.subarray(1));
    const m3 = await handshake.writeMessage(encoder.encode(JSON.stringify(options.payload)));
    ws.send(concat([3], m3));
    const finished = await handshake.finish();
    if (finished.state !== "ready") return undefined;
    const session = createStreamSession({
      role: "client",
      transport: finished.result.transport,
      clock: {
        now: () => performance.now(),
        schedule: (delay, run) => {
          const timer = setTimeout(run, delay);
          return () => clearTimeout(timer);
        },
      },
      sendCiphertext: (bytes) => ws.send(bytes),
      onEvent: (event) => {
        if (event.type === "control") {
          controls.push(event.message);
          for (const w of waiters) w();
          waiters.clear();
        }
      },
    });
    deliver = (bytes) => session.receiveCiphertext(bytes);
    for (const bytes of inbox.splice(0)) deliver(bytes);
    const deadline = sleep(5_000);
    while (true) {
      const ready = controls.find((m) => m.t === "ready");
      if (ready) {
        session.close();
        return "ready";
      }
      const close = controls.find((m) => m.t === "close");
      if (close) {
        session.close();
        return String(close.reason);
      }
      if (state.closed) {
        session.close();
        return undefined;
      }
      const woke = new Promise<void>((resolve) => waiters.add(resolve));
      if ((await Promise.race([woke, deadline, closed.then(() => "closed")])) === "timeout") {
        session.close();
        return undefined;
      }
    }
  } finally {
    ws.close();
    handshake.close();
    psk?.fill(0);
  }
}

describe("Origin ruling review 1 (E2eEnrollment and E2eSocket)", () => {
  it.live(
    "enroll mode: a browser page on an allowed web origin cannot enroll as kind desktop",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          // Attack covered: E2eEnrollment.ts:438 accepts `enroll.kind === "desktop"` without
          // checking DESKTOP_ORIGINS.has(input.origin), letting a page at an allowed web origin
          // enroll as desktop (which bypasses web-origin removal and can remove other devices).
          const server = yield* startServer();
          yield* server.store.updatePolicy(() => ({ allowedWebOrigins: [WEB_ORIGIN] }));
          const reply = yield* server.enrollment
            .start({ mode: "typed" })
            .pipe(Effect.provideService(OwnerSession.OwnerSession, { source: "control" }));
          if (reply.mode !== "typed") return yield* Effect.die("Expected typed enrollment");
          const result = yield* Effect.promise(() =>
            connectOutcome(server.url, {
              identity: newIdentity(),
              pin: server.serverKey,
              origin: WEB_ORIGIN,
              code: reply.typedCode,
              payload: {
                v: 1,
                vmax: 1,
                op: ORCHESTRATION_PROTOCOL_VERSION,
                client: { surface: "web", appVersion: "fixture", codeOrigin: WEB_ORIGIN },
                enroll: { label: "Spoofed desktop", kind: "desktop" },
              },
            }),
          );
          expect(result).toBe("web-origin-not-allowed");
        }),
      ),
  );

  it.live("enroll mode: a browser page on an allowed web origin cannot enroll as kind server", () =>
    Effect.scoped(
      Effect.gen(function* () {
        // Attack covered: E2eEnrollment.ts:437-439 allows allowedWebOrigins for kind "server"
        // without recording codeOrigin, letting a web page evade web-origin binding and removal.
        const server = yield* startServer();
        yield* server.store.updatePolicy(() => ({ allowedWebOrigins: [WEB_ORIGIN] }));
        const reply = yield* server.enrollment
          .start({ mode: "typed" })
          .pipe(Effect.provideService(OwnerSession.OwnerSession, { source: "control" }));
        if (reply.mode !== "typed") return yield* Effect.die("Expected typed enrollment");
        const result = yield* Effect.promise(() =>
          connectOutcome(server.url, {
            identity: newIdentity(),
            pin: server.serverKey,
            origin: WEB_ORIGIN,
            code: reply.typedCode,
            payload: {
              v: 1,
              vmax: 1,
              op: ORCHESTRATION_PROTOCOL_VERSION,
              client: { surface: "web", appVersion: "fixture", codeOrigin: WEB_ORIGIN },
              enroll: { label: "Spoofed server", kind: "server" },
            },
          }),
        );
        expect(result).toBe("web-origin-not-allowed");
      }),
    ),
  );

  it.live("main session: a server-kind device presenting a web Origin header is refused", () =>
    Effect.scoped(
      Effect.gen(function* () {
        // Attack covered: E2eSocket.ts:460-461 checks allowedWebOrigins for kind "server",
        // allowing a browser page on an allowed web origin to connect as a server device.
        const server = yield* startServer();
        yield* server.store.updatePolicy(() => ({ allowedWebOrigins: [WEB_ORIGIN] }));
        const identity = newIdentity();
        yield* server.store.addDevice(
          identity.publicKey(),
          { label: "Fixture server", kind: "server", enrolledVia: "key" },
          { hasLiveGrant: () => false },
        );
        const result = yield* Effect.promise(() =>
          connectOutcome(server.url, {
            identity,
            pin: server.serverKey,
            origin: WEB_ORIGIN,
            payload: {
              v: 1,
              vmax: 1,
              op: ORCHESTRATION_PROTOCOL_VERSION,
              client: { surface: "web", appVersion: "fixture", codeOrigin: WEB_ORIGIN },
            },
          }),
        );
        expect(result).toBe("web-origin-not-allowed");
      }),
    ),
  );
});
