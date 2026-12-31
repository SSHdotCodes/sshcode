import {
  AuthEnvironmentScopes,
  AuthSessionId,
  type AuthEnvironmentScope,
  type RestartReview,
  ThreadId,
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { DESKTOP_BOOTSTRAP_SUBJECT } from "../auth/PairingGrantStore.ts";
import * as OwnerSession from "../auth/OwnerSession.ts";
import * as Devices from "../e2e/E2eDeviceStore.ts";
import * as Enrollment from "../e2e/E2eEnrollment.ts";
import type * as RequireSwitch from "../e2e/E2eRequireSwitch.ts";
import { announcePlannedRestart } from "../orchestration-v2/PlannedRestart.ts";
import type { makeChallenges } from "./ControlChallenges.ts";

// Local listener hardening (H0) shipped in 3471845deb and is active by default.
const LOCAL_LISTENER_HARDENING = true as boolean;

const preflight = () =>
  // E0d adds the tunnel blocker. E7a adds switch consequences and session labels.
  HttpServerResponse.jsonUnsafe({
    blockers: LOCAL_LISTENER_HARDENING ? [] : ["listener-hardening-missing"],
  });

const notAvailable = () =>
  HttpServerResponse.jsonUnsafe({ message: "Not available in this build." }, { status: 501 });

const notFound = () => HttpServerResponse.empty({ status: 404 });

const invalid = () =>
  HttpServerResponse.jsonUnsafe({ message: "Invalid control request." }, { status: 400 });
const unavailable = () =>
  HttpServerResponse.jsonUnsafe(
    { message: "End-to-end settings are unavailable." },
    { status: 503 },
  );
const decodeStart = Schema.decodeUnknownOption(Enrollment.StartInput, {
  onExcessProperty: "error",
});
const decodeKeyChat = Schema.decodeUnknownOption(
  Schema.Struct({ chatId: ThreadId.check(Schema.isMaxLength(200)) }),
  { onExcessProperty: "error" },
);
const decodeKey = Schema.decodeUnknownOption(Enrollment.KeyInput, { onExcessProperty: "error" });
const decodeOutboundPlaintext = Schema.decodeUnknownOption(
  Schema.Struct({
    target: Schema.String.check(
      Schema.isBetweenLength(1, 255),
      Schema.isPattern(/^(?!\s*$)[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u),
    ),
    allow: Schema.Boolean,
  }),
  { onExcessProperty: "error" },
);
const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const readBody = (request: HttpServerRequest.HttpServerRequest) =>
  request.json.pipe(
    Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.kibibytes(4)),
    Effect.orElseSucceed(() => undefined),
  );

type DeviceManagement = {
  readonly store: Devices.E2eDeviceStore["Service"];
  readonly enrollment: Enrollment.E2eEnrollment["Service"];
  /** Owner `require on|off` and `reset` (A-E7a). Absent: those routes stay 501. */
  readonly requireSwitch?: RequireSwitch.E2eRequireSwitch["Service"];
  /** Whether this start serves the encrypted socket (`e2eSocketEnabled`). Absent: no. */
  readonly e2eAvailable?: boolean;
};
const decodeRequire = Schema.decodeUnknownOption(Schema.Struct({ require: Schema.Boolean }), {
  onExcessProperty: "error",
});
const decodeLocalAuthInput = Schema.decodeUnknownOption(
  Schema.Struct({
    scopes: AuthEnvironmentScopes,
    subject: Schema.optional(Schema.String.check(Schema.isBetweenLength(1, 128))),
    ttlMs: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 365 * 24 * 60 * 60 * 1_000 })),
    ),
    label: Schema.optional(Schema.String.check(Schema.isBetweenLength(1, 160))),
  }),
  { onExcessProperty: "error" },
);

export type LocalControlAuth = Pick<
  EnvironmentAuth.EnvironmentAuth["Service"],
  "createPairingLink" | "issueSession"
>;

const deviceRoute = Effect.fnUntraced(
  function* (
    request: HttpServerRequest.HttpServerRequest,
    desktop: boolean,
    { store, enrollment, requireSwitch, e2eAvailable }: DeviceManagement,
  ) {
    const { url, method } = request;
    if (requireSwitch && method === "POST" && url === "/e2e/require") {
      const input = decodeRequire(yield* readBody(request));
      if (Option.isNone(input)) return invalid();
      yield* requireSwitch.setRequire(input.value.require);
      return HttpServerResponse.empty({ status: 204 });
    }
    if (requireSwitch && method === "POST" && url === "/e2e/reset") {
      yield* requireSwitch.reset;
      return HttpServerResponse.empty({ status: 204 });
    }
    if (method === "GET" && (url === "/e2e/status" || url === "/e2e/devices")) {
      const state = yield* store.state;
      const summary = {
        requireState: state.status === "locked" ? "locked" : state.require ? "on" : "off",
        status: state.status,
        ...(state.notice ? { notice: state.notice } : {}),
      };
      return HttpServerResponse.jsonUnsafe(
        url === "/e2e/status"
          ? { controlChannel: true, e2eAvailable: e2eAvailable === true, ...summary }
          : {
              ...summary,
              ...(state.status === "locked" ? {} : { devices: state.document.devices }),
            },
      );
    }
    // The public half of the key the encrypted socket answers with, for `t3 pair` links (`sk`).
    // Its own route so status output never carries a key. 503 while the store is locked.
    if (method === "GET" && url === "/e2e/server-key") {
      const serverKey = yield* store.withIdentity((identity) =>
        Buffer.from(identity.publicKey()).toString("base64url"),
      );
      return HttpServerResponse.jsonUnsafe({ serverKey });
    }
    if (method === "POST" && url === "/e2e/enroll") {
      const contentLength = request.headers["content-length"];
      const body =
        (contentLength === undefined || contentLength === "0") &&
        request.headers["transfer-encoding"] === undefined
          ? {}
          : yield* readBody(request);
      const input = decodeStart(body);
      if (Option.isNone(input)) return invalid();
      return yield* enrollment
        .start(input.value)
        .pipe(Effect.map((reply) => HttpServerResponse.jsonUnsafe(reply)));
    }
    if (method === "POST" && url === "/e2e/enroll-key") {
      if (desktop) return notFound();
      const input = decodeKey(yield* readBody(request));
      if (Option.isNone(input)) return invalid();
      return yield* enrollment
        .enrollKey(input.value)
        .pipe(Effect.map((reply) => HttpServerResponse.jsonUnsafe(reply)));
    }
    if (method === "POST" && url === "/e2e/outbound-plaintext") {
      const input = decodeOutboundPlaintext(yield* readBody(request));
      if (Option.isNone(input)) return invalid();
      const { target, allow } = input.value;
      yield* store.updatePolicy(({ outboundPlaintextAllowed }) => ({
        outboundPlaintextAllowed: allow
          ? outboundPlaintextAllowed.includes(target)
            ? outboundPlaintextAllowed
            : [...outboundPlaintextAllowed, target]
          : outboundPlaintextAllowed.filter((entry) => entry !== target),
      }));
      const next = yield* store.state;
      return HttpServerResponse.jsonUnsafe({
        outboundPlaintextAllowed:
          next.status === "locked" ? [] : next.document.outboundPlaintextAllowed,
      });
    }
    const match = /^\/e2e\/(enroll|devices)\/([^/?]+)(\/events)?$/.exec(url);
    if (!match) return undefined;
    const [, resource, id, events] = match;
    if (id === undefined || !Devices.deviceIdPattern.test(id)) return notFound();
    if (method === "DELETE" && !events) {
      const removed = yield* resource === "enroll" ? enrollment.cancel(id) : store.removeDevice(id);
      return removed ? HttpServerResponse.empty({ status: 204 }) : notFound();
    }
    if (method === "GET" && resource === "enroll" && events) {
      const stream = yield* enrollment.events(id);
      const json = request.headers.accept === "application/x-ndjson";
      const encoder = new TextEncoder();
      return HttpServerResponse.stream(
        stream.pipe(
          Stream.map((event) => {
            if (json) return encoder.encode(encodeJson(event) + "\n");
            const line =
              event.type === "added"
                ? `added ${event.device.label}`
                : event.type === "attempt-failed"
                  ? `attempt-failed ${event.count}`
                  : event.type;
            return encoder.encode(line + "\n");
          }),
        ),
        { contentType: json ? "application/x-ndjson" : "text/plain; charset=utf-8" },
      );
    }
    return notFound();
  },
  Effect.catchTags({
    EnrollmentError: ({ reason }) =>
      Effect.succeed(
        reason === "not-found" ? notFound() : reason === "invalid" ? invalid() : unavailable(),
      ),
    DeviceStoreError: ({ reason, message }) =>
      Effect.succeed(
        reason === "invalid-device"
          ? invalid()
          : reason === "key-conflict"
            ? HttpServerResponse.empty({ status: 409 })
            : reason === "no-encrypted-client"
              ? HttpServerResponse.jsonUnsafe({ message }, { status: 409 })
              : unavailable(),
      ),
  }),
);

// This registry belongs to the Unix listener. The main and inner HTTP routers do not mount it.
const deferredRoutes = [
  ["POST", /^\/e2e\/enroll$/],
  ["GET", /^\/e2e\/enroll\/[^/]+\/events$/],
  ["DELETE", /^\/e2e\/enroll\/[^/]+$/],
  ["GET", /^\/e2e\/devices$/],
  ["GET", /^\/e2e\/server-key$/],
  ["DELETE", /^\/e2e\/devices\/[^/]+$/],
  ["POST", /^\/e2e\/require$/],
  ["POST", /^\/e2e\/reset$/],
  ["POST", /^\/e2e\/web-origins$/],
  ["POST", /^\/e2e\/outbound-plaintext$/],
  ["POST", /^\/local\/pair$/],
  ["POST", /^\/local\/connect-session$/],
] as const;

export const makeHandler = (
  challenges: Effect.Success<ReturnType<typeof makeChallenges>>,
  desktop: boolean,
  management?: DeviceManagement,
  /** Chats with an agent working (`countWorkingThreads`), for `restart.sh` and the desktop app. */
  localActivity?: Effect.Effect<number, SqlError.SqlError>,
  /** Local owner-only credential issuance on the live server (for `sshcode auth` / `sshcode pair`). */
  localAuth?: LocalControlAuth,
  /** What restarting this server would cut (`readRestartReview`), for updates that ask first. */
  restartReview?: Effect.Effect<RestartReview, SqlError.SqlError>,
  /** Whether a command that holds a key may go on in its chat (`keptCommandChat`). */
  keyChat?: (chatId: ThreadId) => Effect.Effect<"private" | "ended" | "unknown">,
) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const { method, url } = request;
    if (
      method === "POST" &&
      url === "/control/challenge" &&
      request.headers.upgrade === undefined
    ) {
      return yield* challenges.issue.pipe(
        Effect.map((id) => HttpServerResponse.jsonUnsafe({ id })),
        Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 503 })),
      );
    }

    const verified = yield* challenges
      .consume(request.headers.authorization)
      .pipe(Effect.orElseSucceed(() => false));
    if (!verified) {
      yield* Effect.sleep("1 second");
      return HttpServerResponse.empty({ status: 401 });
    }
    return yield* Effect.gen(function* () {
      if (request.headers.upgrade !== undefined) return notFound();
      if (management) {
        const response = yield* deviceRoute(request, desktop, management);
        if (response) return response;
      }
      if (method === "GET" && url === "/e2e/status") {
        return HttpServerResponse.jsonUnsafe({ controlChannel: true, e2eAvailable: false });
      }
      if (method === "GET" && url === "/e2e/preflight") return preflight();
      if (method === "GET" && url === "/local/activity") {
        if (!localActivity) return notAvailable();
        return yield* localActivity.pipe(
          Effect.map((working) => HttpServerResponse.jsonUnsafe({ working })),
          Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 500 })),
        );
      }
      if (method === "POST" && url === "/local/planned-restart") {
        yield* announcePlannedRestart;
        return HttpServerResponse.empty({ status: 204 });
      }
      if (method === "GET" && url === "/local/restart-review") {
        if (!restartReview) return notAvailable();
        return yield* restartReview.pipe(
          Effect.map((review) => HttpServerResponse.jsonUnsafe(review)),
          Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 500 })),
        );
      }
      // Asked every few seconds by a command that holds a key and outlived the server that gave
      // it: 204 goes on, 403 its chat is linked or deleted, 503 this server cannot tell.
      if (method === "POST" && url === "/local/key-chat") {
        if (!keyChat) return notAvailable();
        const input = decodeKeyChat(yield* readBody(request));
        if (Option.isNone(input)) return invalid();
        const status = yield* keyChat(input.value.chatId);
        return HttpServerResponse.empty({
          status: status === "private" ? 204 : status === "ended" ? 403 : 503,
        });
      }
      if (localAuth && method === "POST" && url === "/local/pair") {
        const input = decodeLocalAuthInput(yield* readBody(request));
        if (Option.isNone(input)) return invalid();
        const subject = input.value.subject ?? "one-time-token";
        if (subject === DESKTOP_BOOTSTRAP_SUBJECT || subject === "cloud-connect") return invalid();
        return yield* localAuth
          .createPairingLink({
            scopes: input.value.scopes as ReadonlyArray<AuthEnvironmentScope>,
            subject,
            ...(input.value.ttlMs !== undefined ? { ttl: Duration.millis(input.value.ttlMs) } : {}),
            ...(input.value.label !== undefined ? { label: input.value.label } : {}),
          })
          .pipe(
            Effect.map((issued) =>
              HttpServerResponse.jsonUnsafe({
                id: issued.id,
                credential: issued.credential,
                scopes: issued.scopes,
                subject: issued.subject,
                ...(issued.label !== undefined ? { label: issued.label } : {}),
                createdAt: DateTime.formatIso(issued.createdAt),
                expiresAt: DateTime.formatIso(issued.expiresAt),
              }),
            ),
            Effect.orElseSucceed(() => unavailable()),
          );
      }
      if (localAuth && method === "POST" && url === "/local/connect-session") {
        const input = decodeLocalAuthInput(yield* readBody(request));
        if (Option.isNone(input)) return invalid();
        const subject = input.value.subject;
        if (subject === DESKTOP_BOOTSTRAP_SUBJECT || subject === "cloud-connect") return invalid();
        return yield* localAuth
          .issueSession({
            scopes: input.value.scopes as ReadonlyArray<AuthEnvironmentScope>,
            ...(subject !== undefined ? { subject } : {}),
            ...(input.value.ttlMs !== undefined ? { ttl: Duration.millis(input.value.ttlMs) } : {}),
            ...(input.value.label !== undefined ? { label: input.value.label } : {}),
          })
          .pipe(
            Effect.map((issued) =>
              HttpServerResponse.jsonUnsafe({
                sessionId: issued.sessionId as AuthSessionId,
                token: issued.token,
                method: issued.method,
                scopes: issued.scopes,
                subject: issued.subject,
                client: issued.client,
                expiresAt: DateTime.formatIso(issued.expiresAt),
              }),
            ),
            Effect.orElseSucceed(() => unavailable()),
          );
      }
      if (method === "POST" && url === "/e2e/enroll-key") {
        return desktop ? notFound() : notAvailable();
      }
      return !url.includes("?") &&
        deferredRoutes.some(([verb, pattern]) => method === verb && pattern.test(url))
        ? notAvailable()
        : notFound();
    }).pipe(Effect.provideService(OwnerSession.OwnerSession, { source: "control" }));
  }).pipe(
    Effect.map((response) => HttpServerResponse.setHeader(response, "cache-control", "no-store")),
  );
