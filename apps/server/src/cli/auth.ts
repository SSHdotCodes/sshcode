import {
  AuthAdministrativeScopes,
  AuthClientMetadata,
  AuthEnvironmentScopes,
  AuthSessionId,
  AuthStandardClientScopes,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import * as ControlClient from "@t3tools/shared/e2e/controlClient";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import { Argument, CliError, Command, Flag, GlobalFlag } from "effect/cli";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { DESKTOP_BOOTSTRAP_SUBJECT } from "../auth/PairingGrantStore.ts";
import {
  loadTrustedOwnerKeys,
  ownerKeyForSession,
  ownerKeySessions,
  removeOwnerKey,
  trustedOwnerKeysFile,
} from "../auth/TrustedOwnerKeys.ts";

import {
  formatIssuedPairingCredential,
  formatIssuedSession,
  formatPairingCredentialList,
  formatSessionList,
} from "../cliAuthFormat.ts";
import * as ServerConfig from "../config.ts";
import { isProcessAlive, readPersistedServerRuntimeState } from "../serverRuntimeState.ts";
import { authScopesFlag } from "./authScopes.ts";
import {
  authLocationFlags,
  type CliAuthLocationFlags,
  DurationFromString,
  resolveCliAuthConfig,
} from "./config.ts";

const LocalPairReply = Schema.Struct({
  id: Schema.String,
  credential: Schema.String,
  scopes: AuthEnvironmentScopes,
  subject: Schema.String,
  label: Schema.optionalKey(Schema.String),
  createdAt: Schema.String,
  expiresAt: Schema.String,
});
const decodeLocalPairReply = Schema.decodeUnknownOption(Schema.fromJsonString(LocalPairReply));

const LocalSessionReply = Schema.Struct({
  sessionId: AuthSessionId,
  token: Schema.String,
  method: Schema.Literal("bearer-access-token"),
  scopes: AuthEnvironmentScopes,
  subject: Schema.String,
  client: AuthClientMetadata,
  expiresAt: Schema.String,
});
const decodeLocalSessionReply = Schema.decodeUnknownOption(
  Schema.fromJsonString(LocalSessionReply),
);

const encodeControlBody = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const isControlFallbackError = (error: ControlClient.ControlClientError) =>
  error.stage === "discovery" ||
  error.stage === "challenge" ||
  error.stage === "proof" ||
  error.status === undefined ||
  error.status === 404 ||
  error.status === 501;

/**
 * Ask a running server over its owner-only local control socket to issue a pairing link so
 * the link is allow-listed in the live server's in-memory E2E device store under require mode.
 * Returns undefined when no server is running or its control socket is unavailable (offline
 * issuance writes disk directly).
 */
export const tryControlCreatePairingLink = (
  runtimeStatePath: string,
  input: {
    readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
    readonly subject?: string;
    readonly ttl?: Duration.Duration;
    readonly label?: string;
  },
) =>
  Effect.gen(function* () {
    const runtime = yield* readPersistedServerRuntimeState(runtimeStatePath);
    if (Option.isNone(runtime) || runtime.value.pid <= 0 || !isProcessAlive(runtime.value.pid)) {
      return undefined;
    }
    const raw = yield* ControlClient.request({
      runtimeStatePaths: [runtimeStatePath],
      expectedPid: runtime.value.pid,
      method: "POST",
      route: "/local/pair",
      body: encodeControlBody({
        scopes: input.scopes,
        ...(input.subject !== undefined ? { subject: input.subject } : {}),
        ...(input.ttl !== undefined ? { ttlMs: Math.round(Duration.toMillis(input.ttl)) } : {}),
        ...(input.label !== undefined ? { label: input.label } : {}),
      }),
    }).pipe(Effect.catchIf(isControlFallbackError, () => Effect.succeed(undefined)));
    if (raw === undefined) return undefined;
    const decoded = decodeLocalPairReply(raw);
    if (Option.isNone(decoded)) return undefined;
    const reply = decoded.value;
    const createdAt = DateTime.make(reply.createdAt);
    const expiresAt = DateTime.make(reply.expiresAt);
    if (Option.isNone(createdAt) || Option.isNone(expiresAt)) return undefined;
    return {
      id: reply.id,
      credential: reply.credential,
      scopes: reply.scopes,
      subject: reply.subject,
      ...(reply.label !== undefined ? { label: reply.label } : {}),
      createdAt: DateTime.toUtc(createdAt.value),
      expiresAt: DateTime.toUtc(expiresAt.value),
    } satisfies EnvironmentAuth.IssuedPairingLink;
  });

const tryControlIssueSession = (
  runtimeStatePath: string,
  input: {
    readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
    readonly subject?: string;
    readonly ttl?: Duration.Duration;
    readonly label?: string;
  },
) =>
  Effect.gen(function* () {
    const runtime = yield* readPersistedServerRuntimeState(runtimeStatePath);
    if (Option.isNone(runtime) || runtime.value.pid <= 0 || !isProcessAlive(runtime.value.pid)) {
      return undefined;
    }
    const raw = yield* ControlClient.request({
      runtimeStatePaths: [runtimeStatePath],
      expectedPid: runtime.value.pid,
      method: "POST",
      route: "/local/connect-session",
      body: encodeControlBody({
        scopes: input.scopes,
        ...(input.subject !== undefined ? { subject: input.subject } : {}),
        ...(input.ttl !== undefined ? { ttlMs: Math.round(Duration.toMillis(input.ttl)) } : {}),
        ...(input.label !== undefined ? { label: input.label } : {}),
      }),
    }).pipe(Effect.catchIf(isControlFallbackError, () => Effect.succeed(undefined)));
    if (raw === undefined) return undefined;
    const decoded = decodeLocalSessionReply(raw);
    if (Option.isNone(decoded)) return undefined;
    const reply = decoded.value;
    const expiresAt = DateTime.make(reply.expiresAt);
    if (Option.isNone(expiresAt)) return undefined;
    return {
      sessionId: reply.sessionId,
      token: reply.token,
      method: reply.method,
      scopes: reply.scopes,
      subject: reply.subject,
      client: reply.client,
      expiresAt: DateTime.toUtc(expiresAt.value),
    } satisfies EnvironmentAuth.IssuedBearerSession;
  });

const runWithEnvironmentAuth = <A, E>(
  flags: CliAuthLocationFlags,
  run: (
    environmentAuth: EnvironmentAuth.EnvironmentAuth["Service"],
    config: ServerConfig.ServerConfig["Service"],
  ) => Effect.Effect<A, E>,
  options?: {
    readonly quietLogs?: boolean;
  },
) =>
  Effect.gen(function* () {
    const logLevel = yield* GlobalFlag.LogLevel;
    const config = yield* resolveCliAuthConfig(flags, logLevel);
    const minimumLogLevel = options?.quietLogs ? "Error" : config.logLevel;
    return yield* Effect.gen(function* () {
      const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
      return yield* run(environmentAuth, config);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(EnvironmentAuth.layerRuntime).pipe(
          Layer.provide(ServerConfig.layer(config)),
          Layer.provide(Layer.succeed(References.MinimumLogLevel, minimumLogLevel)),
        ),
      ),
    );
  });

const ttlFlag = Flag.String("ttl").pipe(
  Flag.withSchema(DurationFromString),
  Flag.withDescription("TTL, for example `5m`, `1h`, `30d`, or `15 minutes`."),
  Flag.optional,
);

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Emit JSON instead of human-readable output."),
  Flag.withDefault(false),
);

const labelFlag = Flag.String("label").pipe(
  Flag.withDescription("Optional human-readable label."),
  Flag.optional,
);

const subjectFlag = Flag.String("subject").pipe(
  Flag.withDescription("Optional session subject."),
  Flag.optional,
);

const baseUrlFlag = Flag.String("base-url").pipe(
  Flag.withDescription("Optional public base URL used to print a ready `/pair#token=...` link."),
  Flag.optional,
);

const tokenOnlyFlag = Flag.Boolean("token-only").pipe(
  Flag.withDescription("Print only the issued bearer token."),
  Flag.withDefault(false),
);

const pairingCreateCommand = Command.make("create", {
  ...authLocationFlags,
  scopes: authScopesFlag(AuthStandardClientScopes),
  ttl: ttlFlag,
  label: labelFlag,
  subject: subjectFlag,
  baseUrl: baseUrlFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Issue a new client pairing token."),
  Command.withHandler((flags) =>
    Option.getOrUndefined(flags.subject) === DESKTOP_BOOTSTRAP_SUBJECT
      ? Effect.fail(
          new CliError.UserError({
            cause: "The desktop-bootstrap subject is reserved for desktop bootstrap.",
          }),
        )
      : Effect.gen(function* () {
          const logLevel = yield* GlobalFlag.LogLevel;
          const config = yield* resolveCliAuthConfig(flags, logLevel);
          const request = {
            scopes: flags.scopes,
            subject: Option.getOrElse(flags.subject, () => "one-time-token"),
            ...(Option.isSome(flags.ttl) ? { ttl: flags.ttl.value } : {}),
            ...(Option.isSome(flags.label) ? { label: flags.label.value } : {}),
          };
          const viaControl = yield* tryControlCreatePairingLink(
            config.serverRuntimeStatePath,
            request,
          );
          const issued =
            viaControl ??
            (yield* Effect.gen(function* () {
              const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
              return yield* environmentAuth.createPairingLink(request);
            }).pipe(
              Effect.provide(
                Layer.mergeAll(EnvironmentAuth.layerRuntime).pipe(
                  Layer.provide(ServerConfig.layer(config)),
                  Layer.provide(
                    Layer.succeed(
                      References.MinimumLogLevel,
                      flags.json ? "Error" : config.logLevel,
                    ),
                  ),
                ),
              ),
            ));
          const output = formatIssuedPairingCredential(issued, {
            json: flags.json,
            ...(Option.isSome(flags.baseUrl) ? { baseUrl: flags.baseUrl.value } : {}),
          });
          yield* Console.log(output);
        }),
  ),
);

const pairingListCommand = Command.make("list", {
  ...authLocationFlags,
  json: jsonFlag,
}).pipe(
  Command.withDescription("List active client pairing tokens without revealing their secrets."),
  Command.withHandler((flags) =>
    runWithEnvironmentAuth(
      flags,
      (environmentAuth) =>
        Effect.gen(function* () {
          const pairingLinks = yield* environmentAuth.listPairingLinks({
            excludeSubjects: [EnvironmentAuth.INTERNAL_ADMINISTRATIVE_BOOTSTRAP_SUBJECT],
          });
          yield* Console.log(formatPairingCredentialList(pairingLinks, { json: flags.json }));
        }),
      {
        quietLogs: flags.json,
      },
    ),
  ),
);

const pairingRevokeCommand = Command.make("revoke", {
  ...authLocationFlags,
  id: Argument.String("id").pipe(Argument.withDescription("Pairing credential id to revoke.")),
}).pipe(
  Command.withDescription("Revoke an active client pairing token."),
  Command.withHandler((flags) =>
    runWithEnvironmentAuth(flags, (environmentAuth) =>
      Effect.gen(function* () {
        const revoked = yield* environmentAuth.revokePairingLink(flags.id);
        yield* Console.log(
          revoked
            ? `Revoked pairing credential ${flags.id}.\n`
            : `No active pairing credential found for ${flags.id}.\n`,
        );
      }),
    ),
  ),
);

const pairingCommand = Command.make("pairing").pipe(
  Command.withDescription("Manage one-time client pairing tokens."),
  Command.withSubcommands([pairingCreateCommand, pairingListCommand, pairingRevokeCommand]),
);

const sessionIssueCommand = Command.make("issue", {
  ...authLocationFlags,
  scopes: authScopesFlag(AuthAdministrativeScopes),
  ttl: ttlFlag,
  label: labelFlag,
  subject: subjectFlag,
  tokenOnly: tokenOnlyFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Issue a scoped bearer access token for headless or remote clients."),
  Command.withHandler((flags) =>
    Option.getOrUndefined(flags.subject) === DESKTOP_BOOTSTRAP_SUBJECT
      ? Effect.fail(
          new CliError.UserError({
            cause: "The desktop-bootstrap subject is reserved for desktop bootstrap.",
          }),
        )
      : Effect.gen(function* () {
          const logLevel = yield* GlobalFlag.LogLevel;
          const config = yield* resolveCliAuthConfig(flags, logLevel);
          const request = {
            scopes: flags.scopes,
            ...(Option.isSome(flags.ttl) ? { ttl: flags.ttl.value } : {}),
            ...(Option.isSome(flags.label) ? { label: flags.label.value } : {}),
            ...(Option.isSome(flags.subject) ? { subject: flags.subject.value } : {}),
          };
          const viaControl = yield* tryControlIssueSession(config.serverRuntimeStatePath, request);
          const issued =
            viaControl ??
            (yield* Effect.gen(function* () {
              const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
              return yield* environmentAuth.issueSession(request);
            }).pipe(
              Effect.provide(
                Layer.mergeAll(EnvironmentAuth.layerRuntime).pipe(
                  Layer.provide(ServerConfig.layer(config)),
                  Layer.provide(
                    Layer.succeed(
                      References.MinimumLogLevel,
                      flags.json || flags.tokenOnly ? "Error" : config.logLevel,
                    ),
                  ),
                ),
              ),
            ));
          yield* Console.log(
            formatIssuedSession(issued, {
              json: flags.json,
              tokenOnly: flags.tokenOnly,
            }),
          );
        }),
  ),
);

const sessionListCommand = Command.make("list", {
  ...authLocationFlags,
  json: jsonFlag,
}).pipe(
  Command.withDescription("List active sessions without revealing bearer tokens."),
  Command.withHandler((flags) =>
    runWithEnvironmentAuth(
      flags,
      (environmentAuth) =>
        Effect.gen(function* () {
          const sessions = yield* environmentAuth.listSessions();
          yield* Console.log(formatSessionList(sessions, { json: flags.json }));
        }),
      {
        quietLogs: flags.json,
      },
    ),
  ),
);

const sessionRevokeCommand = Command.make("revoke", {
  ...authLocationFlags,
  sessionId: Argument.String("session-id").pipe(
    Argument.withDescription("Session id to revoke."),
    Argument.withSchema(AuthSessionId),
  ),
}).pipe(
  Command.withDescription("Revoke an active session."),
  Command.withHandler((flags) =>
    runWithEnvironmentAuth(flags, (environmentAuth, config) =>
      Effect.gen(function* () {
        // As in Connections: a revoked owner phone stops being one, or it could sign in
        // again through T3 Connect and be owner inside the encrypted socket.
        loadTrustedOwnerKeys(trustedOwnerKeysFile(config.stateDir));
        const ownerKey = ownerKeyForSession(flags.sessionId);
        const ownerSessions = ownerKey === undefined ? [] : ownerKeySessions(ownerKey);
        const revoked = yield* environmentAuth.revokeSession(flags.sessionId);
        if (ownerKey !== undefined) {
          const removed = removeOwnerKey(ownerKey);
          // End its other sessions either way, so a failed save leaves it signed out.
          for (const id of ownerSessions)
            if (id !== flags.sessionId)
              yield* environmentAuth.revokeSession(AuthSessionId.make(id));
          if (!removed)
            return yield* new CliError.UserError({
              cause: "Revoked, but the phone is still in Your phones. Remove it there.",
            });
        }
        yield* Console.log(
          revoked
            ? `Revoked session ${flags.sessionId}.\n`
            : `No active session found for ${flags.sessionId}.\n`,
        );
      }),
    ),
  ),
);

const sessionCommand = Command.make("session").pipe(
  Command.withDescription("Manage bearer sessions."),
  Command.withSubcommands([sessionIssueCommand, sessionListCommand, sessionRevokeCommand]),
);

export const authCommand = Command.make("auth").pipe(
  Command.withDescription("Manage the local auth control plane for headless deployments."),
  Command.withSubcommands([pairingCommand, sessionCommand]),
);
