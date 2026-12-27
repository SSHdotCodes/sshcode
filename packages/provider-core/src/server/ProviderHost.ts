/**
 * ProviderHost — what a provider package may ask of the server it runs in.
 *
 * Drivers and adapters run inside a SSHCode server but must not import it. The
 * server provides this one service; everything a provider needs from its
 * environment (directories, server settings, background demand, attachment
 * files) goes through it, so a provider package depends only on
 * `@t3tools/provider-core` and its own protocol code.
 *
 * @module provider-core/server/host
 */
import type {
  BackgroundScope,
  ChatAttachment,
  ServerSettings,
  ProviderInstanceId,
  ProviderDriverKind,
  ThreadId,
  ServerSettingsError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

import type { ProviderAdapterProtocolError } from "./ProviderAdapter.ts";
import type { ProviderCredentialError } from "./errors.ts";

export interface ProviderHostPaths {
  /** Directory the server was started in; the fallback cwd for sessions without a project. */
  readonly cwd: string;
  /** SSHCode home. */
  readonly baseDir: string;
  /** Server-owned state directory under the SSHCode home. */
  readonly stateDir: string;
  /** Scratch space for provider probes and generated helper files. */
  readonly providerStatusCacheDir: string;
  /** Where chat attachments are stored; agents that sandbox file reads must be granted it. */
  readonly attachmentsDir: string;
}

/** One opaque credential blob in the server's secret store. Only the provider decodes it. */
export interface ProviderCredentials {
  /** Instances whose bindings are equal share these credentials. */
  readonly binding: { readonly owner: "t3"; readonly key: string };
  readonly get: Effect.Effect<Option.Option<Uint8Array>, ProviderCredentialError>;
  readonly set: (credentials: Uint8Array) => Effect.Effect<void, ProviderCredentialError>;
  readonly remove: Effect.Effect<void, ProviderCredentialError>;
}

export class ProviderHost extends Context.Service<
  ProviderHost,
  {
    readonly paths: ProviderHostPaths;
    /** Machine-specific instructions when the harness does not load them from its home. */
    readonly machineInstructions?: (
      instanceId: ProviderInstanceId,
      driver: ProviderDriverKind,
      agentId?: string,
    ) => string | undefined;
    readonly prepareChatEnvironment?: (
      input: ChatEnvironmentInput,
    ) => Effect.Effect<NodeJS.ProcessEnv, ProviderAdapterProtocolError, Scope.Scope>;
    readonly settings: {
      readonly get: Effect.Effect<ServerSettings, ServerSettingsError>;
      /** Runs `use` on a settings snapshot that no settings write can change until it finishes. */
      readonly withSnapshot: <A, E, R>(
        use: (settings: ServerSettings) => Effect.Effect<A, E, R>,
      ) => Effect.Effect<A, E | ServerSettingsError, R>;
      /** Every settings change after subscription, starting with the next one. */
      readonly changes: Stream.Stream<ServerSettings>;
      /** Changes buffered from the moment the scoped subscription is acquired. */
      readonly subscribe: Effect.Effect<Stream.Stream<ServerSettings>, never, Scope.Scope>;
    };
    /** Completes when a provider may start its first automatic check; the host spreads them out. */
    readonly initialProbeReady?: Effect.Effect<void>;
    /** Bounds concurrent background provider checks so startup/periodic waves never spawn all agents at once. */
    readonly withBackgroundProbePermit?: <A, E, R>(
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /** In `[0, 1)`: how much sooner a provider's first timed check comes, so they don't all come at once. */
    readonly nextPeriodicProbeOffsetFraction?: () => number;
    /** Whether this computer reaches the internet; asked only after a check failed. Absent means it does. */
    readonly internetReachable?: Effect.Effect<boolean>;
    /** Whether background work for `scope` should run now (client demand and host power). */
    readonly shouldRunBackgroundWork: (scope: BackgroundScope) => Effect.Effect<boolean>;
    /**
     * Absolute path of a stored chat attachment, or `null` when its id does not
     * resolve inside the attachments directory.
     */
    readonly resolveAttachmentPath: (attachment: ChatAttachment) => string | null;
    /** The credentials stored for `bindingId`, usually an instance id, under a provider-chosen namespace. */
    readonly credentials: (
      namespace: string,
      bindingId: string,
    ) => Effect.Effect<ProviderCredentials>;
    /** A key saved for all sessions, for server-side provider requests. */
    readonly savedApiKey?: (name: string) => Effect.Effect<Redacted.Redacted<string> | undefined>;
  }
>()("@t3tools/provider-core/server/ProviderHost") {}

export interface ChatEnvironmentInput {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly threadId: ThreadId | null;
  readonly environment: NodeJS.ProcessEnv;
  /** The model the chat's process opens on, where the host's environment depends on it. */
  readonly model?: string | undefined;
}

/**
 * Where a host names, in a chat environment it prepares, the route the process will talk
 * to (e.g., a physical model and its endpoint). It isn't for the process: adapters take
 * it out with `takeRouteBinding` and report it as their session's `routeBinding`.
 */
export const ROUTE_BINDING_ENV = "T3CODE_ROUTE_BINDING";

/** A prepared chat environment without the host's route binding, and that binding. */
export const takeRouteBinding = (prepared: NodeJS.ProcessEnv) => {
  const { [ROUTE_BINDING_ENV]: routeBinding, ...environment } = prepared;
  return { environment, routeBinding };
};

/** Capture the host policy while constructing an adapter; runtimes need no host context. */
export const chatEnvironment = Effect.gen(function* () {
  const host = yield* Effect.serviceOption(ProviderHost);
  const prepare: NonNullable<ProviderHost["Service"]["prepareChatEnvironment"]> =
    host._tag === "Some" && host.value.prepareChatEnvironment !== undefined
      ? host.value.prepareChatEnvironment
      : (input) => Effect.succeed(input.environment);
  return prepare;
});
