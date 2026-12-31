import { ThreadId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import { keptCommandChat } from "./KeptCommandChat.ts";

const shell = (
  id: string,
  parent: string | null,
  relationship: "subagent" | "fork" = "subagent",
) => ({
  id: ThreadId.make(id),
  deletedAt: null as string | null,
  threadLink: null,
  threadLinks: [] as Array<{ id: string; memberIds: string[] }>,
  lineage: {
    parentThreadId: parent === null ? null : ThreadId.make(parent),
    relationshipToParent: parent === null ? null : relationship,
    rootThreadId: ThreadId.make("lead"),
  },
});

/** The server's chats as they are at each ask; the test changes them in place. */
const world = () => {
  const w = {
    shells: [shell("lead", null), shell("sub", "lead"), shell("fork", "lead", "fork")],
    readsFail: false,
  };
  const layer = Layer.mock(Threads.ThreadManagementService)({
    getThreadShell: (id: ThreadId) =>
      Effect.suspend(() =>
        w.readsFail
          ? Effect.fail("unreadable")
          : Effect.succeed(w.shells.find((s) => s.id === id) ?? null),
      ) as never,
    mayHaveThreadLink: () => Effect.sync(() => w.shells.some((s) => s.threadLinks.length > 0)),
  });
  return { w, ask: (id: string) => keptCommandChat(ThreadId.make(id)).pipe(Effect.provide(layer)) };
};

it.effect("a command that went on alone ends once its chat or a lead is linked or deleted", () =>
  Effect.gen(function* () {
    const { w, ask } = world();
    expect(yield* ask("lead")).toBe("private");
    expect(yield* ask("sub")).toBe("private");
    // Linked to another chat.
    w.shells[0]!.threadLinks.push({ id: "link", memberIds: ["lead", "peer"] });
    expect(yield* ask("sub")).toBe("ended");
    // A link binds subagents only: a fork of a linked chat is a chat of its own.
    expect(yield* ask("fork")).toBe("private");
    w.shells[0]!.threadLinks.length = 0;
    // Deleted.
    w.shells[1]!.deletedAt = "2026-12-28T06:00:00.000Z";
    expect(yield* ask("sub")).toBe("ended");
  }),
);

it.effect("a server that cannot tell gives no answer, so a restart ends no command", () =>
  Effect.gen(function* () {
    const { w, ask } = world();
    w.readsFail = true;
    expect(yield* ask("lead")).toBe("unknown");
    w.readsFail = false;
    // A chat this server does not have: it may be reading its chats still.
    expect(yield* ask("never-seen")).toBe("unknown");
    expect(yield* ask("lead")).toBe("private");
  }),
);
