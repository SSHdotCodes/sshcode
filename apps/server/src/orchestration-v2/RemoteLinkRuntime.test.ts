import { assert, it } from "@effect/vitest";
import { CommandId, ThreadId, ThreadLinkError } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";

import { InvalidLinkInviteError } from "../link/inviteUrl.ts";
import {
  alwaysOffLinkRequireGate,
  LinkRuntimeError,
  type LinkRuntimeService,
} from "../link/LinkRuntime.ts";
import { LinkRemoteStoreError, type LinkInbox } from "../link/LinkRemoteStore.ts";
import { makeRemoteLinkMessageSeam, makeRuntimeTransport } from "./RemoteLinkRuntime.ts";
import type { RemoteLinkServiceShape } from "./RemoteLinkService.ts";

const linkId = CommandId.make("0b7f3c1e-4d2a-4f6b-9c8d-1a2b3c4d5e6f");

const fakeService = (calls: Array<string>, answer?: "delivered") =>
  ({
    received: (id, frame) =>
      Effect.sync(() => {
        calls.push(`received:${id}:${frame.t}`);
        return answer;
      }),
    ended: (id, reason, notice) =>
      Effect.sync(() => void calls.push(`ended:${id}:${reason}:${notice ?? ""}`)),
    requested: ({ linkId: id, matchCode }) =>
      Effect.sync(() => void calls.push(`requested:${id}:${matchCode}`)),
    approved: (id) => Effect.sync(() => void calls.push(`approved:${id}`)),
    connection: (id, online) => Effect.sync(() => void calls.push(`connection:${id}:${online}`)),
    outboxDropped: (id, count, reason) =>
      Effect.sync(() => void calls.push(`dropped:${id}:${count}:${reason}`)),
  }) as Partial<RemoteLinkServiceShape> as RemoteLinkServiceShape;

it.effect("maps L4's seam onto the remote link service, answering messages in queue order", () =>
  Effect.gen(function* () {
    const calls: Array<string> = [];
    const ready = yield* Deferred.make<RemoteLinkServiceShape>();
    const events =
      yield* Queue.unbounded<(service: RemoteLinkServiceShape) => Effect.Effect<void>>();
    const seam = makeRemoteLinkMessageSeam(ready, events);
    yield* Deferred.succeed(ready, fakeService(calls));
    // Bug: a message for a link the service no longer knows must still get an answer. It
    // waits in the one queue (review H2), so the worker's turn answers it.
    const answer = yield* seam
      .onMessage(linkId, { t: "msg", id: "m1", text: "Hi", sentAt: "x" })
      .pipe(Effect.forkChild);
    yield* (yield* Queue.take(events))(yield* Deferred.await(ready));
    assert.deepEqual(yield* Fiber.join(answer), { refused: "ended" });
    yield* seam.onLinkEnded!(linkId, "version-mismatch");
    // This side's own unlink already removed the link: no second row.
    yield* seam.onLinkEnded!(linkId, "local-unlinked");
    yield* seam.onLinkEnded!(linkId, "local-encryption-required");
    yield* seam.onLinkStateChanged!(linkId, {
      linkId,
      role: "dialer",
      state: "pending",
      matchCode: "4821",
      createdAt: 0,
      lastSeenAt: 0,
      peerCaps: [],
      outbox: [],
      seenMessageIds: [],
      counters: {
        msgWindowTimestamps: [],
        msgDayTimestamps: [],
        fileMinTimestamps: [],
        fileDayTimestamps: [],
      },
    });
    yield* seam.onOutboxDropped!(linkId, 3, "expired");
    const service = yield* Deferred.await(ready);
    while ((yield* Queue.size(events)) > 0) yield* (yield* Queue.take(events))(service);
    assert.deepEqual(calls, [
      `received:${linkId}:msg`,
      `ended:${linkId}:peer-unlinked:The other SSHCode is too old for linking.`,
      `ended:${linkId}:encryption:`,
      `requested:${linkId}:4821`,
      `dropped:${linkId}:3:expired`,
    ]);
  }),
);

it.effect("keeps held messages in L4's store and tells paste errors apart", () =>
  Effect.gen(function* () {
    let inbox: LinkInbox | undefined;
    const runtime = {
      getInbox: () => Effect.succeed(inbox),
      setInbox: (_id: string, next: LinkInbox | undefined) =>
        Effect.sync(() => {
          inbox = next;
        }),
      redeemInvite: () => Effect.fail(new InvalidLinkInviteError({ message: "bad" })),
    } as Partial<LinkRuntimeService> as LinkRuntimeService;
    const transport = makeRuntimeTransport({ runtime, requireGate: alwaysOffLinkRequireGate });
    assert.isUndefined(yield* transport.loadState(linkId));
    const held = [{ heldId: "h1", text: "Run it.", receivedAt: "2026-11-29T20:00:00.000Z" }];
    yield* transport.saveState(linkId, {
      seen: [{ id: "p1", status: "held" }],
      received: [1],
      nextMessage: 2,
      factsRev: 3,
      held,
    });
    assert.deepEqual(inbox, { held, nextMessage: 2, factsRev: 3 });
    assert.deepEqual((yield* transport.loadState(linkId))?.held, held);
    yield* transport.saveState(linkId, undefined);
    assert.isUndefined(inbox);
    const pasted = yield* Effect.flip(transport.pasteInvite("http://x"));
    assert.instanceOf(pasted, ThreadLinkError);
    assert.equal(pasted.reason, "invite-invalid");
    // Without L3's host seam an invite explains what is missing.
    const invite = yield* Effect.flip(
      transport.createInvite({ linkId, threadId: ThreadId.make("own"), audience: "own" }),
    );
    assert.equal(invite.reason, "no-guest-address");
    assert.equal(invite.message, "This computer can accept a link invite but not create one.");
  }),
);

it.effect("a failed inbox write leaves a held message eligible for retry", () =>
  Effect.gen(function* () {
    const runtime = {
      getInbox: () => Effect.succeed(undefined),
      setInbox: () => Effect.fail(new LinkRemoteStoreError({ reason: "io", message: "Disk full" })),
    } as Partial<LinkRuntimeService> as LinkRuntimeService;
    const transport = makeRuntimeTransport({ runtime, requireGate: alwaysOffLinkRequireGate });
    yield* Effect.flip(
      transport.saveState(linkId, {
        held: [{ heldId: "h1", text: "Hello", receivedAt: "2026-11-29T20:00:00.000Z" }],
        seen: [{ id: "m1", status: "held" }],
        received: [1],
        nextMessage: 0,
        factsRev: 0,
      }),
    );
    assert.isUndefined(yield* transport.loadState(linkId));
  }),
);

it.effect.each([
  new LinkRemoteStoreError({ reason: "io", message: "Disk full" }),
  new LinkRuntimeError({ reason: "outbox-full", message: "Too many" }),
])("a message this computer did not keep says so, not that the link has ended: %s", (error) =>
  Effect.gen(function* () {
    const runtime = {
      sendMessage: () => Effect.fail(error),
    } as Partial<LinkRuntimeService> as LinkRuntimeService;
    const transport = makeRuntimeTransport({ runtime, requireGate: alwaysOffLinkRequireGate });
    const failed = yield* transport
      .send({
        linkId,
        frame: { t: "msg", id: "m1", text: "Hi", sentAt: "2026-12-24T20:00:00.000Z" },
      })
      .pipe(Effect.flip);
    assert.include(failed.message, "Not sent");
    assert.notInclude(failed.message, "ended");
  }),
);
