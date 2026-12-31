import { assert, describe, it } from "@effect/vitest";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import { DEFAULT_DESKTOP_BACKEND_PORT as usualPort, findFreePort } from "./DesktopBackendPort.ts";

/** A computer whose Tailscale address holds the usual port for a server on `localPort`. */
function computer(input: { readonly localPort: number; readonly listening?: readonly number[] }) {
  const world = { heldByTailscale: true, commands: 0 };
  const listening = new Set(input.listening);
  const layer = Layer.mergeAll(
    Layer.mock(NetService.NetService)({
      canListenOnHost: (port, host) =>
        Effect.sync(
          () =>
            !listening.has(port) &&
            !(port === usualPort && host !== "127.0.0.1" && world.heldByTailscale),
        ),
      hasListenerOnHost: (port) => Effect.sync(() => listening.has(port)),
    }),
    Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) => {
        world.commands += 1;
        const { args } = command as unknown as { readonly args: ReadonlyArray<string> };
        if (args.includes("off")) world.heldByTailscale = false;
        const stdout = args.includes("status")
          ? JSON.stringify({
              Web: {
                [`desk.example.ts.net:${usualPort}`]: {
                  Handlers: { "/": { Proxy: `http://127.0.0.1:${input.localPort}` } },
                },
              },
            })
          : "";
        return Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(4194300),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.make(new TextEncoder().encode(stdout)),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        );
      }),
    ),
  );
  return { world, port: findFreePort.pipe(Effect.provide(layer)) };
}

describe("findFreePort", () => {
  it.effect("keeps the usual port after a server ended without warning", () =>
    Effect.gen(function* () {
      for (const localPort of [usualPort, usualPort + 1])
        assert.equal(yield* computer({ localPort }).port, usualPort);
    }),
  );

  it.effect("moves on when another program really has the port", () =>
    Effect.gen(function* () {
      const taken = computer({ localPort: usualPort, listening: [usualPort] });
      assert.equal(yield* taken.port, usualPort + 1);
      assert.equal(taken.world.commands, 0);
      const inUse = computer({ localPort: 8080, listening: [8080] });
      assert.equal(yield* inUse.port, usualPort + 1);
      assert.isTrue(inUse.world.heldByTailscale);
    }),
  );
});
