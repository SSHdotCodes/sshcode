// @vitest-environment jsdom
import { RegistryContext } from "@effect/atom-react";
import { expect, it } from "@effect/vitest";
import { EnvironmentRegistry, EnvironmentSupervisor } from "@t3tools/client-runtime/connection";
import {
  AuthSettingsWriteScope,
  composerSyncKey,
  EnvironmentId,
  ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import { draftFingerprint } from "@t3tools/shared/draftFingerprint";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { vi } from "vite-plus/test";

const mac = EnvironmentId.make("mac");
const sessionAtom = Atom.make<AsyncResult.AsyncResult<unknown>>(AsyncResult.initial());
const draftsAtom = Atom.make<Record<string, { text: string; attachments: [] }>>({});
const receipts = new Map<string, string>();
const written = vi.fn();
const subscribed = vi.fn();
let session: SubscriptionRef.SubscriptionRef<Option.Option<unknown>>;

vi.mock("react-native", () => ({
  AppState: { addEventListener: () => ({ remove: () => {} }) },
}));
vi.doMock("expo-sqlite/kv-store", () => ({
  default: {
    getItemSync: (key: string) => receipts.get(key) ?? null,
    setItemSync: (key: string, value: string) => receipts.set(key, value),
  },
}));
vi.mock("@t3tools/client-runtime/state/session", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: () => sessionAtom }),
}));
vi.doMock("../connection/runtime", () => {
  const provide = Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, {
    target: { environmentId: mac },
    session,
  } as never);
  return {
    connectionAtomRuntime: Atom.runtime(
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
        run: (_id: string, effect: Effect.Effect<unknown>) => provide(effect),
        followStream: (_id: string, stream: Stream.Stream<unknown>) =>
          Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, {
            target: { environmentId: mac },
            session,
          } as never),
      } as never),
    ),
  };
});
vi.doMock("./server", () => ({
  // The configuration saved by the last run.
  serverEnvironment: { configValueAtom: () => Atom.make({ composerDraftSync: true }) },
}));
vi.doMock("./workspace", () => ({
  useWorkspaceEnvironments: () => [{ environmentId: mac }],
}));
vi.doMock("./use-composer-drafts", async () => {
  const { appAtomRegistry } = await import("./atom-registry");
  return {
    composerDraftsAtom: draftsAtom,
    isNewTaskDraftKey: () => false,
    newTaskDraftKey: (id: string) => `new:${id}`,
    waitForComposerDraftsLoaded: () => Promise.resolve(),
    applySyncedDraftText: (key: string, text: string) =>
      appAtomRegistry.set(draftsAtom, text ? { [key]: { text, attachments: [] } } : {}),
  };
});

it.live("does not bring back a draft sent before the phone reconnected after a cold start", () =>
  Effect.gen(function* () {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    session = yield* SubscriptionRef.make<Option.Option<unknown>>(Option.none());
    const { appAtomRegistry } = yield* Effect.promise(() => import("./atom-registry"));
    const { DraftSyncCoordinator } = yield* Effect.promise(() => import("./DraftSyncCoordinator"));
    receipts.set(
      "sshcode:draft-receipts:v1:mac",
      JSON.stringify({
        [composerSyncKey(ThreadId.make("chat"))]: {
          base: draftFingerprint("ship it"),
          cleared: false,
        },
      }),
    );
    appAtomRegistry.mount(draftsAtom);
    appAtomRegistry.mount(sessionAtom);
    appAtomRegistry.set(draftsAtom, { "mac:chat": { text: "ship it", attachments: [] } });
    const root = createRoot(document.createElement("div"));
    yield* Effect.promise(() =>
      act(async () =>
        root.render(
          <RegistryContext.Provider value={appAtomRegistry}>
            <DraftSyncCoordinator />
          </RegistryContext.Provider>,
        ),
      ),
    );

    // Sent into the outbox while still offline, which empties the composer.
    appAtomRegistry.set(draftsAtom, {});
    expect(subscribed).not.toHaveBeenCalled();

    yield* SubscriptionRef.set(
      session,
      Option.some({
        client: {
          [WS_METHODS.draftsSubscribe]: () => {
            subscribed();
            return Stream.concat(
              Stream.make({ type: "snapshot", drafts: [{ target: "chat", text: "ship it" }] }),
              Stream.never,
            );
          },
          [WS_METHODS.draftsWrite]: (input: unknown) =>
            Effect.sync(() => {
              written(input);
              return true;
            }),
        },
      }),
    );
    yield* Effect.promise(() =>
      act(async () =>
        appAtomRegistry.set(
          sessionAtom,
          AsyncResult.success({
            authenticated: true,
            scopes: [AuthSettingsWriteScope],
            permissions: [AuthSettingsWriteScope],
          }),
        ),
      ),
    );
    yield* Effect.promise(() =>
      vi.waitFor(() => {
        expect(subscribed).toHaveBeenCalledOnce();
        expect(appAtomRegistry.get(draftsAtom)).toEqual({});
        expect(written).toHaveBeenCalledExactlyOnceWith({
          target: "chat",
          text: "",
          base: draftFingerprint("ship it"),
        });
      }),
    );
    yield* Effect.promise(() => act(async () => root.unmount()));
    vi.unstubAllGlobals();
  }),
);
