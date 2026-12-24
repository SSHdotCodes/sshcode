import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  type AuthSessionState,
  type OrchestrationV2ShellSnapshot,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry, AsyncResult } from "effect/reactivity";
import { vi } from "vite-plus/test";

import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createThreadEnvironmentAtoms } from "./threadCommands.ts";

const sessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState, string>>(AsyncResult.initial()),
);
vi.mock("./session.ts", async (original) => ({
  ...(await original<typeof import("./session.ts")>()),
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessions }),
}));

const environmentId = EnvironmentId.make("remote");
const threadId = ThreadId.make("thread");
const visitedAt = "2026-09-12T11:00:00.000Z";
const session = (scopes: NonNullable<AuthSessionState["permissions"]>) =>
  AsyncResult.success<AuthSessionState>({
    authenticated: true,
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: [],
      sessionMethods: [],
      sessionCookieName: "test",
    },
    scopes,
    permissions: scopes,
  });

const setup = Effect.gen(function* () {
  const sent: string[] = [];
  const supervisor = {
    target: { environmentId },
    session: yield* SubscriptionRef.make(
      Option.some({
        initialConfig: Effect.succeed({ environment: { capabilities: {} } }),
        client: {
          [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: { readonly type: string }) =>
            Effect.sync(() => {
              sent.push(command.type);
              return { sequence: 2 };
            }),
        },
      } as unknown as RpcSession),
    ),
  } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"];
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
        run: (_environmentId, effect) =>
          Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
      Layer.succeed(
        Crypto.Crypto,
        Crypto.make({
          randomBytes: (size) => new Uint8Array(size),
          digest: (_algorithm, data) => Effect.succeed(data),
        }),
      ),
    ),
  );
  const snapshot = {
    snapshotSequence: 1,
    threads: [{ id: threadId, lastVisitedAt: null }],
  } as unknown as OrchestrationV2ShellSnapshot;
  const snapshotAtom = Atom.family((_id: EnvironmentId) =>
    Atom.make<OrchestrationV2ShellSnapshot | null>(snapshot),
  );
  const commands = createThreadEnvironmentAtoms(runtime, snapshotAtom);
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  registry.mount(sessions(environmentId));
  const shown: Array<string | null> = [];
  const visible = commands.snapshotAtom(environmentId);
  registry.mount(visible);
  registry.subscribe(visible, (value) => {
    const at = value?.threads[0]?.lastVisitedAt;
    shown.push(at ? DateTime.formatIso(at) : null);
  });
  const visit = () =>
    Effect.promise(() =>
      commands.visit.run(registry, { environmentId, input: { threadId, visitedAt } }),
    );
  return { registry, sent, shown, visit };
});

describe("read marks and permissions", () => {
  // A read-only viewer's mark is refused. Showing it as read and taking that back flips the chat
  // between read and unread, and the screen tries again every ten seconds.
  it.effect("neither sends nor shows a read mark this connection may not make", () =>
    Effect.gen(function* () {
      const { registry, sent, shown, visit } = yield* setup;
      registry.set(sessions(environmentId), session([AuthOrchestrationReadScope]));
      const result = yield* visit();
      expect(sent).toEqual([]);
      expect(shown).toEqual([]);
      expect(result._tag === "Failure" && Cause.squash(result.cause)).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
      });
      registry.set(
        sessions(environmentId),
        session([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]),
      );
      expect((yield* visit())._tag).toBe("Success");
      expect(sent).toEqual(["thread.visit"]);
      expect(shown[0]).toBe(visitedAt);
    }).pipe(Effect.scoped),
  );

  it.effect("still sends it while the permissions are not known", () =>
    Effect.gen(function* () {
      const { registry, sent, visit } = yield* setup;
      yield* visit();
      registry.set(sessions(environmentId), AsyncResult.fail("network"));
      yield* visit();
      expect(sent).toEqual(["thread.visit", "thread.visit"]);
    }).pipe(Effect.scoped),
  );
});
