import {
  ProviderSetupError,
  type ChatGptReconnectProfile,
  type ChatGptTransferredProfile,
  type ProviderAuthRespondInput,
  type ProviderAuthStartInput,
  type ProviderAuthState,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import { AgentScope } from "@t3tools/shared/AgentScope";
import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";

export type { ProviderAuthController } from "@t3tools/provider-core/server/auth";

/** Reads a sign-in's phase for the server itself; it owns no flow and keeps none open. */
const SIGN_IN_WATCHER = "provider-sign-in-watcher";
/** Every flow ends itself long before this; it only stops a watcher its flow left behind. */
const SIGN_IN_WATCH_LIMIT = "1 hour";

interface ProviderAuthTarget {
  readonly instanceId: ProviderInstanceId;
}

export class ProviderAuthService extends Context.Service<
  ProviderAuthService,
  {
    readonly reconnectProfile: (
      input: ProviderAuthTarget & { methodId: string },
    ) => Effect.Effect<ChatGptReconnectProfile | null, ProviderSetupError>;
    readonly importProfile: (
      input: ProviderAuthTarget & { profile: ChatGptTransferredProfile },
    ) => Effect.Effect<ProviderAuthState, ProviderSetupError>;
    readonly start: (
      input: ProviderAuthStartInput,
      ownerSessionId: string,
    ) => Effect.Effect<ProviderAuthState, ProviderSetupError>;
    readonly complete: (
      input: ProviderAuthTarget & { readonly flowId: string; readonly callbackUrl: string },
      ownerSessionId: string,
    ) => Effect.Effect<ProviderAuthState, ProviderSetupError>;
    readonly respond: (
      input: ProviderAuthRespondInput,
      ownerSessionId: string,
    ) => Effect.Effect<ProviderAuthState, ProviderSetupError>;
    readonly cancel: (
      input: ProviderAuthTarget & { readonly flowId: string },
      ownerSessionId: string,
    ) => Effect.Effect<ProviderAuthState, ProviderSetupError>;
    readonly logout: (
      input: ProviderAuthTarget,
    ) => Effect.Effect<ProviderAuthState, ProviderSetupError>;
    readonly subscribe: (
      input: ProviderAuthTarget,
      ownerSessionId: string,
    ) => Stream.Stream<ProviderAuthState, ProviderSetupError>;
    readonly tryHandlePromptCommand: (
      input: ProviderAuthTarget & { readonly text: string; readonly hasAttachments: boolean },
    ) => Effect.Effect<boolean, ProviderSetupError>;
  }
>()("t3/provider/ProviderAuthService") {}

export const makeProviderAuthService = Effect.gen(function* () {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const providerRegistry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const scope = yield* Scope.Scope;
  const agentScope = yield* AgentScope;
  const credentialChanges = yield* Semaphore.make(1);

  const getController = Effect.fn("ProviderAuthService.getController")(function* (
    instanceId: ProviderInstanceId,
    operation: string,
  ) {
    const instance = yield* registry.getInstance(instanceId);
    if (!instance?.auth) {
      return yield* new ProviderSetupError({
        instanceId,
        operation,
        detail: instance
          ? "This provider does not support sign-in in SSHCode."
          : "This account is gone. It may have been removed in another window.",
      });
    }
    return instance.auth;
  });

  /** Every other instance that uses the same sign-in. */
  const peersOf = (
    instanceId: ProviderInstanceId,
    binding: ProviderAuthController["credentialBinding"],
  ) =>
    registry.listInstances.pipe(
      Effect.map((instances) =>
        instances.filter(
          (instance) =>
            binding !== undefined &&
            instance.instanceId !== instanceId &&
            instance.auth?.credentialBinding?.key === binding.key &&
            instance.auth.credentialBinding.owner === binding.owner,
        ),
      ),
    );

  /**
   * A finished sign-in is the proof that the account works again. Without this, a program that
   * reports no limits stayed "Signed out" until a run on it worked, and new work kept avoiding it.
   */
  const clearSignedOut = Effect.fn("ProviderAuthService.clearSignedOut")(function* (
    instanceId: ProviderInstanceId,
    binding: ProviderAuthController["credentialBinding"],
  ) {
    if (Option.isNone(providerRegistry)) return;
    const providers = providerRegistry.value;
    const peers = yield* peersOf(instanceId, binding);
    const affected = new Set([instanceId, ...peers.map((peer) => peer.instanceId)]);
    yield* Effect.forEach(
      (yield* providers.getProviders).filter(
        (provider) =>
          affected.has(provider.instanceId) &&
          provider.recentFailure?.kind === "authentication_error",
      ),
      (provider) =>
        providers.setProviderRecentFailure({ instanceId: provider.instanceId, failure: null }),
      { discard: true },
    );
  });

  const clearSignedOutAfter = (instanceId: ProviderInstanceId, auth: ProviderAuthController) =>
    auth.subscribe(SIGN_IN_WATCHER).pipe(
      Stream.filter(
        ({ phase }) => phase !== "starting" && phase !== "waiting" && phase !== "verifying",
      ),
      Stream.take(1),
      Stream.runForEach(({ phase }) =>
        phase === "succeeded" ? clearSignedOut(instanceId, auth.credentialBinding) : Effect.void,
      ),
      Effect.timeoutOption(SIGN_IN_WATCH_LIMIT),
      Effect.forkIn(scope),
    );

  /**
   * Ends every program that runs on this sign-in, whichever chats it serves: also one that is
   * starting, and one that goes on after all its chats were settled.
   */
  const stopSessions = Effect.fn("ProviderAuthService.stopSessions")(function* (
    instanceId: ProviderInstanceId,
    binding: ProviderAuthController["credentialBinding"],
    signingOut = false,
  ) {
    yield* Effect.gen(function* () {
      yield* providerSessions.closeInstance(instanceId);
      // Asked again for each step: another account can change its sign-in while sessions stop.
      yield* Effect.forEach(
        yield* peersOf(instanceId, binding),
        (peer) => providerSessions.closeInstance(peer.instanceId),
        { concurrency: "unbounded", discard: true },
      );
    }).pipe(
      Effect.mapError(
        () =>
          new ProviderSetupError({
            instanceId,
            operation: "stopSessions",
            detail: "Could not stop all sessions for this provider. Try again.",
          }),
      ),
    );
    yield* Effect.forEach(
      yield* peersOf(instanceId, binding),
      (peer) => peer.auth?.invalidate ?? Effect.void,
      { discard: true },
    );
    if (signingOut) {
      const peers = yield* peersOf(instanceId, binding);
      yield* (
        agentScope.endLeft?.({
          instanceIds: [instanceId, ...peers.map((peer) => peer.instanceId)],
        }) ?? Effect.void
      );
    }
  });

  const checkSharedBinding = Effect.fnUntraced(function* (
    instanceId: ProviderInstanceId,
    operation: "start" | "logout",
    auth: ProviderAuthController,
  ) {
    for (const peer of yield* peersOf(instanceId, auth.credentialBinding)) {
      if (peer.auth?.isChangingCredentials && (yield* peer.auth.isChangingCredentials)) {
        return yield* new ProviderSetupError({
          instanceId,
          operation,
          detail: "Another account is changing this shared sign-in. Finish or cancel it first.",
        });
      }
    }
  });

  return ProviderAuthService.of({
    reconnectProfile: Effect.fnUntraced(function* (input) {
      const auth = yield* getController(input.instanceId, "export");
      if (!auth.reconnectProfile)
        return yield* new ProviderSetupError({
          instanceId: input.instanceId,
          operation: "export",
          detail: "This sign-in cannot be copied to another computer.",
        });
      return yield* auth.reconnectProfile(input.methodId);
    }),
    importProfile: (input) =>
      credentialChanges.withPermit(
        Effect.gen(function* () {
          const auth = yield* getController(input.instanceId, "import");
          yield* checkSharedBinding(input.instanceId, "start", auth);
          if (!auth.importProfile)
            return yield* new ProviderSetupError({
              instanceId: input.instanceId,
              operation: "import",
              detail: "This sign-in cannot be copied to another computer.",
            });
          const state = yield* auth.importProfile(
            input.profile,
            stopSessions(input.instanceId, auth.credentialBinding),
          );
          if (state.phase === "succeeded")
            yield* clearSignedOut(input.instanceId, auth.credentialBinding);
          return state;
        }),
      ),
    start: Effect.fn("ProviderAuthService.start")(function* (input, ownerSessionId) {
      return yield* credentialChanges.withPermit(
        Effect.gen(function* () {
          const auth = yield* getController(input.instanceId, "start");
          yield* checkSharedBinding(input.instanceId, "start", auth);
          const state = yield* auth.start(
            ownerSessionId,
            stopSessions(input.instanceId, auth.credentialBinding),
            input.methodId,
            input.returnUrl,
            input.callbackMode,
          );
          yield* clearSignedOutAfter(input.instanceId, auth);
          return state;
        }),
      );
    }),
    respond: Effect.fn("ProviderAuthService.respond")(function* (input, ownerSessionId) {
      const auth = yield* getController(input.instanceId, "respond");
      if (!auth.respond) {
        return yield* new ProviderSetupError({
          instanceId: input.instanceId,
          operation: "respond",
          detail: "This provider does not accept this sign-in interaction.",
        });
      }
      return yield* auth.respond(ownerSessionId, input);
    }),
    complete: Effect.fn("ProviderAuthService.complete")(function* (input, ownerSessionId) {
      const auth = yield* getController(input.instanceId, "complete");
      return yield* auth.complete(ownerSessionId, input);
    }),
    cancel: Effect.fn("ProviderAuthService.cancel")(function* (input, ownerSessionId) {
      const auth = yield* getController(input.instanceId, "cancel");
      return yield* auth.cancel(ownerSessionId, input.flowId);
    }),
    logout: Effect.fn("ProviderAuthService.logout")(function* (input) {
      return yield* credentialChanges.withPermit(
        Effect.gen(function* () {
          const auth = yield* getController(input.instanceId, "logout");
          yield* checkSharedBinding(input.instanceId, "logout", auth);
          return yield* auth.logout(stopSessions(input.instanceId, auth.credentialBinding, true));
        }),
      );
    }),
    subscribe: (input, ownerSessionId) =>
      Effect.gen(function* () {
        const changes = yield* registry.subscribeChanges;
        const initial = yield* getController(input.instanceId, "subscribe");
        return Stream.concat(
          Stream.succeed(initial),
          Stream.fromSubscription(changes).pipe(
            Stream.mapEffect(() => getController(input.instanceId, "subscribe")),
          ),
        ).pipe(
          Stream.changesWith((previous, next) => previous === next),
          Stream.switchMap((auth) => auth.subscribe(ownerSessionId)),
        );
      }).pipe(Stream.unwrap),
    tryHandlePromptCommand: Effect.fn("ProviderAuthService.tryHandlePromptCommand")(
      function* (input) {
        const instance = yield* registry.getInstance(input.instanceId);
        if (!instance?.auth?.isLogoutPrompt?.(input.text, input.hasAttachments)) {
          return false;
        }
        return yield* credentialChanges.withPermit(
          Effect.gen(function* () {
            const auth = yield* getController(input.instanceId, "logout");
            if (!auth.isLogoutPrompt?.(input.text, input.hasAttachments)) return false;
            yield* checkSharedBinding(input.instanceId, "logout", auth);
            yield* auth.logout(stopSessions(input.instanceId, auth.credentialBinding, true));
            return true;
          }),
        );
      },
    ),
  });
});

export const layer = Layer.effect(ProviderAuthService, makeProviderAuthService);
