import { expect, it } from "@effect/vitest";
import {
  OrchestrationV2ShellSnapshotJson,
  ThreadId,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { v2ShellSnapshot, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import {
  decodeShellSnapshotDeferringPullRequests,
  deferPullRequests,
  detachPullRequests,
} from "./shellPullRequests.ts";
import { reuseUnchangedThreadShells } from "./shellReducer.ts";

const wire = Schema.encodeSync(OrchestrationV2ShellSnapshotJson)({
  ...v2ShellSnapshot,
  threads: [v2ThreadShell],
});
const row = wire.threads[0]!;
const kept = { ...v2ThreadShell, id: ThreadId.make("kept") };
const link: ThreadPullRequestLink = {
  host: "github.com",
  repository: "example/project",
  number: 2,
  url: "https://github.com/example/project/pull/2",
  source: "agent",
  linkedAt: "2026-06-20T00:00:00.000Z",
  snapshot: null,
  stack: null,
};

it.effect("clears a previous badge without scheduling a fill for all-empty lists", () =>
  Effect.gen(function* () {
    const snapshot = yield* decodeShellSnapshotDeferringPullRequests({
      ...wire,
      threads: [{ ...row, pullRequests: [] }],
    });
    const prior = { ...snapshot, threads: [{ ...snapshot.threads[0]!, pullRequests: [link] }] };
    expect(reuseUnchangedThreadShells(prior, snapshot).threads[0]?.pullRequests).toEqual([]);
    expect(snapshot.loadPullRequests).toBeUndefined();
  }),
);

it.effect(
  "only populated lists need a later row update and omitted lists still clear old badges",
  () =>
    Effect.gen(function* () {
      const snapshot = yield* decodeShellSnapshotDeferringPullRequests({
        ...wire,
        threads: [
          { ...row, id: "empty", pullRequests: [] },
          { ...row, id: "linked", pullRequests: [link] },
          { ...row, id: "omitted" },
          { ...row, id: "invalid", pullRequests: { length: 0 } },
        ],
      });
      const [empty, linked, omitted, invalid] = snapshot.threads;
      expect(empty?.pullRequests).toEqual([]);
      expect(linked?.pullRequests).toBeUndefined();
      expect(invalid?.pullRequests).toBeUndefined();
      const pending = yield* Effect.forkChild(snapshot.loadPullRequests!);
      yield* TestClock.adjust("1 millis");
      const fill = yield* Fiber.join(pending);
      expect(fill.get(empty!.id)).toEqual([]);
      expect(fill.get(linked!.id)).toEqual([link]);
      expect(fill.has(omitted!.id)).toBe(false);
      expect(fill.has(invalid!.id)).toBe(false);
    }),
);

it.effect("keeps each chat's pull requests when a chat before it could not be read", () =>
  Effect.gen(function* () {
    const json = {
      ...wire,
      threads: [
        { ...row, id: "left-out", pullRequests: [{ ...link, number: 1 }] },
        { ...row, id: "kept", pullRequests: [link] },
      ],
    };
    const links = detachPullRequests(json);
    const snapshot = deferPullRequests({ ...v2ShellSnapshot, threads: [kept] }, links);
    const pending = yield* Effect.forkChild(snapshot.loadPullRequests!);
    yield* TestClock.adjust("1 millis");
    expect((yield* Fiber.join(pending)).get(kept.id)).toEqual([link]);
  }),
);
