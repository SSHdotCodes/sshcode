import { assert, it } from "@effect/vitest";
import * as CodexClient from "effect-codex-app-server/client";
import * as CodexReplay from "effect-codex-app-server/replay";
import * as Effect from "effect/Effect";

import { codexTurnBefore, revertCodexThread } from "./CodexThreadRevert.ts";

const page = (
  id: number,
  cursor: string | null,
  limit: number,
  turns: string[],
  nextCursor: string | null,
) => [
  {
    type: "expect_outbound" as const,
    frame: {
      id,
      method: "thread/turns/list",
      params: {
        threadId: "thread",
        cursor,
        limit,
        sortDirection: "desc",
        itemsView: "summary",
      },
    },
  },
  {
    type: "emit_inbound" as const,
    frame: {
      id,
      result: {
        data: turns.map((id) => ({ id, items: [], status: "completed", error: null })),
        nextCursor,
      },
    },
  },
];

it.effect("finds the revert boundary across pages of newest-first turns", () =>
  Effect.gen(function* () {
    const client = yield* CodexClient.CodexAppServerClient;
    const result = yield* revertCodexThread(client, "thread", 3).pipe(Effect.flip);
    // The final request reaches the server with the third-newest turn, not a turn on the first page.
    assert.equal(result.message, "boundary reached");
  }).pipe(
    Effect.provide(
      CodexReplay.layerReplay({
        provider: "codex",
        protocol: "codex.app-server",
        version: "test",
        scenario: "revert-pages",
        entries: [
          ...page(1, null, 3, ["newest", "middle"], "older"),
          ...page(2, "older", 1, ["boundary"], null),
          {
            type: "expect_outbound",
            frame: {
              id: 3,
              method: "thread/revert",
              params: { threadId: "thread", beforeTurnId: "boundary" },
            },
          },
          {
            type: "emit_inbound",
            frame: { id: 3, error: { code: -32603, message: "boundary reached" } },
          },
        ],
      }),
    ),
    Effect.scoped,
  ),
);

it.effect("rejects repeated cursors instead of looping or reverting incomplete history", () =>
  Effect.gen(function* () {
    const client = yield* CodexClient.CodexAppServerClient;
    const result = yield* revertCodexThread(client, "thread", 3).pipe(Effect.flip);
    assert.equal(result.message, "Thread history pagination repeated a cursor.");
  }).pipe(
    Effect.provide(
      CodexReplay.layerReplay({
        provider: "codex",
        protocol: "codex.app-server",
        version: "test",
        scenario: "revert-loop",
        entries: [...page(1, null, 3, ["newest"], "again"), ...page(2, "again", 2, [], "again")],
      }),
    ),
    Effect.scoped,
  ),
);

it.effect.each(["missing turn", "repeated cursor"] as const)(
  "refuses to discard imported history when the fork point is unknown (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const client = yield* CodexClient.CodexAppServerClient;
      const error = yield* codexTurnBefore(client, "thread", "first-local").pipe(Effect.flip);
      assert.equal(
        error.message,
        scenario === "missing turn"
          ? "Turn first-local is missing from Codex thread thread."
          : "Thread history pagination repeated a cursor.",
      );
    }).pipe(
      Effect.provide(
        CodexReplay.layerReplay({
          provider: "codex",
          protocol: "codex.app-server",
          version: "test",
          scenario,
          entries:
            scenario === "missing turn"
              ? page(1, null, 100, ["newest", "imported"], null)
              : [
                  ...page(1, null, 100, ["first-local"], "older"),
                  ...page(2, "older", 100, [], "older"),
                ],
        }),
      ),
      Effect.scoped,
    ),
);

it.effect.each(["missing anchor", "gap before removed"] as const)(
  "uses the retained turn to delimit a rollback (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const client = yield* CodexClient.CodexAppServerClient;
      const error = yield* revertCodexThread(client, "thread", 100, {
        firstRemoved: "removed",
        removedIds: new Set(["removed"]),
        lastRetained: "keep",
      }).pipe(Effect.flip);
      assert.equal(
        error.message,
        scenario === "missing anchor"
          ? "Retained turn keep is missing from Codex thread thread."
          : "gap boundary reached",
      );
    }).pipe(
      Effect.provide(
        CodexReplay.layerReplay({
          provider: "codex",
          protocol: "codex.app-server",
          version: "test",
          scenario,
          entries:
            scenario === "missing anchor"
              ? page(1, null, 100, ["untracked"], null)
              : [
                  ...page(1, null, 100, ["removed"], "older"),
                  ...page(2, "older", 100, ["between", "keep", "imported"], null),
                  {
                    type: "expect_outbound",
                    frame: {
                      id: 3,
                      method: "thread/revert",
                      params: { threadId: "thread", beforeTurnId: "between" },
                    },
                  },
                  {
                    type: "emit_inbound",
                    frame: { id: 3, error: { code: -32603, message: "gap boundary reached" } },
                  },
                ],
        }),
      ),
      Effect.scoped,
    ),
);
