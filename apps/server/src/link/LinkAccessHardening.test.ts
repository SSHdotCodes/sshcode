import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  LINK_CAPABILITIES,
  LINK_LIMITS,
  ProviderDriverKind,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import {
  makeTestAdapter,
  type CapturedTurn,
} from "../orchestration-v2/testkit/ProviderSwitch.testkit.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { makeInMemoryWirePair } from "./fakeLinkHost.test-utils.ts";
import {
  LINK_HOST_MAX_ENDED,
  LINK_HOST_STATE_FILE,
  makeLinkHost,
  makeLinkHostRedactor,
} from "./LinkHost.ts";
import { LinkRuntime, makeLinkRuntime } from "./LinkRuntime.ts";
import { layerFixed } from "./RemoteLinksSwitch.ts";
import { parseLinkInviteUrl } from "./inviteUrl.ts";

it.effect(
  "LinkHost reloads valid external edits, fails closed on corrupt state with owner recovery, enforces idle/ended bounds, and narrows redaction",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-host-hardening-" });
      const host = yield* makeLinkHost({
        stateDir,
        endpointOrigin: Effect.succeed("https://relay-host.example.test"),
      }).pipe(Effect.provide(layerFixed("on")));

      const created1 = yield* host.seam.createInvite({
        linkId: CommandId.make("link-host-1"),
        threadId: ThreadId.make("thread-host-1"),
        audience: "other",
      });
      const created2 = yield* host.seam.createInvite({
        linkId: CommandId.make("link-host-2"),
        threadId: ThreadId.make("thread-host-2"),
        audience: "other",
      });
      const parsed1 = parseLinkInviteUrl(created1.inviteUrl)!;
      const parsed2 = parseLinkInviteUrl(created2.inviteUrl)!;
      assert.isDefined(parsed1);
      assert.isDefined(parsed2);

      // Malformed / oversized secrets are rejected cleanly without crashing or redeeming.
      const badSecret = yield* host.redeemInvite("bad secret\r\n").pipe(Effect.result);
      assert.strictEqual(badSecret._tag, "Failure");
      assert.strictEqual(yield* host.isEndedInvite("bad\x00secret"), false);

      // Legitimate one-time redemption succeeds once; replay fails.
      const redeemed1 = yield* host.redeemInvite(parsed1.secret);
      const replay = yield* host.redeemInvite(parsed1.secret).pipe(Effect.result);
      assert.strictEqual(replay._tag, "Failure");
      const redeemed2 = yield* host.redeemInvite(parsed2.secret);

      // Non-t3link_ or malformed bearer tokens are rejected immediately.
      assert.strictEqual(yield* host.authorizeSocket("owner-session-token"), "unknown");
      assert.strictEqual(yield* host.authorizeSocket("t3link_bad\r\ntoken"), "unknown");

      const auth1 = yield* host.authorizeSocket(redeemed1.access_token);
      const auth2 = yield* host.authorizeSocket(redeemed2.access_token);
      assert.isObject(auth1);
      assert.isObject(auth2);
      if (typeof auth1 === "string" || typeof auth2 === "string") return;

      // 1. Valid external edit to link-host.json reloads cleanly (no false lockdown), keeps
      // untouched shares alive, and invalidates any removed device.
      const statePath = path.join(stateDir, LINK_HOST_STATE_FILE);
      const invalidated2 = yield* Deferred.make<void>();
      const watcher2 = yield* host
        .awaitInvalidation(auth2.shareId, auth2.sessionId)
        .pipe(Effect.andThen(Deferred.succeed(invalidated2, undefined)), Effect.forkScoped);
      yield* Effect.yieldNow;

      const parsedState = JSON.parse(yield* fs.readFileString(statePath)) as {
        version: 1;
        shares: Array<{ id: string; expiresAt: number; device?: { lastSeenAt: number } }>;
        ended: Array<{ id: string; endedAt: number }>;
      };
      const validEdited = JSON.stringify({
        ...parsedState,
        shares: parsedState.shares.filter((share) => share.id === auth1.shareId),
      });
      yield* fs.writeFileString(statePath, validEdited, { mode: 0o600 });

      const stillValid1 = yield* host.authorizeSocket(redeemed1.access_token);
      assert.isObject(stillValid1);
      assert.strictEqual(yield* host.anyLiveLink, true);
      assert.strictEqual(yield* host.invitesReady, true);
      assert.strictEqual(yield* host.authorizeSocket(redeemed2.access_token), "unknown");
      yield* Deferred.await(invalidated2);
      yield* Fiber.join(watcher2);

      // 2. Corrupt link-host.json fails closed, invalidates live sessions, surfaces a recovery
      // message, and recovers automatically once the owner restores a valid state file.
      const invalidated1 = yield* Deferred.make<void>();
      const watcher1 = yield* host
        .awaitInvalidation(auth1.shareId, auth1.sessionId)
        .pipe(Effect.andThen(Deferred.succeed(invalidated1, undefined)), Effect.forkScoped);
      yield* Effect.yieldNow;

      yield* fs.writeFileString(statePath, "{corrupt-link-host-state", { mode: 0o600 });

      assert.strictEqual(yield* host.authorizeSocket(redeemed1.access_token), "unknown");
      assert.strictEqual(yield* host.anyLiveLink, false);
      assert.strictEqual(yield* host.invitesReady, false);
      const approveDuringCorrupt = yield* host.seam
        .approve({ linkId: CommandId.make(auth1.shareId) })
        .pipe(Effect.result);
      assert.strictEqual(approveDuringCorrupt._tag, "Failure");
      if (approveDuringCorrupt._tag === "Failure") {
        assert.include(approveDuringCorrupt.failure.message, LINK_HOST_STATE_FILE);
      }
      yield* Deferred.await(invalidated1);
      yield* Fiber.join(watcher1);

      // Owner restores valid link-host.json: LinkHost recovers without restart.
      yield* fs.writeFileString(statePath, validEdited, { mode: 0o600 });
      assert.strictEqual(yield* host.invitesReady, true);
      assert.strictEqual(yield* host.anyLiveLink, true);
      assert.isObject(yield* host.authorizeSocket(redeemed1.access_token));
      const recoveredInvite = yield* host.seam.createInvite({
        linkId: CommandId.make("link-host-recovered"),
        threadId: ThreadId.make("thread-host-recovered"),
        audience: "other",
      });
      assert.isDefined(parseLinkInviteUrl(recoveredInvite.inviteUrl));

      // 3. authorizeSocket enforces idle expiry (lastSeenAt + credentialIdleMs) even if expiresAt is later.
      const nowMs = yield* Clock.currentTimeMillis;
      const beforeIdle = JSON.parse(yield* fs.readFileString(statePath)) as {
        version: 1;
        shares: Array<{
          id: string;
          expiresAt: number;
          device?: { lastSeenAt: number };
        }>;
        ended: Array<{ id: string; endedAt: number }>;
      };
      const withIdleShare = {
        ...beforeIdle,
        shares: beforeIdle.shares.map((share) =>
          share.id === auth1.shareId && share.device
            ? {
                ...share,
                expiresAt: nowMs + LINK_LIMITS.credentialIdleMs * 10,
                device: {
                  ...share.device,
                  lastSeenAt: nowMs - LINK_LIMITS.credentialIdleMs - 1_000,
                },
              }
            : share,
        ),
      };
      yield* fs.writeFileString(statePath, JSON.stringify(withIdleShare), { mode: 0o600 });
      assert.strictEqual(yield* host.authorizeSocket(redeemed1.access_token), "unknown");

      // 4. LINK_HOST_MAX_ENDED caps persisted ended history when revoking additional links.
      const extraInvite = yield* host.seam.createInvite({
        linkId: CommandId.make("link-host-cap"),
        threadId: ThreadId.make("thread-host-cap"),
        audience: "other",
      });
      const beforeCap = JSON.parse(yield* fs.readFileString(statePath)) as {
        version: 1;
        shares: Array<{ id: string }>;
        ended: Array<{ id: string; endedAt: number }>;
      };
      const seededEnded = Array.from({ length: LINK_HOST_MAX_ENDED }, (_, index) => ({
        id: `ended-seed-${index}`,
        endedAt: nowMs - 1_000 + index,
      }));
      yield* fs.writeFileString(statePath, JSON.stringify({ ...beforeCap, ended: seededEnded }), {
        mode: 0o600,
      });
      yield* host.seam.revokeInvite({ linkId: CommandId.make(extraInvite.shareId) });
      const afterCap = JSON.parse(yield* fs.readFileString(statePath)) as {
        ended: Array<{ id: string }>;
      };
      assert.strictEqual(afterCap.ended.length, LINK_HOST_MAX_ENDED);
      assert.strictEqual(afterCap.ended.at(-1)?.id, extraInvite.shareId);

      // 5. Redactor strips private host paths, identifiers, emails, and LAN/tailnet hostnames
      // while preserving ordinary peer-visible titles, labels, versions, timecodes, and model names.
      const redact = makeLinkHostRedactor({
        homeDir: "/Users/SyntheticOwner/",
        identifiers: ["Home", "user", "workstation-alpha", "syntheticowner"],
      });
      const scrubbed = redact(
        "Repo /users/syntheticowner/work on workstation-alpha.ts.net by dev@example.test",
      );
      assert.notInclude(scrubbed.toLowerCase(), "syntheticowner");
      assert.notInclude(scrubbed.toLowerCase(), "workstation-alpha");
      assert.notInclude(scrubbed, "dev@example.test");
      assert.include(scrubbed, "~/work");
      assert.include(scrubbed, "[host]");
      assert.include(scrubbed, "[email]");

      const ordinary = "Home — chart-lite v1.2.3.4 at 12:34:56:00 (GPT-5.4) user guide";
      assert.strictEqual(redact(ordinary), ordinary);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "LinkRuntime keeps established dialer matchCode and refuses file requests on non-active or write-incapable links",
  () =>
    Effect.gen(function* () {
      const crypto = yield* Crypto.Crypto;
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-runtime-hardening-" });
      const { a: dialerSide, b: hostSide } = makeInMemoryWirePair();
      const dialerSocket = dialerSide.socket;
      const hostSocket = hostSide.socket;
      const hostInbox = yield* Queue.unbounded<string>();
      hostSocket.onMessage((data) => {
        if (typeof data === "string") Queue.offerUnsafe(hostInbox, data);
      });
      const takeHostFrame = (predicate: (frame: Record<string, unknown>) => boolean) =>
        Effect.gen(function* () {
          while (true) {
            const raw = yield* Queue.take(hostInbox);
            const parsed = JSON.parse(raw) as Record<string, unknown>;
            if (predicate(parsed)) return parsed;
          }
        });

      const linkActiveReady = yield* Deferred.make<void>();
      let fileSeamCalls = 0;

      const configLayer = ServerConfig.layerTest(stateDir, stateDir).pipe(
        Layer.provideMerge(NodeServices.layer),
      );
      const secretLayer = ServerSecretStore.layer.pipe(Layer.provide(configLayer));
      const runtime = yield* makeLinkRuntime({
        stateDir,
        transport: {
          redeemInvite: () =>
            crypto.randomBytes(16).pipe(
              Effect.map((bytes) => ({
                accessToken: `t3link_${Buffer.from(bytes).toString("hex")}`,
                matchCode: "4242",
              })),
              Effect.orDie,
            ),
          openSocket: () => Effect.succeed(dialerSocket),
        },
        messageSeam: {
          onMessage: () => Effect.succeed("delivered" as const),
          onLinkStateChanged: (_id, snapshot) =>
            snapshot.state === "active"
              ? Deferred.succeed(linkActiveReady, undefined).pipe(Effect.ignore)
              : Effect.void,
        },
        fileSeam: {
          onFileRequest: () =>
            Effect.sync(() => {
              fileSeamCalls += 1;
              return { ok: true as const, result: { entries: [], truncated: false } };
            }),
        },
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            configLayer,
            secretLayer,
            layerFixed("on"),
            Layer.succeed(HostProcess.Environment, {}),
          ),
        ),
      );

      const linkId = "dialer-hardening-lock";
      yield* runtime.acceptInvite({
        linkId,
        inviteUrl: "https://host.example.test/link#v=1&s=synthetic-secret-1234",
        localFacts: { t: "facts", rev: 1, name: "Dialer", working: false },
      });

      // 1. Wait for dialer's hello, send a welcome claiming a DIFFERENT matchCode, then a ping
      // processed strictly in FIFO order after welcome so pong signals completion without polling.
      const hello = yield* takeHostFrame((frame) => frame.t === "hello");
      assert.strictEqual(hello.t, "hello");
      yield* hostSocket.send(
        JSON.stringify({
          t: "welcome",
          v: 1,
          caps: [LINK_CAPABILITIES.msg, LINK_CAPABILITIES.facts, LINK_CAPABILITIES.filesRead],
          status: "pending",
          matchCode: "9999",
        }),
      );
      yield* hostSocket.send(JSON.stringify({ t: "ping", n: 1 }));
      const pong = yield* takeHostFrame((frame) => frame.t === "pong" && frame.n === 1);
      assert.strictEqual(pong.n, 1);
      const afterWelcome = yield* runtime.getLink(linkId);
      assert.strictEqual(afterWelcome?.matchCode, "4242");
      assert.include(afterWelcome?.peerCaps ?? [], LINK_CAPABILITIES.filesRead);

      // 2. While the link is still pending (non-active), file requests are refused with policy
      // without invoking fileSeam.
      yield* hostSocket.send(
        JSON.stringify({
          t: "file",
          id: "file-pending-1",
          op: "list",
          args: {},
        }),
      );
      const pendingFileRes = yield* takeHostFrame(
        (frame) => frame.t === "file-res" && frame.id === "file-pending-1",
      );
      assert.strictEqual(pendingFileRes.ok, false);
      assert.strictEqual(pendingFileRes.error, "policy");
      assert.strictEqual(fileSeamCalls, 0);

      // 3. Even once active, a file write request without negotiated filesWrite capability is
      // refused with policy by LinkRuntime's onFileRequest guard without invoking fileSeam.
      yield* hostSocket.send(JSON.stringify({ t: "approved" }));
      yield* Deferred.await(linkActiveReady);
      yield* hostSocket.send(
        JSON.stringify({
          t: "file",
          id: "file-write-unnegotiated",
          op: "write",
          args: { path: "note.txt", baseVersion: null, content: "blocked" },
        }),
      );
      const writeFileRes = yield* takeHostFrame(
        (frame) => frame.t === "file-res" && frame.id === "file-write-unnegotiated",
      );
      assert.strictEqual(writeFileRes.ok, false);
      assert.strictEqual(writeFileRes.error, "policy");
      assert.strictEqual(fileSeamCalls, 0);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
