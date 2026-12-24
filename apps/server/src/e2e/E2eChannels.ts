/**
 * View grants for channel sockets (design v3 §7, amendments A-E15a). A main
 * session mints a grant for a channel key `K` and a target (a preview tab, or
 * one hub device); channel sockets that complete `XX` with `K` open under it.
 *
 * In memory only: a server restart revokes every grant. One grant serves many
 * sockets for the life of a view (retries, resizes, the streams of a device
 * view). It accepts new sockets while its device is enrolled, its minting
 * session is open or closed under 120 s ago, it has an open socket or was used
 * under 60 s ago, and it is under 12 hours old. Revocation (device removal,
 * identity reset, the web device's origin removed, `channel-end`) also closes
 * its open sockets. For an owner phone the login replaces enrollment. Revoking
 * the login or losing its main socket past grace closes all its viewers.
 *
 * @module E2eChannels
 */
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import { nodeNoisePrimitives } from "@t3tools/shared/e2e/node";
import type { ControlMessage, RequestHead } from "@t3tools/shared/e2e/streams";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpServerRequest } from "effect/http";

import { isDirectOwnerProof, requestProvenance } from "../requestProvenance.ts";
import { innerRouteMatch } from "../http/routeRegistry.ts";
import * as Devices from "./E2eDeviceStore.ts";
import { innerPathProblem } from "./E2eHttp.ts";
import {
  E2eChannelGrants,
  type ChannelGrant,
  type ChannelTarget,
  type E2eSessionContext,
  type SessionLogin,
} from "./E2eSocket.ts";

export const GRANT_IDLE_MS = 60_000;
export const MINTING_SESSION_GRACE_MS = 120_000;
export const GRANT_MAX_AGE_MS = 12 * 60 * 60 * 1000;
export const MAX_GRANTS_PER_DEVICE = 8;
export const MAX_SOCKETS_PER_GRANT = 8;
export const MAX_SOCKETS_PER_DEVICE = 16;

/** Only for parsing a channel request's path; channels have no origin. */
const PARSE_ORIGIN = "https://channel.e2e.invalid";

const Id = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256));
const Target = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("preview"),
    threadId: Id,
    tabId: Id,
    interactive: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("device"),
    device: Id,
    hostId: Schema.optional(Id),
    interactive: Schema.Boolean,
  }),
]);
const decodeTarget = Schema.decodeUnknownOption(Target);

/** Field order fixed, extra fields dropped: two equal targets give one string. */
const canonical = (target: ChannelTarget) =>
  JSON.stringify(
    target.kind === "preview"
      ? [target.kind, target.threadId, target.tabId, target.interactive]
      : [target.kind, target.device, target.hostId ?? null, target.interactive],
  );

/** `<b64 K.public>`: base64 or base64url of exactly 32 bytes. */
const decodeKey = (key: unknown): Uint8Array | undefined => {
  if (typeof key !== "string" || !/^[A-Za-z0-9+/_-]{43}=?$/.test(key)) return undefined;
  const bytes = Buffer.from(key, "base64");
  return bytes.length === 32 ? new Uint8Array(bytes) : undefined;
};

const hex = (key: Uint8Array) => Buffer.from(key).toString("hex");

/** Read to watch; the route's own operate scope to drive (A-E15a.1). */
const scopesFor = (target: ChannelTarget): ReadonlyArray<AuthEnvironmentScope> =>
  target.interactive
    ? [
        AuthOrchestrationReadScope,
        target.kind === "preview" ? AuthPreviewOperateScope : AuthOrchestrationOperateScope,
      ]
    : [AuthOrchestrationReadScope];

/** Query parameters a request may carry once only: the bound ones and `interactive`. */
const SINGLE_PARAMS = ["threadId", "tabId", "hostId", "device", "interactive"] as const;

/**
 * Whether `head` is a request `target` allows on a channel (A-E15a.1-2): a
 * channel entry of the target's kind, reached by the router exactly as a
 * request would be, with every value the entry binds equal to the grant's.
 * Watch grants never reach `operate` entries and never ask a preview to drive.
 */
export const channelRequestAllowed = (
  target: ChannelTarget,
  head: RequestHead,
): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    if (head.ws ? head.m !== "GET" : head.m !== "GET" && head.m !== "HEAD") return false;
    if (innerPathProblem(head.p, PARSE_ORIGIN) !== undefined) return false;
    const url = new URL(head.p, PARSE_ORIGIN);
    if (SINGLE_PARAMS.some((name) => url.searchParams.getAll(name).length > 1)) return false;
    const request = HttpServerRequest.fromWeb(
      new Request(url, {
        method: head.m,
        headers: head.ws ? { upgrade: "websocket", connection: "upgrade" } : {},
      }),
    );
    const match = yield* innerRouteMatch(request);
    if (match === null) return false;
    const { entry } = match;
    if (
      entry.transport !== "channel" ||
      entry.channelTarget !== target.kind ||
      !entry.methods.includes(head.m as (typeof entry.methods)[number]) ||
      (entry.upgrade === "required") !== head.ws ||
      entry.bind === undefined ||
      entry.bind.length === 0
    ) {
      return false;
    }
    const fixed: Readonly<Record<string, string | undefined>> =
      target.kind === "preview"
        ? { threadId: target.threadId, tabId: target.tabId }
        : { hostId: target.hostId, device: target.device, udid: target.device };
    const bound = match.bound ?? {};
    for (const name of entry.bind) {
      if (!Object.hasOwn(fixed, name) || bound[name] !== fixed[name]) return false;
    }
    if (target.interactive) return true;
    if (target.kind === "preview") {
      // The route drives unless told `interactive=false` (ServerBrowserStream);
      // a watch grant's scopes stop it either way, and asking is refused.
      const interactive = url.searchParams.get("interactive");
      return interactive === null || interactive === "false" || interactive === "0";
    }
    return entry.operate !== true;
  });

// There is no direct route behind a grant. Only the proof of a trusted phone
// inside the encrypted login can authorize a session-mode viewer.
const noRoute = requestProvenance({ headers: {}, hostname: undefined, remoteAddress: undefined });
const trustedPhone = (login: SessionLogin) =>
  login.trustedOwnerPhone !== false &&
  login.session.subject === "cloud-connect" &&
  isDirectOwnerProof(login.session, noRoute, { encrypted: true });

interface GrantRecord {
  readonly login?: SessionLogin;
  readonly holder: string;
  readonly key: Uint8Array;
  readonly deviceId: string;
  readonly target: ChannelTarget;
  readonly targetKey: string;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly revoked: Deferred.Deferred<void>;
  createdAt: number;
  lastUsedAt: number;
  mintedBy: string;
  /** When the minting session closed; undefined while it is open. */
  mintedClosedAt: number | undefined;
  openSockets: number;
}

const usable = (grant: GrantRecord, now: number) =>
  now - grant.createdAt < GRANT_MAX_AGE_MS &&
  (grant.mintedClosedAt === undefined || now - grant.mintedClosedAt < MINTING_SESSION_GRACE_MS) &&
  (grant.openSockets > 0 || now - grant.lastUsedAt < GRANT_IDLE_MS);

/** Seconds until an unused grant stops accepting sockets (`channel-ok.expiresIn`, S2). */
const expiresIn = (grant: GrantRecord, now: number) =>
  Math.max(
    0,
    Math.floor(Math.min(GRANT_IDLE_MS, GRANT_MAX_AGE_MS - (now - grant.createdAt)) / 1000),
  );

export const make = Effect.gen(function* () {
  const store = yield* Devices.E2eDeviceStore;
  const grants = new Map<string, GrantRecord>();
  const scope = yield* Effect.scope;

  const revoke = (grant: GrantRecord) => {
    if (grants.get(hex(grant.key)) !== grant) return;
    grants.delete(hex(grant.key));
    Deferred.doneUnsafe(grant.revoked, Effect.void);
  };
  /** Expired grants with no open socket are forgotten (they free their slot). */
  const prune = (now: number) => {
    for (const grant of grants.values()) {
      if (grant.openSockets === 0 && !usable(grant, now)) revoke(grant);
    }
  };
  const heldBy = (holder: string) =>
    [...grants.values()].filter((grant) => grant.holder === holder);
  // Reconnecting with a second login never buys another set of socket slots.
  const holderOf = (context: E2eSessionContext) =>
    context.session ? `phone:${context.session.proofKeyThumbprint}` : `device:${context.deviceId}`;
  const owns = (grant: GrantRecord, context: E2eSessionContext) =>
    grant.holder === holderOf(context) && grant.deviceId === context.deviceId;

  // A stream subscribes on its first pull, which this loop makes as soon as it
  // runs; the service exists before any socket is served, so no grant can miss a
  // change. (Tests yield once after `make` for the same reason.)
  const changes = yield* Stream.toPull(store.changes);
  yield* Effect.forkScoped(
    Effect.forever(
      Effect.flatMap(changes, (batch) =>
        Effect.gen(function* () {
          for (const change of batch) {
            if (change.change === "reset") {
              for (const grant of grants.values()) revoke(grant);
            } else if (change.change === "removed" && change.deviceId !== undefined) {
              for (const grant of heldBy(`device:${change.deviceId}`)) revoke(grant);
            } else if (change.change === "web-origin-removed") {
              const state = yield* store.state;
              if (state.status === "locked") continue;
              for (const device of state.document.devices) {
                if (device.kind !== "web" || device.codeOrigin !== change.label) continue;
                for (const grant of heldBy(`device:${device.id}`)) revoke(grant);
              }
            }
          }
        }),
      ),
    ).pipe(Effect.ignore),
  );

  const refused = (key: unknown, reason: "scope" | "target" | "limit" | "key" | "expired") => ({
    t: "channel-refused",
    ...(typeof key === "string" && key.length <= 64 ? { key } : {}),
    reason,
  });

  const mint = (context: E2eSessionContext, message: ControlMessage, login?: SessionLogin) =>
    Effect.gen(function* (): Effect.fn.Return<ControlMessage> {
      const key = decodeKey(message.key);
      if (key === undefined) return refused(message.key, "key");
      const target = Option.getOrUndefined(decodeTarget(message.target));
      if (target === undefined) return refused(message.key, "target");
      if (login && target.kind !== "preview") return refused(message.key, "target");
      const scopes = scopesFor(target);
      if (!scopes.every((scope) => context.scopes.includes(scope))) {
        return refused(message.key, "scope");
      }
      // Never the Mac's key, an enrolled device's key, or another device's grant (A-E15a.7).
      const isServerKey = yield* store
        .withIdentity((identity) => nodeNoisePrimitives.equal(identity.publicKey(), key))
        .pipe(Effect.orElseSucceed(() => true));
      if (isServerKey) return refused(message.key, "key");
      const enrolled = yield* store.findDevice(key).pipe(Effect.orElseSucceed(() => null));
      if (enrolled !== undefined) return refused(message.key, "key");
      const now = yield* Clock.currentTimeMillis;
      prune(now);
      const targetKey = canonical(target);
      const existing = grants.get(hex(key));
      if (existing !== undefined) {
        // Renew: same device, same key, same target (A-E15a.4).
        if (!owns(existing, context) || existing.targetKey !== targetKey) {
          return refused(message.key, "key");
        }
        if (!usable(existing, now)) existing.createdAt = now;
        existing.mintedBy = context.socketId;
        existing.mintedClosedAt = undefined;
        existing.lastUsedAt = now;
        return { t: "channel-ok", key: message.key, expiresIn: expiresIn(existing, now) };
      }
      if (heldBy(holderOf(context)).length >= MAX_GRANTS_PER_DEVICE) {
        return refused(message.key, "limit");
      }
      const grant: GrantRecord = {
        key,
        deviceId: context.deviceId,
        holder: holderOf(context),
        ...(login ? { login } : {}),
        target,
        targetKey,
        scopes,
        revoked: yield* Deferred.make<void>(),
        createdAt: now,
        lastUsedAt: now,
        mintedBy: context.socketId,
        mintedClosedAt: undefined,
        openSockets: 0,
      };
      grants.set(hex(key), grant);
      if (login) {
        // The login can be revoked during reconnect grace, with no main
        // socket left to observe it. Stop watching when this grant ends.
        yield* login.invalidated.pipe(
          Effect.andThen(Effect.sync(() => revoke(grant))),
          Effect.raceFirst(Deferred.await(grant.revoked)),
          Effect.forkIn(scope),
        );
      }
      return { t: "channel-ok", key: message.key, expiresIn: expiresIn(grant, now) };
    });

  return E2eChannelGrants.of({
    has: (key) => grants.has(hex(key)),
    open: (key) =>
      Effect.gen(function* () {
        const grant = grants.get(hex(key));
        if (grant === undefined) return { kind: "refused", reason: "device-unknown" } as const;
        const now = yield* Clock.currentTimeMillis;
        if (!usable(grant, now)) {
          if (grant.openSockets === 0) revoke(grant);
          return { kind: "refused", reason: "grant-expired" } as const;
        }
        if (grant.login && !trustedPhone(grant.login)) {
          revoke(grant);
          return { kind: "refused", reason: "grant-expired" } as const;
        }
        const holderSockets = heldBy(grant.holder).reduce((sum, each) => sum + each.openSockets, 0);
        if (grant.openSockets >= MAX_SOCKETS_PER_GRANT || holderSockets >= MAX_SOCKETS_PER_DEVICE) {
          return { kind: "refused", reason: "server-error" } as const;
        }
        grant.openSockets++;
        grant.lastUsedAt = now;
        yield* Effect.addFinalizer(() =>
          Effect.map(Clock.currentTimeMillis, (closedAt) => {
            grant.openSockets--;
            grant.lastUsedAt = closedAt;
          }),
        );
        const view: ChannelGrant = {
          deviceId: grant.deviceId,
          ...(grant.login ? { login: grant.login } : {}),
          scopes: grant.scopes,
          channelTarget: grant.target.kind,
          revoked: Deferred.await(grant.revoked),
          allows: (head) => channelRequestAllowed(grant.target, head),
        };
        return { kind: "open", grant: view } as const;
      }),
    request: (context, message, login) => {
      // Only AUTHORIZE can supply the transcript-bound login and its revocation.
      const authorized = login
        ? context.session === login.session &&
          context.deviceId === login.session.sessionId &&
          trustedPhone(login)
        : context.device !== undefined && context.session === undefined;
      if (!authorized || context.channelTarget !== undefined) {
        return Effect.succeed(message.t === "channel" ? refused(message.key, "target") : undefined);
      }
      if (message.t === "channel") return mint(context, message, login);
      if (message.t !== "channel-end") return Effect.succeed(undefined);
      return Effect.sync(() => {
        // The device's view unmounted: close its sockets (A-E15a.5).
        const key = decodeKey(message.key);
        const grant = key === undefined ? undefined : grants.get(hex(key));
        if (grant !== undefined && owns(grant, context)) revoke(grant);
        return undefined;
      });
    },
    sessionClosed: (socketId) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        for (const grant of grants.values()) {
          if (grant.mintedBy === socketId && grant.mintedClosedAt === undefined) {
            grant.mintedClosedAt = now;
            if (grant.login) {
              yield* Effect.sleep(MINTING_SESSION_GRACE_MS).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    if (grant.mintedBy === socketId) revoke(grant);
                  }),
                ),
                Effect.raceFirst(Deferred.await(grant.revoked)),
                Effect.forkIn(scope),
              );
            }
          }
        }
      }),
  });
});

/** The grant service for `E2eSocket` (dark: provided only with the `e2eSocket` setting on). */
export const layer = Layer.effect(E2eChannelGrants, make);
