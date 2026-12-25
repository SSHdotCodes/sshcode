import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  type LinkFrame,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { makeLiveLinkDialerTransport } from "../link/LinkDialerTransport.ts";
import { makeLinkRuntime, type LinkRuntimeService } from "../link/LinkRuntime.ts";
import {
  makeControllableRequireGate,
  makeFakeLinkHost,
  makeInMemoryWirePair,
  makeLoopbackAddressChecker,
  makeMemorySecretStore,
  TEST_HOST_CERT,
  TEST_HOST_NAME,
} from "../link/fakeLinkHost.test-utils.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as RemoteLinkRuntime from "./RemoteLinkRuntime.ts";
import * as RemoteLinkService from "./RemoteLinkService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { makeTestAdapter, type CapturedTurn } from "./testkit/ProviderSwitch.testkit.ts";
import { makeMemoryRemoteLinkTransport } from "./testkit/RemoteLinkTransport.testkit.ts";
import { layerFixed as remoteLinksSwitch } from "../link/RemoteLinksSwitch.ts";

// These tests build link services on their own; a missing switch is off, so turn links on.
const linksOn = remoteLinksSwitch("on");

const ids = {
  a: ThreadId.make("rev-remote-a"),
  b: ThreadId.make("rev-remote-b"),
};
const selection = { instanceId: ProviderInstanceId.make("codex"), model: "fixture-model" };
const projectId = ProjectId.make("rev-remote-project");
const sentAt = "2026-11-29T20:00:00.000Z";

const createThread = (
  orchestrator: Orchestrator.OrchestratorV2Shape,
  threadId: ThreadId,
  title: string,
  worktreePath: string | null,
) =>
  orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${threadId}`),
    threadId,
    title,
    projectId,
    modelSelection: selection,
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
    branch: null,
    worktreePath,
  });

const makeOrchestrationBase = (options?: {
  readonly runEffectWorker?: boolean;
  readonly dbPath?: string;
}) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("rev-remote-link");
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "rev-remote-db-" });
    const database = SqlitePersistence.layerFromPath(
      options?.dbPath ?? `${directory}/state.sqlite`,
    ).pipe(Layer.provide(NodeServices.layer));
    const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const adapter = makeTestAdapter({
      driver: ProviderDriverKind.make("codex"),
      instanceId: selection.instanceId,
      capabilities: CodexProviderCapabilitiesV2,
      modelSelection: selection,
      capturedTurns: captured,
      responseByRunOrdinal: {},
    });
    const orchestration = ProviderReplayHarness.layerWithRegistry(
      { name: "rev-remote-link", runtimePolicyOverride: { cwd } },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer: database, runEffectWorker: options?.runEffectWorker ?? false },
    );
    return { cwd, directory, database, captured, orchestration };
  });

describe("L5 & L4+L5 independent security & correctness review (failing reproducers)", () => {
  it.live(
    "CRITICAL: real L4+L5 layerFromLinkRuntime does not enter an infinite facts loop that triggers 1008 close",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const base = yield* makeOrchestrationBase();
          const fs = yield* FileSystem.FileSystem;
          const dialerDir = yield* fs.makeTempDirectoryScoped({ prefix: "rev-loop-d-" });
          const hostDir = yield* fs.makeTempDirectoryScoped({ prefix: "rev-loop-h-" });
          const dialerSecrets = makeMemorySecretStore();
          const hostSecrets = makeMemorySecretStore();
          const fakeHost = yield* makeFakeLinkHost({
            validSecret: "loop-secret",
            validToken: "loop-token",
          });
          const dialerTransport = makeLiveLinkDialerTransport({
            addressChecker: makeLoopbackAddressChecker(TEST_HOST_NAME),
            port: fakeHost.port,
            tls: { ca: TEST_HOST_CERT, rejectUnauthorized: true },
          });

          // Real L4 host runtime enforces §10 facts rate limit (1/2s -> 3 violations close 1008).
          let hostFactsSeen = 0;
          const hostRuntime = yield* makeLinkRuntime({
            stateDir: hostDir,
            transport: dialerTransport,
            messageSeam: {
              onMessage: () => Effect.succeed("delivered" as const),
              onFacts: () =>
                Effect.sync(() => {
                  hostFactsSeen += 1;
                }),
            },
          }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, hostSecrets.service));

          const gate = yield* makeControllableRequireGate("off");
          const dialerLayer = RemoteLinkRuntime.layerFromLinkRuntime({
            requireGate: gate.gate,
            makeRuntime: (seam) =>
              makeLinkRuntime({
                stateDir: dialerDir,
                transport: dialerTransport,
                requireGate: gate.gate,
                messageSeam: seam,
              }).pipe(
                Effect.provideService(ServerSecretStore.ServerSecretStore, dialerSecrets.service),
              ),
          }).pipe(Layer.provideMerge(base.orchestration));

          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const remote = yield* RemoteLinkService.RemoteLinkService;
            yield* createThread(orchestrator, ids.a, "Dialer Chat", base.cwd);
            const pasted = yield* remote.command({
              action: "paste-invite",
              commandId: CommandId.make("loop-paste"),
              threadId: ids.a,
              inviteUrl: `https://${TEST_HOST_NAME}/link#v=1&s=loop-secret`,
              audience: "own",
            });
            const linkId = pasted.linkId!;
            const conn = yield* fakeHost.takeConnection;
            yield* hostRuntime.attachHostSocket({
              linkId,
              socket: conn.wire,
              initialState: "active",
              localFacts: { t: "facts", rev: 1, name: "Host", working: false },
            });

            // Wait for either the socket to close (the bug: 1008 Facts rate limit exceeded)
            // or a short barrier proving the link remained healthy.
            const closeOrTimeout = yield* Effect.raceFirst(
              conn.waitForClose().pipe(Effect.map((info) => ({ closed: true as const, info }))),
              Effect.sleep("400 millis").pipe(Effect.as({ closed: false as const })),
            );

            assert.isFalse(
              closeOrTimeout.closed,
              `Socket closed unexpectedly: ${JSON.stringify(closeOrTimeout)} (facts seen: ${hostFactsSeen})`,
            );
            assert.isAtMost(hostFactsSeen, 2);
          }).pipe(Effect.provide(dialerLayer));
        }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, linksOn))),
      ),
  );

  it.live(
    "HIGH: real L4+L5 layerFromLinkRuntime preserves frame order between queued facts/approved and direct onMessage",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const base = yield* makeOrchestrationBase();
          const fs = yield* FileSystem.FileSystem;
          const dialerDir = yield* fs.makeTempDirectoryScoped({ prefix: "rev-order-d-" });
          const dialerSecrets = makeMemorySecretStore();
          const fakeHost = yield* makeFakeLinkHost({
            validSecret: "order-secret",
            validToken: "order-token",
            autoWelcome: { status: "pending", matchCode: "4821" },
          });
          const dialerTransport = makeLiveLinkDialerTransport({
            addressChecker: makeLoopbackAddressChecker(TEST_HOST_NAME),
            port: fakeHost.port,
            tls: { ca: TEST_HOST_CERT, rejectUnauthorized: true },
          });

          const gate = yield* makeControllableRequireGate("off");
          const dialerLayer = RemoteLinkRuntime.layerFromLinkRuntime({
            requireGate: gate.gate,
            makeRuntime: (seam) =>
              makeLinkRuntime({
                stateDir: dialerDir,
                transport: dialerTransport,
                requireGate: gate.gate,
                messageSeam: seam,
              }).pipe(
                Effect.provideService(ServerSecretStore.ServerSecretStore, dialerSecrets.service),
              ),
          }).pipe(Layer.provideMerge(base.orchestration));

          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const remote = yield* RemoteLinkService.RemoteLinkService;
            yield* createThread(orchestrator, ids.a, "Dialer Chat", base.cwd);
            yield* remote.command({
              action: "paste-invite",
              commandId: CommandId.make("order-paste"),
              threadId: ids.a,
              inviteUrl: `https://${TEST_HOST_NAME}/link#v=1&s=order-secret`,
              audience: "own",
            });
            const conn = yield* fakeHost.takeConnection;
            // Consume initial hello + facts from dialer.
            yield* conn.waitForMessage();
            yield* conn.waitForMessage();

            const replyDeferred = yield* Deferred.make<Record<string, unknown>>();
            conn.wire.onMessage((data) => {
              if (typeof data !== "string") return;
              const parsed = JSON.parse(data) as Record<string, unknown>;
              if (
                (parsed.t === "ack" || parsed.t === "refused") &&
                parsed.id === "first-after-approve"
              ) {
                Deferred.doneUnsafe(replyDeferred, Exit.succeed(parsed));
              }
            });

            // Host sends `approved`, then `facts` (giving its peerName), then `msg` in one burst
            // (exact notifyHostApproved sequence in LinkRuntime.ts:1121-1125).
            conn.sendFrame({ t: "approved" });
            conn.sendFrame({ t: "facts", rev: 1, name: "Host Real Name", working: false });
            conn.sendFrame({
              t: "msg",
              id: "first-after-approve",
              text: "Hello right after approval",
              sentAt,
            });

            const reply = yield* Deferred.await(replyDeferred);
            assert.deepEqual(reply, {
              t: "ack",
              id: "first-after-approve",
              status: "delivered",
            });
            const messages = (yield* orchestrator.getThreadProjection(ids.a)).messages;
            assert.lengthOf(messages, 1);
            // Because `facts` preceded `msg` on the wire, provenance MUST carry "Host Real Name",
            // not "Untitled" (which happens when `onMessage` jumps ahead of the queued `onFacts` event).
            assert.equal(messages[0]?.linkedPeer?.title, "Host Real Name");
          }).pipe(Effect.provide(dialerLayer));
        }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, linksOn))),
      ),
  );

  it.live(
    "HIGH: unapproved pending dialer cannot self-approve on L4+L5 host and inject a message into the host chat",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const base = yield* makeOrchestrationBase();
          const fs = yield* FileSystem.FileSystem;
          const hostDir = yield* fs.makeTempDirectoryScoped({ prefix: "rev-host-bypass-" });
          const hostSecrets = makeMemorySecretStore();
          const gate = yield* makeControllableRequireGate("off");
          const unusedTransport = makeLiveLinkDialerTransport({
            addressChecker: async () => undefined,
          });
          let capturedRuntime: LinkRuntimeService | undefined;

          const hostLayer = RemoteLinkRuntime.layerFromLinkRuntime({
            requireGate: gate.gate,
            host: {
              createInvite: ({ linkId }) =>
                Effect.succeed({
                  inviteUrl: `https://${TEST_HOST_NAME}/link#v=1&s=s-${linkId}`,
                  inviteExpiresAt: "2099-01-01T00:00:00.000Z",
                  shareId: `share-${linkId}`,
                }),
              revokeInvite: () => Effect.void,
              approve: () => Effect.void,
              decline: () => Effect.void,
            },
            makeRuntime: (seam) =>
              makeLinkRuntime({
                stateDir: hostDir,
                transport: unusedTransport,
                requireGate: gate.gate,
                messageSeam: seam,
              }).pipe(
                Effect.tap((rt) =>
                  Effect.sync(() => {
                    capturedRuntime = rt;
                  }),
                ),
                Effect.provideService(ServerSecretStore.ServerSecretStore, hostSecrets.service),
              ),
          }).pipe(Layer.provideMerge(base.orchestration));

          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const remote = yield* RemoteLinkService.RemoteLinkService;
            yield* createThread(orchestrator, ids.a, "Host Chat", base.cwd);
            const invite = yield* remote.command({
              action: "create-invite",
              commandId: CommandId.make("host-bypass-invite"),
              threadId: ids.a,
              audience: "own",
            });
            const linkId = invite.linkId!;
            const pair = makeInMemoryWirePair();
            const replyDeferred = yield* Deferred.make<Record<string, unknown>>();
            const factsBarrier = yield* Deferred.make<void>();
            pair.b.socket.onMessage((data) => {
              if (typeof data !== "string") return;
              const parsed = JSON.parse(data) as Record<string, unknown>;
              if (parsed.t === "facts") {
                Deferred.doneUnsafe(factsBarrier, Exit.succeed(undefined));
              }
              if ((parsed.t === "ack" || parsed.t === "refused") && parsed.id === "pwn-msg") {
                Deferred.doneUnsafe(replyDeferred, Exit.succeed(parsed));
              }
            });

            yield* capturedRuntime!.attachHostSocket({
              linkId,
              socket: pair.a.socket,
              initialState: "pending",
              matchCode: "4821",
            });
            // Unapproved dialer sends `{ t: "approved" }` to self-approve, waits briefly for worker, then sends msg.
            yield* pair.b.socket.send(JSON.stringify({ t: "approved" }));
            yield* Effect.raceFirst(Deferred.await(factsBarrier), Effect.sleep("200 millis"));
            yield* pair.b.socket.send(
              JSON.stringify({
                t: "msg",
                id: "pwn-msg",
                text: "Injected into host without owner approval",
                sentAt,
              }),
            );
            const reply = yield* Deferred.await(replyDeferred);

            assert.deepEqual(reply, { t: "refused", id: "pwn-msg", reason: "policy" });
            assert.lengthOf((yield* orchestrator.getThreadProjection(ids.a)).messages, 0);
          }).pipe(Effect.provide(hostLayer));
        }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, linksOn))),
      ),
  );

  it.live(
    "HIGH: ending a remote link for required encryption prevents an already-dispatched run from starting in ProviderTurnStartService",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          // runEffectWorker=false so we can drain the outbox right after require flips to "on".
          const base = yield* makeOrchestrationBase({ runEffectWorker: false });
          const transport = yield* makeMemoryRemoteLinkTransport;
          const layer = RemoteLinkService.layer().pipe(
            Layer.provide(transport.layer),
            Layer.provideMerge(base.orchestration),
          );

          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const remote = yield* RemoteLinkService.RemoteLinkService;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            yield* createThread(orchestrator, ids.a, "Mine", base.cwd);
            const invite = yield* remote.command({
              action: "create-invite",
              commandId: CommandId.make("enc-start-invite"),
              threadId: ids.a,
              audience: "own",
            });
            const linkId = invite.linkId!;
            yield* remote.requested({ linkId, matchCode: "4821" });
            yield* remote.command({
              action: "approve",
              commandId: CommandId.make("enc-start-approve"),
              threadId: ids.a,
              linkId,
            });

            // Peer message is dispatched (creates starting run + provider-turn.start outbox effect).
            yield* remote.received(linkId, {
              t: "msg",
              id: "pre-encryption-msg",
              text: "Run this before encryption flips",
              sentAt,
            });

            // Now this Mac requires end-to-end encryption BEFORE the provider turn starts.
            yield* Ref.set(transport.require, "on");
            yield* remote.enforceRequire;
            const shell = yield* orchestrator.getThreadShell(ids.a);
            assert.equal(shell?.threadLinks?.[0]?.remote?.state, "ended");

            // Drain effect worker: ProviderTurnStartService MUST NOT start a turn for an ended remote link!
            yield* worker.drain();
            const turns = yield* Ref.get(base.captured);
            assert.lengthOf(turns, 0);
          }).pipe(Effect.provide(layer));
        }).pipe(Effect.provide(Layer.merge(NodeServices.layer, linksOn))),
      ),
  );

  it.live(
    "HIGH: peer cannot spam system_notice rows with forged ack/refused frames while pending or for unknown ids",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const base = yield* makeOrchestrationBase();
          const transport = yield* makeMemoryRemoteLinkTransport;
          const layer = RemoteLinkService.layer().pipe(
            Layer.provide(transport.layer),
            Layer.provideMerge(base.orchestration),
          );

          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const remote = yield* RemoteLinkService.RemoteLinkService;
            yield* createThread(orchestrator, ids.a, "Mine", base.cwd);
            const invite = yield* remote.command({
              action: "create-invite",
              commandId: CommandId.make("spam-invite"),
              threadId: ids.a,
              audience: "other",
            });
            const linkId = invite.linkId!;
            yield* remote.requested({ linkId, matchCode: "4821" });

            // Link is STILL pending (not approved) and NO message was ever sent!
            for (let i = 0; i < 5; i++) {
              yield* remote.received(linkId, {
                t: "ack",
                id: `forged-ack-${i}`,
                status: "held",
              } as LinkFrame);
              yield* remote.received(linkId, {
                t: "refused",
                id: `forged-ref-${i}`,
                reason: "rate",
              } as LinkFrame);
            }

            const notices = (yield* orchestrator.getThreadProjection(ids.a)).turnItems.filter(
              (item) => item.type === "system_notice",
            );
            assert.lengthOf(notices, 0);
          }).pipe(Effect.provide(layer));
        }).pipe(Effect.provide(Layer.merge(NodeServices.layer, linksOn))),
      ),
  );

  it.live("MEDIUM: ownFacts redacts private terms before clipping title to 60 graphemes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const base = yield* makeOrchestrationBase();
        const transport = yield* makeMemoryRemoteLinkTransport;
        const secretTerm = "secret-internal-host.corp";
        const layer = RemoteLinkService.layer({
          redact: (text) => text.replaceAll(secretTerm, "[hidden]"),
        }).pipe(Layer.provide(transport.layer), Layer.provideMerge(base.orchestration));

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const remote = yield* RemoteLinkService.RemoteLinkService;
          // Put the private term straddling the 59-grapheme clip boundary.
          yield* createThread(orchestrator, ids.a, `${"A".repeat(48)} ${secretTerm}`, base.cwd);
          const invite = yield* remote.command({
            action: "create-invite",
            commandId: CommandId.make("redact-invite"),
            threadId: ids.a,
            audience: "other",
          });
          const linkId = invite.linkId!;
          yield* remote.requested({ linkId, matchCode: "4821" });
          yield* remote.command({
            action: "approve",
            commandId: CommandId.make("redact-approve"),
            threadId: ids.a,
            linkId,
          });

          const sentFacts = (yield* transport.framesFor(linkId, "facts")).at(-1)?.frame;
          assert.isDefined(sentFacts);
          if (sentFacts && sentFacts.t === "facts") {
            assert.notInclude(sentFacts.name, "secret-int");
          }
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(Layer.merge(NodeServices.layer, linksOn))),
    ),
  );

  it.live(
    "MEDIUM: makeRuntimeTransport preserves stable frame.id so retried sends do not duplicate on the wire",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "rev-stable-id-" });
          const secrets = makeMemorySecretStore();
          const gate = yield* makeControllableRequireGate("off");
          const unusedTransport = makeLiveLinkDialerTransport({
            addressChecker: async () => undefined,
          });
          const runtime = yield* makeLinkRuntime({
            stateDir,
            transport: unusedTransport,
            requireGate: gate.gate,
            messageSeam: { onMessage: () => Effect.succeed("delivered" as const) },
          }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, secrets.service));

          const pair = makeInMemoryWirePair();
          const wireIds: Array<string> = [];
          pair.b.socket.onMessage((data) => {
            if (typeof data !== "string") return;
            const parsed = JSON.parse(data) as { readonly t?: string; readonly id?: string };
            if (parsed.t === "msg" && parsed.id) wireIds.push(parsed.id);
          });

          const linkId = CommandId.make("0b7f3c1e-4d2a-4f6b-9c8d-1a2b3c4d5e6f");
          yield* runtime.attachHostSocket({
            linkId,
            socket: pair.a.socket,
            initialState: "active",
          });
          // Messages wait until the other computer has said hello.
          yield* pair.b.socket.send(
            JSON.stringify({
              t: "hello",
              proto: "sshcode-link",
              versions: [1],
              caps: [],
              build: "test",
            }),
          );

          const transport = RemoteLinkRuntime.makeRuntimeTransport({
            runtime,
            requireGate: gate.gate,
          });
          const stableFrame: Extract<LinkFrame, { t: "msg" }> = {
            t: "msg",
            id: "stable-frame-id-12345678",
            text: "Do this once",
            sentAt,
          };
          yield* transport
            .send({ linkId, frame: stableFrame })
            .pipe(
              Effect.andThen(Effect.sleep("5 millis")),
              Effect.repeat({ until: () => wireIds.length >= 2 }),
            );
          assert.deepEqual([...new Set(wireIds)], [stableFrame.id]);
        }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, linksOn))),
      ),
  );

  it.live(
    "MEDIUM: duplicate commandId on create-invite does not leak an orphaned invite share",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const base = yield* makeOrchestrationBase();
          const transport = yield* makeMemoryRemoteLinkTransport;
          const layer = RemoteLinkService.layer().pipe(
            Layer.provide(transport.layer),
            Layer.provideMerge(base.orchestration),
          );

          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const remote = yield* RemoteLinkService.RemoteLinkService;
            yield* createThread(orchestrator, ids.a, "Mine", base.cwd);
            const first = yield* remote.command({
              action: "create-invite",
              commandId: CommandId.make("same-cmd-id"),
              threadId: ids.a,
              audience: "own",
            });
            const second = yield* remote.command({
              action: "create-invite",
              commandId: CommandId.make("same-cmd-id"),
              threadId: ids.a,
              audience: "own",
            });

            const calls = yield* Ref.get(transport.calls);
            const created = calls.filter((entry) => entry.startsWith("create-invite:"));
            const revoked = calls.filter((entry) => entry.startsWith("revoke-invite:"));
            // Either only one invite was created, or the orphaned second invite was revoked.
            assert.equal(created.length - revoked.length, 1);
            assert.equal(second.linkId, first.linkId);
          }).pipe(Effect.provide(layer));
        }).pipe(Effect.provide(Layer.merge(NodeServices.layer, linksOn))),
      ),
  );

  it.live(
    "MEDIUM: restarting layerFromLinkRuntime with requireState already on ends surviving invited host links",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const sharedDir = yield* fs.makeTempDirectoryScoped({ prefix: "rev-boot-req-" });
          const dbPath = `${sharedDir}/state.sqlite`;
          const linkStateDir = `${sharedDir}/link`;
          const secrets = makeMemorySecretStore();
          const unusedTransport = makeLiveLinkDialerTransport({
            addressChecker: async () => undefined,
          });
          const hostSeam: RemoteLinkRuntime.RemoteLinkHostSeam = {
            createInvite: ({ linkId }) =>
              Effect.succeed({
                inviteUrl: `https://${TEST_HOST_NAME}/link#v=1&s=s-${linkId}`,
                inviteExpiresAt: "2099-01-01T00:00:00.000Z",
                shareId: `share-${linkId}`,
              }),
            revokeInvite: () => Effect.void,
            approve: () => Effect.void,
            decline: () => Effect.void,
          };

          // Phase 1: create an invite while requireState is "off".
          let invitedLinkId!: CommandId;
          yield* Effect.scoped(
            Effect.gen(function* () {
              const base1 = yield* makeOrchestrationBase({ dbPath });
              const gate1 = yield* makeControllableRequireGate("off");
              const layer1 = RemoteLinkRuntime.layerFromLinkRuntime({
                requireGate: gate1.gate,
                host: hostSeam,
                makeRuntime: (seam) =>
                  makeLinkRuntime({
                    stateDir: linkStateDir,
                    transport: unusedTransport,
                    requireGate: gate1.gate,
                    messageSeam: seam,
                  }).pipe(
                    Effect.provideService(ServerSecretStore.ServerSecretStore, secrets.service),
                  ),
              }).pipe(Layer.provideMerge(base1.orchestration));

              yield* Effect.gen(function* () {
                const orchestrator = yield* Orchestrator.OrchestratorV2;
                const remote = yield* RemoteLinkService.RemoteLinkService;
                yield* createThread(orchestrator, ids.a, "Host Chat", base1.cwd);
                const invite = yield* remote.command({
                  action: "create-invite",
                  commandId: CommandId.make("boot-req-invite"),
                  threadId: ids.a,
                  audience: "own",
                });
                invitedLinkId = invite.linkId!;
              }).pipe(Effect.provide(layer1));
            }),
          );

          // Phase 2: restart with requireState ALREADY "on".
          yield* Effect.scoped(
            Effect.gen(function* () {
              const base2 = yield* makeOrchestrationBase({ dbPath });
              const gate2 = yield* makeControllableRequireGate("on");
              const layer2 = RemoteLinkRuntime.layerFromLinkRuntime({
                requireGate: gate2.gate,
                host: hostSeam,
                makeRuntime: (seam) =>
                  makeLinkRuntime({
                    stateDir: linkStateDir,
                    transport: unusedTransport,
                    requireGate: gate2.gate,
                    messageSeam: seam,
                  }).pipe(
                    Effect.provideService(ServerSecretStore.ServerSecretStore, secrets.service),
                  ),
              }).pipe(Layer.provideMerge(base2.orchestration));

              yield* Effect.gen(function* () {
                const orchestrator = yield* Orchestrator.OrchestratorV2;
                // Ended from a queue right after the start, so a quick first read can still be ahead.
                const link = yield* orchestrator.getThreadShell(ids.a).pipe(
                  Effect.map((shell) =>
                    shell?.threadLinks?.find((entry) => entry.id === invitedLinkId),
                  ),
                  Effect.tap(() => Effect.sleep("5 millis")),
                  Effect.repeat({ until: (entry) => entry?.remote?.state === "ended", times: 600 }),
                );
                assert.equal(link?.remote?.state, "ended");
                assert.equal(link?.remote?.endedReason, "encryption");
              }).pipe(Effect.provide(layer2));
            }),
          );
        }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, linksOn))),
      ),
  );
});
