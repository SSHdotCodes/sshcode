// @effect-diagnostics nodeBuiltinImport:off
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId, ProviderSessionId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { CursorDriver } from "./driver.ts";
import * as CursorAgentSdk from "./CursorAgentSdk.ts";
import * as CursorSdk from "./CursorSdk.ts";
import * as CursorKeychain from "./CursorKeychain.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { cursorSdk } from "./sdk.ts";

const layerTest = TestProviderHost.layer({ runBackgroundWork: false }).pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(CursorSdk.layer),
  Layer.provideMerge(
    Layer.mock(CursorAgentSdk.CursorAgentSdkRunner)({
      open: () => Effect.die("Maintenance resolution must not open a Cursor session"),
    }),
  ),
  Layer.provideMerge(
    Layer.succeed(CursorKeychain.CursorKeychain, {
      accessToken: Effect.die("The driver test must not read the Keychain"),
    }),
  ),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Disabled Cursor must not make an HTTP request")),
    ),
  ),
);

const { Cursor } = cursorSdk();

it.layer(layerTest)("CursorDriver", (it) => {
  it.effect(
    "persists browser credentials, uses them for chat, and closes the SDK session on logout",
    () =>
      Effect.gen(function* () {
        const login = vi.spyOn(Cursor.auth, "login").mockImplementation(async (options) => {
          options?.onLoginUrl?.("https://cursor.com/loginDeepControl?challenge=test-only");
          await options?.store?.save({
            version: 1,
            backendUrl: "https://api2.cursor.sh",
            apiKey: "instance-browser-key",
            createdAtMs: 0,
            apiKeyExpiresAtMs: 4_000_000_000_000,
            email: "cursor@example.com",
          });
          return { apiKey: "instance-browser-key", apiKeyExpiresAtMs: 4_000_000_000_000 };
        });
        const me = vi.spyOn(Cursor, "me").mockResolvedValue({
          apiKeyName: "SSHCode",
          createdAt: "2026-01-01T00:00:00.000Z",
          userEmail: "cursor@example.com",
        });
        const models = vi
          .spyOn(Cursor.models, "list")
          .mockResolvedValue([{ id: "auto", displayName: "Auto" }]);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            login.mockRestore();
            me.mockRestore();
            models.mockRestore();
          }),
        );
        const input = {
          instanceId: ProviderInstanceId.make("cursor-browser-persisted"),
          displayName: "Personal Cursor",
          enabled: true,
          environment: [
            { name: "CURSOR_API_KEY", value: "", sensitive: true },
            { name: "CURSOR_AUTH_TOKEN", value: "", sensitive: true },
          ],
          config: CursorDriver.defaultConfig(),
        };
        const openedKeys: Array<string | undefined> = [];
        let closed = 0;
        const instance = yield* CursorDriver.create(input).pipe(
          Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
            assertComplete: Effect.void,
            open: (request) =>
              Effect.sync(() => {
                openedKeys.push(request.options.apiKey);
                return {
                  agentId: "browser-auth-agent",
                  listMessages: Effect.succeed([]),
                  send: () => Effect.die("This test only opens a session"),
                  close: Effect.sync(() => {
                    closed += 1;
                  }),
                };
              }),
          }),
        );
        expect((yield* instance.snapshot.refresh).auth.status).toBe("unauthenticated");
        yield* instance.auth!.start("client");
        yield* instance.auth!.subscribe("client").pipe(
          Stream.filter((state) => state.phase === "succeeded"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(me).toHaveBeenCalledWith({ apiKey: "instance-browser-key" });
        expect(yield* instance.snapshot.getSnapshot).toMatchObject({
          status: "ready",
          auth: {
            status: "authenticated",
            type: "browser",
            canLogout: true,
            email: "cursor@example.com",
          },
          setup: { canAuthenticate: true, canInstall: false },
        });
        const threadId = ThreadId.make("cursor-browser-thread");
        const modelSelection = { instanceId: input.instanceId, model: "auto" };
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const runtime = yield* instance.orchestrationAdapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("cursor-browser-session"),
          modelSelection,
          runtimePolicy,
        });
        yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
        expect(openedKeys).toEqual(["instance-browser-key"]);
        expect(closed).toBe(0);
        const recreated = yield* CursorDriver.create(input);
        expect((yield* recreated.snapshot.refresh).auth.status).toBe("authenticated");
        yield* instance.auth!.logout(Effect.void);
        expect(closed).toBe(1);
        expect((yield* instance.snapshot.getSnapshot).auth.status).toBe("unauthenticated");
        expect((yield* recreated.snapshot.refresh).auth.status).toBe("unauthenticated");
        expect(
          (yield* Effect.exit(runtime.ensureThread({ threadId, modelSelection, runtimePolicy })))
            ._tag,
        ).toBe("Failure");
        expect(openedKeys).toEqual(["instance-browser-key"]);
        expect(closed).toBe(1);
      }).pipe(Effect.scoped),
  );

  it.effect("does not judge a new sign-in or a sign-out by a check of the earlier key", () =>
    Effect.gen(function* () {
      const profile = (email: string) => ({
        apiKeyName: "SSHCode",
        createdAt: "2026-01-01T00:00:00.000Z",
        userEmail: email,
      });
      let nextKey = "first-key";
      const login = vi.spyOn(Cursor.auth, "login").mockImplementation(async (options) => {
        const credentials = { apiKey: nextKey, apiKeyExpiresAtMs: 4_000_000_000_000 };
        await options?.store?.save({
          version: 1,
          backendUrl: "https://api2.cursor.sh",
          createdAtMs: 0,
          ...credentials,
        });
        return credentials;
      });
      // While held, Cursor answers for the first key only when the test says so.
      let held: { started: () => void; answer: Promise<void> } | undefined;
      const me = vi.spyOn(Cursor, "me").mockImplementation(async (options) => {
        if (options?.apiKey !== "first-key") return profile("second@example.com");
        const hold = held;
        if (hold) {
          hold.started();
          await hold.answer;
        }
        return profile("first@example.com");
      });
      const models = vi
        .spyOn(Cursor.models, "list")
        .mockResolvedValue([{ id: "auto", displayName: "Auto" }]);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          login.mockRestore();
          me.mockRestore();
          models.mockRestore();
        }),
      );
      const instance = yield* CursorDriver.create({
        instanceId: ProviderInstanceId.make("cursor-overlapping-check"),
        displayName: "Personal Cursor",
        enabled: true,
        environment: [
          { name: "CURSOR_API_KEY", value: "", sensitive: true },
          { name: "CURSOR_AUTH_TOKEN", value: "", sensitive: true },
        ],
        config: CursorDriver.defaultConfig(),
      });
      const signIn = Effect.gen(function* () {
        const { flowId } = yield* instance.auth!.start("client");
        return yield* instance.auth!.subscribe("client").pipe(
          Stream.filter(
            (state) =>
              state.flowId === flowId && (state.phase === "succeeded" || state.phase === "failed"),
          ),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
      });
      /** Runs `change` while a check with the first key still waits for Cursor's answer. */
      const duringCheckOfFirstKey = <A, E>(change: Effect.Effect<A, E>) =>
        Effect.gen(function* () {
          const started = Promise.withResolvers<void>();
          const answer = Promise.withResolvers<void>();
          held = { started: started.resolve, answer: answer.promise };
          const check = yield* instance.snapshot.refresh.pipe(Effect.forkChild);
          yield* Effect.promise(() => started.promise);
          const changing = yield* change.pipe(Effect.forkChild);
          // The new state is saved before the change asks for its own check.
          yield* Effect.promise(() => new Promise((resolve) => setImmediate(resolve))).pipe(
            Effect.repeat({ times: 50 }),
          );
          held = undefined;
          answer.resolve();
          const result = yield* Fiber.join(changing);
          yield* Fiber.join(check);
          return result;
        });

      expect((yield* signIn).phase).toBe("succeeded");
      nextKey = "second-key";
      expect((yield* duringCheckOfFirstKey(signIn)).phase).toBe("succeeded");
      expect((yield* instance.snapshot.getSnapshot).auth.email).toBe("second@example.com");

      nextKey = "first-key";
      expect((yield* signIn).phase).toBe("succeeded");
      yield* duringCheckOfFirstKey(instance.auth!.logout(Effect.void));
      expect((yield* instance.snapshot.getSnapshot).auth.status).toBe("unauthenticated");
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the bundled SDK manual-only without probing or updating cursor-agent", () =>
    Effect.gen(function* () {
      const instance = yield* CursorDriver.create({
        instanceId: ProviderInstanceId.make("cursor-sdk"),
        displayName: "Cursor test",
        enabled: false,
        // Not this machine's PATH: an installed cursor-agent there gets a version check.
        environment: [{ name: "PATH", value: "/cursor-driver-test-no-agent", sensitive: false }],
        config: CursorDriver.defaultConfig(),
      });
      expect((yield* instance.snapshot.resolveMaintenance()).update).toBeNull();
      expect((yield* instance.snapshot.refresh).status).toBe("disabled");
    }).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() => Effect.die("SDK maintenance must not spawn a process")),
      ),
      Effect.scoped,
    ),
  );
});
