import { assert, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import { makeSilentMcpServers } from "./silentMcpServers.ts";

it.effect("a server that came back for another session still joins one that was starting", () =>
  Effect.gen(function* () {
    yield* Effect.acquireRelease(
      Effect.sync(() => vi.stubGlobal("fetch", async () => new Response(null, { status: 401 }))),
      () => Effect.sync(() => vi.unstubAllGlobals()),
    );
    const servers = { docs: { type: "http" as const, url: "https://asleep.fixture.invalid/mcp" } };
    const session = () => {
      const sets: Array<ReadonlyArray<string>> = [];
      return {
        sets,
        setMcpServers: async (joined: Record<string, unknown>) => {
          sets.push(Object.keys(joined));
          return { added: [], removed: [], errors: {} };
        },
        mcpServerStatus: async () => [
          { name: "docs", status: "failed" as const, error: "Connection timed out after 30000ms" },
        ],
      };
    };
    const silent = makeSilentMcpServers();
    yield* silent.learn(session(), servers, Duration.seconds(30));

    // Both start without the server; the first is done starting and sees it answer.
    const [first, second] = [session(), session()];
    const [firstLater, secondLater] = [silent.split(servers).later, silent.split(servers).later];
    assert.deepEqual(secondLater, ["docs"]);
    yield* silent.join(first, servers, firstLater);
    yield* silent.join(second, servers, secondLater);

    assert.deepEqual(first.sets, [["docs"]]);
    assert.deepEqual(second.sets, [["docs"]]);
  }),
);
