import { ThreadLinkError, type CommandId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";

import type { LinkFileRequestInput } from "../../link/LinkRuntime.ts";
import type { LinkFileResponsePayload } from "../../link/LinkSocketSession.ts";
import {
  RemoteLinkTransport,
  type RemoteLinkLocalState,
  type RemoteLinkOutgoingFrame,
} from "../RemoteLinkService.ts";

type MemoryFileRequestHandler = (
  linkId: CommandId,
  request: LinkFileRequestInput,
) => Effect.Effect<LinkFileResponsePayload>;

/**
 * The in-memory stand-in for L3 (host) and L4 (socket, dialer): records every frame and call,
 * keeps per-link state in memory, and lets a test flip connectivity and the require state.
 */
export const makeMemoryRemoteLinkTransport = Effect.gen(function* () {
  const sent = yield* Ref.make<
    ReadonlyArray<{ linkId: CommandId; frame: RemoteLinkOutgoingFrame }>
  >([]);
  const sentHub = yield* PubSub.unbounded<{ linkId: CommandId; frame: RemoteLinkOutgoingFrame }>();
  const fileRequests = yield* Ref.make<
    ReadonlyArray<{ linkId: CommandId; request: LinkFileRequestInput }>
  >([]);
  const calls = yield* Ref.make<ReadonlyArray<string>>([]);
  const ends = yield* Ref.make<ReadonlyArray<{ linkId: CommandId; reason: string }>>([]);
  const firstEnd = yield* Deferred.make<{ linkId: CommandId; reason: string }>();
  const require = yield* Ref.make<"on" | "off" | "locked">("off");
  const offline = new Set<string>();
  const states = new Map<string, RemoteLinkLocalState>();
  let fileHandler: MemoryFileRequestHandler | undefined;
  let slowRedeem: Effect.Effect<void> = Effect.void;
  const record = (call: string) => Ref.update(calls, (all) => [...all, call]);

  const layer = Layer.succeed(RemoteLinkTransport, {
    createInvite: ({ linkId }) =>
      record(`create-invite:${linkId}`).pipe(
        Effect.andThen(DateTime.now),
        Effect.map((now) => ({
          inviteUrl: `https://host.example.test/link#v=1&s=secret-${linkId}`,
          inviteExpiresAt: DateTime.formatIso(DateTime.add(now, { minutes: 10 })),
          // The host side adopts the share id as the link id; keep them equal here.
          shareId: linkId,
        })),
      ),
    revokeInvite: ({ linkId }) => record(`revoke-invite:${linkId}`),
    approve: ({ linkId }) => record(`approve:${linkId}`),
    decline: ({ linkId }) => record(`decline:${linkId}`),
    pasteInvite: (inviteUrl) =>
      inviteUrl.startsWith("https://host.example.test/link#")
        ? Effect.suspend(() => slowRedeem).pipe(
            Effect.as(({ linkId }) =>
              record(`paste-invite:${linkId}`).pipe(
                Effect.as({ origin: "https://host.example.test", matchCode: "4821" }),
              ),
            ),
          )
        : Effect.fail(
            new ThreadLinkError({
              message: "This is not a SSHCode link invite.",
              reason: "invite-invalid",
            }),
          ),
    send: ({ linkId, frame }) =>
      Effect.suspend(() => {
        const entry = { linkId, frame };
        return Ref.update(sent, (all) => [...all, entry]).pipe(
          Effect.andThen(PubSub.publish(sentHub, entry)),
        );
      }).pipe(Effect.as(offline.has(linkId) ? ("queued" as const) : ("sent" as const))),
    sendFileRequest: ({ linkId, request }) =>
      Effect.gen(function* () {
        yield* Ref.update(fileRequests, (all) => [...all, { linkId, request }]);
        if (offline.has(linkId)) return { ok: false as const, error: "offline" as const };
        if (fileHandler === undefined) return { ok: false as const, error: "policy" as const };
        return yield* fileHandler(linkId, request);
      }),
    end: ({ linkId, reason }) =>
      Ref.update(ends, (all) => [...all, { linkId, reason }]).pipe(
        Effect.andThen(Deferred.succeed(firstEnd, { linkId, reason })),
        Effect.asVoid,
      ),
    requireState: Ref.get(require),
    loadState: (linkId) => Effect.sync(() => states.get(linkId)),
    saveState: (linkId, state) =>
      Effect.sync(() => {
        if (state === undefined) states.delete(linkId);
        else states.set(linkId, state);
      }),
  });

  return {
    layer,
    sent,
    fileRequests,
    calls,
    ends,
    firstEnd,
    require,
    setOnline: (linkId: string, online: boolean) =>
      Effect.sync(() => (online ? offline.delete(linkId) : offline.add(linkId))),
    /** Runs while the other computer takes its time to answer a pasted invite. */
    setSlowRedeem: (wait: Effect.Effect<void>) =>
      Effect.sync(() => {
        slowRedeem = wait;
      }),
    /** The link's saved state as a crash left it. */
    changeState: (
      linkId: string,
      change: (state: RemoteLinkLocalState) => Partial<RemoteLinkLocalState>,
    ) =>
      Effect.sync(() => {
        const state = states.get(linkId);
        if (state !== undefined) states.set(linkId, { ...state, ...change(state) });
      }),
    /** The `count`-th frame of this type to the link, waiting for it to be sent. */
    awaitFrame: (linkId: CommandId, type: RemoteLinkOutgoingFrame["t"], count: number) =>
      Effect.scoped(
        Effect.gen(function* () {
          // Subscribe before reading what was sent, so no frame falls between the two.
          const subscription = yield* PubSub.subscribe(sentHub);
          const matches = (entry: { linkId: CommandId; frame: RemoteLinkOutgoingFrame }) =>
            entry.linkId === linkId && entry.frame.t === type;
          const seen = (yield* Ref.get(sent)).filter(matches);
          while (seen.length < count) {
            const entry = yield* PubSub.take(subscription);
            // The same entry object sits in `sent` and the hub; count it once.
            if (matches(entry) && !seen.includes(entry)) seen.push(entry);
          }
          return seen[count - 1]!.frame;
        }),
      ),
    setFileRequestHandler: (handler: MemoryFileRequestHandler | undefined) =>
      Effect.sync(() => {
        fileHandler = handler;
      }),
    framesFor: (linkId: CommandId, type: RemoteLinkOutgoingFrame["t"]) =>
      Effect.map(Ref.get(sent), (all) =>
        all.filter((entry) => entry.linkId === linkId && entry.frame.t === type),
      ),
  };
});
