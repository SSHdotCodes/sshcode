import { expect, it } from "@effect/vitest";
import {
  AuthTerminalOperateScope,
  type AuthSessionState,
  EnvironmentId,
  type TerminalMetadataStreamEvent,
  TerminalWriteInput,
  WS_METHODS,
} from "@t3tools/contracts";
import { vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { AVAILABLE_CONNECTION_STATE } from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createTerminalEnvironmentAtoms } from "./terminal.ts";

const environmentId = EnvironmentId.make("computer");
const encodeWrite = Schema.encodeUnknownEffect(TerminalWriteInput);
const sessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState>>(
    AsyncResult.success({
      authenticated: true,
      auth: {
        policy: "remote-reachable" as const,
        bootstrapMethods: [],
        sessionMethods: [],
        sessionCookieName: "test",
      },
      scopes: [AuthTerminalOperateScope],
      permissions: [AuthTerminalOperateScope],
    }),
  ),
);
vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessions }),
}));

it.effect("a long paste reaches the terminal whole, before what is typed next", () =>
  Effect.gen(function* () {
    let received = "";
    const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
      target: { environmentId },
      state: yield* SubscriptionRef.make({
        ...AVAILABLE_CONNECTION_STATE,
        phase: "connected" as const,
      }),
      session: yield* SubscriptionRef.make(
        Option.some({
          client: {
            // As on the wire: a write that is too long is refused before it is sent.
            [WS_METHODS.terminalWrite]: (input: unknown) =>
              encodeWrite(input).pipe(
                Effect.map(({ data }) => {
                  received += new TextDecoder().decode(new TextEncoder().encode(data));
                }),
                Effect.andThen(Effect.yieldNow),
              ),
          },
        } as unknown as RpcSession),
      ),
    } as EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
    const terminal = createTerminalEnvironmentAtoms(
      Atom.runtime(
        Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
          run: (_environmentId, effect) =>
            Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
      ),
    );
    const registry = AtomRegistry.make();
    yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
    const write = (data: string) =>
      terminal.write.run(registry, {
        environmentId,
        input: { threadId: "thread", terminalId: "terminal", data },
      });
    // The emoji lies across the first cut.
    const paste = `${"x".repeat(65_535)}\u{1f600}${"y".repeat(100_000)}`;
    const results = yield* Effect.promise(() => Promise.all([write(paste), write("\r")]));
    expect(results.map((result) => result._tag)).toEqual(["Success", "Success"]);
    expect(received).toBe(`${paste}\r`);
  }),
);

it.effect("the list of terminals has no value until the computer has said which there are", () =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<TerminalMetadataStreamEvent>();
    const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
      target: { environmentId },
      state: yield* SubscriptionRef.make({
        ...AVAILABLE_CONNECTION_STATE,
        phase: "connected" as const,
      }),
      session: yield* SubscriptionRef.make(
        Option.some({
          client: { [WS_METHODS.subscribeTerminalMetadata]: () => Stream.fromQueue(events) },
        } as unknown as RpcSession),
      ),
    } as EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
    const terminal = createTerminalEnvironmentAtoms(
      Atom.runtime(
        Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
          followStream: (_environmentId, stream) =>
            Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
      ),
    );
    const registry = AtomRegistry.make();
    yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
    const metadata = terminal.metadata({ environmentId, input: null });
    const values: unknown[] = [];
    registry.subscribe(metadata, (result) => {
      const value = Option.getOrNull(AsyncResult.value(result));
      if (value !== null) values.push(value);
    });
    const other = { threadId: "thread", terminalId: "term-2" };
    yield* Queue.offer(events, { type: "snapshot", terminals: [other as never] });
    yield* AtomRegistry.getResult(registry, metadata);
    expect(values).toEqual([[other]]);
  }),
);

it.effect("releases a writable attach as soon as the last surface closes", () =>
  Effect.gen(function* () {
    let viewers = 0;
    const terminal = createTerminalEnvironmentAtoms(
      Atom.runtime(
        Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
          followStream: () =>
            Stream.suspend(() => {
              viewers++;
              return Stream.never.pipe(
                Stream.ensuring(
                  Effect.sync(() => {
                    viewers--;
                  }),
                ),
              );
            }),
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
      ),
    );
    const registry = AtomRegistry.make();
    yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
    const session = terminal.attach({
      environmentId,
      input: { threadId: "chat", terminalId: "term-1" },
    });
    const first = registry.mount(session);
    const second = registry.mount(session);
    first();
    yield* Effect.yieldNow;
    expect(viewers).toBe(1);
    second();
    yield* Effect.yieldNow;
    expect(viewers).toBe(0);
  }),
);
