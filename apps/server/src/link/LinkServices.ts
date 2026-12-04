import { CommandId, type ThreadLinkRemoteEndedReason } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as E2eDeviceStore from "../e2e/E2eDeviceStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import { layerFromLinkRuntime } from "../orchestration-v2/RemoteLinkRuntime.ts";
import { RemoteLinkService } from "../orchestration-v2/RemoteLinkService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as LinkFolderReader from "../workspace/LinkFolderReader.ts";
import { makeLiveLinkDialerTransport, type LinkDialerTransport } from "./LinkDialerTransport.ts";
import { LinkHost } from "./LinkHost.ts";
import {
  alwaysOffLinkRequireGate,
  LinkRuntime,
  linkRequireGateFromE2eStore,
  makeLinkRuntime,
} from "./LinkRuntime.ts";
import {
  LINK_DEFAULT_KEEPALIVE_INTERVAL_MS,
  LINK_DEFAULT_KEEPALIVE_TIMEOUT_MS,
} from "./LinkSocketSession.ts";
import { peerModelNames } from "./peerModelName.ts";

export type RemoteLinkInvitesStatus = "ok" | "no-guest-address" | "encryption-required";

// The host and dialer share the same switch.
export { RemoteLinksSwitch, layerFixed, layerSwitch } from "./RemoteLinksSwitch.ts";
import { RemoteLinksSwitch, layerSwitch } from "./RemoteLinksSwitch.ts";

/**
 * The link fields of the environment capabilities: present only while the services run and the
 * owner's switch is on.
 */
export const remoteLinkCapabilities = (input: {
  readonly servicesPresent: boolean;
  readonly switchedOn: boolean;
  readonly invites: RemoteLinkInvitesStatus;
}): { threadLinksRemote?: true; threadLinksRemoteInvites?: RemoteLinkInvitesStatus } =>
  input.servicesPresent && input.switchedOn
    ? { threadLinksRemote: true, threadLinksRemoteInvites: input.invites }
    : {};

/** Whether this computer can make link invites now, for the clients' capability field. */
export class RemoteLinkInvites extends Context.Service<
  RemoteLinkInvites,
  {
    readonly status: Effect.Effect<RemoteLinkInvitesStatus>;
    /** Emits whenever the status may have changed (T3 Connect sign-in, encryption require). */
    readonly changes: Stream.Stream<RemoteLinkInvitesStatus>;
  }
>()("t3/link/LinkServices/RemoteLinkInvites") {}

/**
 * Both services on a given dialer transport. The server uses `layer` (the hardened public
 * address checker); only tests call this with another transport.
 */
export const layerWithTransport = (transport: LinkDialerTransport) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const e2e = yield* Effect.serviceOption(E2eDeviceStore.E2eDeviceStore);
      const host = yield* Effect.serviceOption(LinkHost);
      const providers = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
      const requireGate = Option.isSome(e2e)
        ? linkRequireGateFromE2eStore(e2e.value)
        : alwaysOffLinkRequireGate;
      // `layer` always provides the switch (off unless the owner turns it on). Built without one,
      // links are off; tests that want them on provide `layerFixed("on")`.
      const missing: RemoteLinksSwitch["Service"] = {
        enabled: Effect.succeed(false),
        state: Effect.succeed("off"),
        changes: Stream.make("off"),
      };
      const remoteLinks = Option.getOrElse(
        yield* Effect.serviceOption(RemoteLinksSwitch),
        () => missing,
      );
      const services = layerFromLinkRuntime({
        makeRuntime: (messageSeam, fileSeam) =>
          makeLinkRuntime({
            stateDir: config.stateDir,
            transport,
            requireGate,
            messageSeam,
            ...(fileSeam === undefined ? {} : { fileSeam }),
            keepaliveIntervalMs: LINK_DEFAULT_KEEPALIVE_INTERVAL_MS,
            keepaliveTimeoutMs: LINK_DEFAULT_KEEPALIVE_TIMEOUT_MS,
          }),
        requireGate,
        ...(Option.isSome(host) ? { host: host.value.seam } : {}),
        options: {
          modelNames:
            providers._tag === "Some"
              ? providers.value.getProviders.pipe(
                  Effect.map(peerModelNames),
                  Effect.orElseSucceed(() => new Map<string, string>()),
                )
              : Effect.succeed(new Map()),
          ...(Option.isSome(host) && host.value.redactor !== undefined
            ? { redactor: host.value.redactor }
            : {}),
          enabled: remoteLinks.enabled,
          ...(remoteLinks.turnOn === undefined ? {} : { enableRemoteLinks: remoteLinks.turnOn }),
          ...(remoteLinks.turnOff === undefined ? {} : { disableRemoteLinks: remoteLinks.turnOff }),
        },
      });
      const bridge = Layer.effectDiscard(
        Effect.gen(function* () {
          const remote = yield* RemoteLinkService;
          const sink = yield* EventSink.EventSinkV2;
          // Off (at start, or switched off): every remote link is unlinked as from this side, so
          // both chats get the row and the other computer is told. Unknown unlinks nothing.
          yield* remoteLinks.changes.pipe(
            Stream.filter((state) => state === "off"),
            Stream.runForEach(() =>
              Effect.gen(function* () {
                const rows = yield* sink.remoteLinkThreads.pipe(Effect.orElseSucceed(() => []));
                for (const { threadId, linkId } of rows)
                  yield* sink
                    .commandThreadLink({
                      action: "unlink",
                      commandId: CommandId.make(`remote-links-off:${linkId}`),
                      threadId,
                      linkId: CommandId.make(linkId),
                    })
                    .pipe(Effect.ignore);
              }),
            ),
            Effect.forkScoped,
          );
          if (Option.isSome(host)) {
            yield* host.value.pendingRequests.pipe(
              Stream.runForEach((request) => remote.requested(request).pipe(Effect.ignore)),
              Effect.forkScoped,
            );
            yield* host.value.linkEnds.pipe(
              Stream.runForEach((ended) =>
                remote.ended(ended.linkId, ended.reason).pipe(Effect.ignore),
              ),
              Effect.forkScoped,
            );
          }
          if (Option.isSome(host)) {
            const runtime = yield* LinkRuntime;
            yield* host.value.linkEndsInternal.pipe(
              Stream.runForEach((ended) =>
                Effect.gen(function* () {
                  yield* runtime.unlink(ended.shareId, ended.reason).pipe(Effect.ignore);
                  if (ended.unlinkLocally) {
                    yield* sink
                      .commandThreadLink({
                        action: "unlink",
                        commandId: CommandId.make(`link-host-unlink:${ended.shareId}`),
                        threadId: ended.threadId,
                        linkId: CommandId.make(ended.shareId),
                      })
                      .pipe(Effect.ignore);
                  }
                }),
              ),
              Effect.forkScoped,
            );
          }
        }),
      );
      // The answering side of `t3_link_files` (L7a), on the server's shared git process limiter.
      const reader = Layer.effect(LinkFolderReader.LinkFolderReader, LinkFolderReader.make());
      return Layer.provideMerge(bridge, services.pipe(Layer.provide(reader)));
    }),
  );

/** Invite availability from the optional host service and this computer's encryption requirement. */
export const layerInvites = Layer.effect(
  RemoteLinkInvites,
  Effect.gen(function* () {
    const e2e = yield* Effect.serviceOption(E2eDeviceStore.E2eDeviceStore);
    const host = yield* Effect.serviceOption(LinkHost);
    const status: Effect.Effect<RemoteLinkInvitesStatus> = Effect.gen(function* () {
      if (Option.isSome(e2e) && (yield* e2e.value.requireState) !== "off") {
        return "encryption-required" as const;
      }
      if (Option.isNone(host)) return "no-guest-address" as const;
      return (yield* host.value.invitesReady) ? ("ok" as const) : ("no-guest-address" as const);
    }).pipe(Effect.orElseSucceed(() => "no-guest-address" as const));
    const e2eChanges = Option.isSome(e2e) ? e2e.value.changes : Stream.empty;
    const hostChanges = Option.isSome(host) ? host.value.inviteChanges : Stream.empty;
    return {
      status,
      changes: Stream.merge(e2eChanges, hostChanges).pipe(
        Stream.mapEffect(() => status),
        Stream.changes,
      ),
    };
  }),
);

/** The server's link services, with the hardened dialer (§6.5: no test hook reachable). */
export const layer = Layer.merge(
  layerWithTransport(makeLiveLinkDialerTransport()),
  layerInvites,
).pipe(Layer.provideMerge(layerSwitch));
