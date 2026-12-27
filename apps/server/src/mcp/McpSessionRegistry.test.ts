import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";
import { TestClock } from "effect/testing";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";

const environmentId = EnvironmentId.make("environment-1");
const makeFakeHttpServer = (hostname: string, port = 43123) =>
  HttpServer.HttpServer.of({
    address: NetAddress.inetAddressFromIpStringUnsafe(hostname, port),
    serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
  });
const fakeHttpServer = makeFakeHttpServer("127.0.0.1");
const fakeEnvironment = ServerEnvironment.ServerEnvironment.of({
  getEnvironmentId: Effect.succeed(environmentId),
  getDescriptor: Effect.die("unused"),
});

const makeRegistry = (httpServer = fakeHttpServer) =>
  McpSessionRegistry.__testing
    .make()
    .pipe(
      Effect.provideService(HttpServer.HttpServer, httpServer),
      Effect.provideService(ServerEnvironment.ServerEnvironment, fakeEnvironment),
      Effect.provide(NodeServices.layer),
    );

it.effect("stores only a token hash, resolves the bearer token, and revokes by thread", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry();
    const threadId = ThreadId.make("thread-1");
    const issued = yield* registry.issue({
      threadId,
      providerInstanceId: ProviderInstanceId.make("codex"),
      capabilities: new Set(["preview"]),
    });
    expect(issued.config.endpoint).toBe("http://127.0.0.1:43123/mcp");
    const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");
    expect(token.length).toBeGreaterThan(20);

    const resolved = yield* registry.resolve(token);
    expect(resolved?.thread.threadId).toBe(threadId);
    expect(resolved?.capabilities).toEqual(
      new Set(["preview", "orchestration", "worktree", "pull-requests"]),
    );

    yield* registry.revokeThread(threadId);
    expect(yield* registry.resolve(token)).toBeUndefined();
  }),
);

it.effect("always grants pull-requests and gates browser and device access independently", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry();
    const withPreview = yield* registry.issue({
      threadId: ThreadId.make("thread-preview"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      capabilities: new Set(["preview"]),
    });
    const withoutPreview = yield* registry.issue({
      threadId: ThreadId.make("thread-no-preview"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      capabilities: new Set(),
    });
    const withDevice = yield* registry.issue({
      threadId: ThreadId.make("thread-device"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      capabilities: new Set(["device"]),
    });
    const capabilitiesOf = (issued: typeof withPreview) =>
      registry
        .resolve(issued.config.authorizationHeader.replace(/^Bearer\s+/, ""))
        .pipe(Effect.map((scope) => [...(scope?.capabilities ?? [])].sort()));

    expect(yield* capabilitiesOf(withPreview)).toEqual([
      "orchestration",
      "preview",
      "pull-requests",
      "worktree",
    ]);
    expect(yield* capabilitiesOf(withoutPreview)).toEqual([
      "orchestration",
      "pull-requests",
      "worktree",
    ]);
    expect(yield* capabilitiesOf(withDevice)).toEqual([
      "device",
      "orchestration",
      "pull-requests",
      "worktree",
    ]);
  }),
);

it.effect("builds MCP endpoints from the bound server host", () =>
  Effect.gen(function* () {
    const cases = [
      ["100.64.0.40", "http://100.64.0.40:43123/mcp"],
      ["0.0.0.0", "http://127.0.0.1:43123/mcp"],
      ["::", "http://127.0.0.1:43123/mcp"],
      ["::1", "http://[::1]:43123/mcp"],
      ["127.0.0.1", "http://127.0.0.1:43123/mcp"],
    ] as const;

    for (const [hostname, expectedEndpoint] of cases) {
      const registry = yield* makeRegistry(makeFakeHttpServer(hostname));
      const issued = yield* registry.issue({
        threadId: ThreadId.make(`thread-${hostname}`),
        providerInstanceId: ProviderInstanceId.make("codex"),
        capabilities: new Set(["preview"]),
      });
      expect(issued.config.endpoint).toBe(expectedEndpoint);
    }
  }),
);

const issueFor = (registry: Effect.Success<ReturnType<typeof makeRegistry>>, name: string) =>
  registry
    .issue({ threadId: ThreadId.make(name), providerInstanceId: ProviderInstanceId.make("claude") })
    .pipe(
      Effect.map(({ config }) => ({
        id: config.providerSessionId,
        token: config.authorizationHeader.replace(/^Bearer\s+/, ""),
      })),
    );

it.effect("keeps a credential for as long as its session, whatever the clock does", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry();
    yield* registry.askWhetherHeld(() => true);
    const quiet = yield* issueFor(registry, "thread-quiet");
    const other = yield* issueFor(registry, "thread-other");

    // A laptop asleep for three days, a year of uptime, and a clock set back to the start.
    for (const time of ["3 days", "365 days", "0 millis"] as const) {
      yield* TestClock.setTime(Duration.toMillis(time));
      expect((yield* registry.resolve(quiet.token))?.thread.threadId).toBe("thread-quiet");
    }

    // A session that still uses it keeps it. Without one it ends at once, and alone.
    expect(yield* registry.revokeProviderSession(quiet.id, () => true)).toBe(false);
    expect(yield* registry.resolve(quiet.token)).toBeDefined();
    expect(yield* registry.revokeProviderSession(quiet.id, () => false)).toBe(true);
    expect(yield* registry.resolve(quiet.token)).toBeUndefined();
    expect(yield* registry.resolve(other.token)).toBeDefined();
  }),
);

it.effect("asks for a session only about a credential nobody used for a day", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry();
    const asked: Array<readonly [string, string]> = [];
    let held: ReadonlySet<string> = new Set();
    const ask = registry.askWhetherHeld((threadId, id) => {
      asked.push([threadId, id]);
      return held.has(id);
    });
    const day = Duration.toMillis("1 day");
    const start = 30 * day;
    yield* TestClock.setTime(start);

    // Before anybody can answer, the answer is no.
    const early = yield* issueFor(registry, "thread-early");
    yield* TestClock.setTime(start + day);
    expect(yield* registry.resolve(early.token)).toBeUndefined();
    yield* ask;

    for (const away of [3 * day, -3 * day]) {
      yield* TestClock.setTime(start);
      const kept = yield* issueFor(registry, "thread-kept");
      const forgotten = yield* issueFor(registry, "thread-forgotten");
      held = new Set([kept.id]);
      asked.length = 0;
      yield* TestClock.setTime(start + away);
      expect(yield* registry.resolve(kept.token)).toBeDefined();
      expect(yield* registry.resolve(forgotten.token)).toBeUndefined();
      expect(asked).toEqual([
        ["thread-kept", kept.id],
        ["thread-forgotten", forgotten.id],
      ]);

      // The refused one is gone for good. The other one counts as used, so nobody is asked.
      held = new Set([kept.id, forgotten.id]);
      expect(yield* registry.resolve(forgotten.token)).toBeUndefined();
      held = new Set();
      expect(yield* registry.resolve(kept.token)).toBeDefined();
      expect(asked).toHaveLength(2);
    }

    // One in use is not asked about, however long that goes on.
    const busy = yield* issueFor(registry, "thread-busy");
    asked.length = 0;
    for (let hours = 0; hours < 72; hours += 23) {
      yield* TestClock.adjust("23 hours");
      expect(yield* registry.resolve(busy.token)).toBeDefined();
    }
    expect(asked).toEqual([]);
  }),
);

it.effect("binds and clears active runId per credential without clearing a newer run", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry();
    const threadId = ThreadId.make("thread-run-bind");
    const run1 = RunId.make("run-1");
    const run2 = RunId.make("run-2");
    const issued = yield* registry.issue({
      threadId,
      providerInstanceId: ProviderInstanceId.make("codex"),
    });
    const sessionId = issued.config.providerSessionId;

    expect(yield* registry.activeRunForProviderSession!(sessionId)).toBeUndefined();

    yield* registry.bindRun!(threadId, run1);
    expect(yield* registry.activeRunForProviderSession!(sessionId)).toBe(run1);

    // Replacing with a newer run and then running the stale run's cleanup leaves the newer run bound.
    yield* registry.bindRun!(threadId, run2);
    yield* registry.clearRun!(threadId, run1);
    expect(yield* registry.activeRunForProviderSession!(sessionId)).toBe(run2);

    // Clearing the active run unbinds it.
    yield* registry.clearRun!(threadId, run2);
    expect(yield* registry.activeRunForProviderSession!(sessionId)).toBeUndefined();

    // Revoked credentials report no bound run.
    yield* registry.bindRun!(threadId, run2);
    yield* registry.revokeThread(threadId);
    expect(yield* registry.activeRunForProviderSession!(sessionId)).toBeUndefined();
  }),
);

it.effect("keeps one scope object across resolves while a run is bound", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry();
    const threadId = ThreadId.make("thread-scope-identity");
    const issued = yield* registry.issue({
      threadId,
      providerInstanceId: ProviderInstanceId.make("codex"),
    });
    const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");

    const unboundA = yield* registry.resolve(token);
    const unboundB = yield* registry.resolve(token);
    expect(unboundA).toBe(unboundB);

    yield* registry.bindRun!(threadId, RunId.make("run-1"));
    const boundA = yield* registry.resolve(token);
    const boundB = yield* registry.resolve(token);
    expect(boundA).toBe(boundB);
    expect(boundA).toBe(unboundA);
  }),
);
