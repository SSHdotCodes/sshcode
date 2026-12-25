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
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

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
  type LinkHostShape,
} from "./LinkHost.ts";
import { LinkRuntime, makeLinkRuntime } from "./LinkRuntime.ts";
import { layerFixed } from "./RemoteLinksSwitch.ts";
import { parseLinkInviteUrl } from "./inviteUrl.ts";

it.effect("LinkHost opens again once a state file it could not read becomes readable", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-host-unreadable-" });
    const statePath = path.join(stateDir, LINK_HOST_STATE_FILE);
    const start = makeLinkHost({
      stateDir,
      endpointOrigin: Effect.succeed("https://relay-host.example.test"),
    }).pipe(Effect.provide(layerFixed("on")));
    const first = yield* start;
    const invite = yield* first.seam.createInvite({
      linkId: CommandId.make("link-unreadable"),
      threadId: ThreadId.make("thread-unreadable"),
      audience: "other",
    });
    const { access_token: token } = yield* first.redeemInvite(
      parseLinkInviteUrl(invite.inviteUrl)!.secret,
    );

    // Unreadable without a change to the file itself: its size, time and inode stay the same.
    let unreadable = true;
    const again = yield* start.pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        readFileString: (file, encoding) =>
          fs.readFileString(unreadable ? path.join(stateDir, "gone") : file, encoding),
      }),
    );
    assert.strictEqual(yield* again.authorizeSocket(token), "unknown");
    assert.strictEqual(yield* again.anyLiveLink, false);
    unreadable = false;
    assert.isObject(yield* again.authorizeSocket(token));
    // Content that is no use still counts as such until the file changes.
    yield* fs.writeFileString(statePath, "{", { mode: 0o600 });
    assert.strictEqual(yield* again.authorizeSocket(token), "unknown");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "LinkHost does not resurrect a revoked link after a failed save and a transient stat failure",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-host-revoked-reload-" });
      let failWrites = false;
      let failStats = false;
      const emfile = (method: string, target: string) =>
        PlatformError.systemError({
          _tag: "Unknown",
          module: "FileSystem",
          method,
          pathOrDescriptor: target,
          description: "EMFILE: too many open files",
        });
      const host = yield* makeLinkHost({
        stateDir,
        endpointOrigin: Effect.succeed("https://relay-host.example.test"),
      }).pipe(
        Effect.provide(layerFixed("on")),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          writeFileString: (file, data, options) =>
            Effect.suspend(() =>
              failWrites
                ? Effect.fail(emfile("writeFileString", file))
                : fs.writeFileString(file, data, options),
            ),
          stat: (file) =>
            Effect.suspend(() => (failStats ? Effect.fail(emfile("stat", file)) : fs.stat(file))),
        }),
      );
      const linkId = CommandId.make("link-revoked-reload");
      const invite = yield* host.seam.createInvite({
        linkId,
        threadId: ThreadId.make("thread-revoked-reload"),
        audience: "other",
      });
      const { access_token: token } = yield* host.redeemInvite(
        parseLinkInviteUrl(invite.inviteUrl)!.secret,
      );
      assert.isObject(yield* host.authorizeSocket(token));

      // Revoking while writes fail leaves the old pre-revocation file on disk.
      failWrites = true;
      yield* host.seam.revokeInvite({ linkId: CommandId.make(invite.shareId) });
      assert.strictEqual(yield* host.authorizeSocket(token), "ended");

      // A transient stat failure locks the host down; recovering must not reload the stale file.
      failStats = true;
      assert.strictEqual(yield* host.authorizeSocket(token), "unknown");
      failStats = false;
      failWrites = false;
      assert.notStrictEqual(typeof (yield* host.authorizeSocket(token)), "object");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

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

      assert.strictEqual(
        redact(`Rotate ghp_${"madeUp0123456789".repeat(2)} today`),
        "Rotate [REDACTED] today",
      );

      const ordinary = "Home — chart-lite v1.2.3.4 at 12:34:56:00 (GPT-5.4) user guide";
      assert.strictEqual(redact(ordinary), ordinary);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("LinkHost leaves no copy of its state behind when a save fails", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-host-save-fails-" });
    const host = yield* makeLinkHost({
      stateDir,
      endpointOrigin: Effect.succeed("https://relay-host.example.test"),
    }).pipe(
      Effect.provide(layerFixed("on")),
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        rename: (from) =>
          Effect.fail(
            PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "rename",
              pathOrDescriptor: from,
              description: "The state folder became read-only.",
            }),
          ),
      }),
    );
    yield* host.seam
      .createInvite({
        linkId: CommandId.make("link-save-fails"),
        threadId: ThreadId.make("thread-save-fails"),
        audience: "other",
      })
      .pipe(Effect.ignore);
    assert.deepStrictEqual(
      (yield* fs.readDirectory(stateDir)).filter((name) => name.endsWith(".tmp")),
      [],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

/** A state folder whose disk can be full (or slow to save), with hosts that can start again on it. */
const fullDiskHosts = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-host-full-disk-" });
  const disk = { full: false, saving: Effect.void as Effect.Effect<void> };
  const start = makeLinkHost({
    stateDir,
    endpointOrigin: Effect.succeed("https://relay-host.example.test"),
  }).pipe(
    Effect.provide(layerFixed("on")),
    Effect.provideService(FileSystem.FileSystem, {
      ...fs,
      writeFileString: (file, text, options) =>
        disk.full
          ? fs.writeFileString(file, "", options).pipe(
              Effect.andThen(
                Effect.fail(
                  PlatformError.systemError({
                    _tag: "WriteZero",
                    module: "FileSystem",
                    method: "writeFileString",
                    pathOrDescriptor: file,
                    description: "ENOSPC: no space left on device",
                  }),
                ),
              ),
            )
          : fs.writeFileString(file, text, options),
      rename: (from, to) => Effect.andThen(disk.saving, fs.rename(from, to)),
    }),
  );
  const host = yield* start;
  const invite = (name: string) =>
    host.seam
      .createInvite({
        linkId: CommandId.make(name),
        threadId: ThreadId.make(`thread-${name}`),
        audience: "other",
      })
      .pipe(
        Effect.map((created) => ({
          id: CommandId.make(created.shareId),
          secret: parseLinkInviteUrl(created.inviteUrl)!.secret,
        })),
      );
  const link = Effect.fnUntraced(function* (name: string) {
    const { id, secret } = yield* invite(name);
    const { access_token: token } = yield* host.redeemInvite(secret);
    yield* host.seam.approve({ linkId: id });
    const device = yield* host.authorizeSocket(token);
    if (typeof device === "string") return yield* Effect.die("The new link must be live.");
    return { id, token, sessionId: device.sessionId };
  });
  /** What a peer's token is worth to this host. */
  const access = (on: LinkHostShape, token: string) =>
    Effect.map(on.authorizeSocket(token), (result) =>
      typeof result === "string" ? result : result.approved ? "live" : "pending",
    );
  return {
    host,
    start,
    disk,
    invite,
    link,
    access,
    file: path.join(stateDir, LINK_HOST_STATE_FILE),
  };
});

it.effect("a link its owner ends on a full disk is over at once and after a restart", () =>
  Effect.gen(function* () {
    const { host, start, disk, link, access } = yield* fullDiskHosts;
    const ended = yield* link("ended");
    const kept = yield* link("kept");

    disk.full = true;
    yield* host.seam.revokeInvite({ linkId: ended.id });
    assert.strictEqual(yield* access(host, ended.token), "ended");
    assert.strictEqual(yield* access(host, ended.token), "ended");
    assert.strictEqual(yield* access(host, kept.token), "live");
    // Nothing on the disk may bring it back if the app stops now.
    assert.strictEqual(yield* access(yield* start, ended.token), "unknown");

    // The first check after the retry pause once there is room again saves it.
    disk.full = false;
    yield* TestClock.adjust("5 seconds");
    assert.strictEqual(yield* access(host, kept.token), "live");
    const restarted = yield* start;
    assert.strictEqual(yield* access(restarted, ended.token), "ended");
    assert.strictEqual(yield* access(restarted, kept.token), "live");
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a non-full-disk write error keeps link-host.json, throttles retries, clears fileOutlivesLink after removal, and restores unsaved on rollback",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-host-emfile-" });
      let failKind: "none" | "emfile" | "enospc" = "none";
      let writeAttempts = 0;
      let removeAttempts = 0;
      const stateFile = path.join(stateDir, LINK_HOST_STATE_FILE);

      const start = makeLinkHost({
        stateDir,
        endpointOrigin: Effect.succeed("https://relay-host.example.test"),
      }).pipe(
        Effect.provide(layerFixed("on")),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          writeFileString: (file, text, options) =>
            Effect.suspend(() => {
              writeAttempts += 1;
              if (failKind === "emfile") {
                return Effect.fail(
                  PlatformError.systemError({
                    _tag: "Unknown",
                    module: "FileSystem",
                    method: "writeFileString",
                    pathOrDescriptor: file,
                    description: "EMFILE: too many open files",
                  }),
                );
              }
              if (failKind === "enospc") {
                return Effect.fail(
                  PlatformError.systemError({
                    _tag: "WriteZero",
                    module: "FileSystem",
                    method: "writeFileString",
                    pathOrDescriptor: file,
                    description: "ENOSPC: no space left on device",
                  }),
                );
              }
              return fs.writeFileString(file, text, options);
            }),
          remove: (file, options) =>
            Effect.suspend(() => {
              if (file === stateFile) removeAttempts += 1;
              return fs.remove(file, options);
            }),
        }),
      );

      const host = yield* start;
      const makeLive = (name: string) =>
        Effect.gen(function* () {
          const inv = yield* host.seam.createInvite({
            linkId: CommandId.make(name),
            threadId: ThreadId.make(`thread-${name}`),
            audience: "other",
          });
          const secret = parseLinkInviteUrl(inv.inviteUrl)!.secret;
          const { access_token: token } = yield* host.redeemInvite(secret);
          yield* host.seam.approve({ linkId: CommandId.make(inv.shareId) });
          const dev = yield* host.authorizeSocket(token);
          if (typeof dev === "string") return yield* Effect.die("expected device");
          return { shareId: inv.shareId, sessionId: dev.sessionId, token };
        });

      const kept = yield* makeLive("kept");
      const attacker = yield* makeLive("attacker");
      const extra = yield* makeLive("extra");

      // Rollback restores unsaved: failed createInvite does not cause read-only authorizeSocket to write.
      failKind = "emfile";
      const failedInv = yield* host.seam
        .createInvite({
          linkId: CommandId.make("fail-inv"),
          threadId: ThreadId.make("thread-fail"),
          audience: "other",
        })
        .pipe(Effect.result);
      assert.strictEqual(failedInv._tag, "Failure");
      failKind = "none";
      writeAttempts = 0;
      yield* TestClock.adjust("10 seconds");
      const keptAuth = yield* host.authorizeSocket(kept.token);
      assert.strictEqual(typeof keptAuth, "object");
      assert.strictEqual(writeAttempts, 0);

      // EMFILE during peer unlink keeps link-host.json intact, holds in memory, and preserves kept on restart.
      failKind = "emfile";
      writeAttempts = 0;
      removeAttempts = 0;
      yield* host.unlinkFromPeer(attacker.shareId, attacker.sessionId, "unlinked");
      assert.strictEqual(yield* fs.exists(stateFile), true);
      assert.strictEqual(removeAttempts, 0);
      assert.strictEqual(yield* host.authorizeSocket(attacker.token), "ended");
      assert.strictEqual(typeof (yield* host.authorizeSocket(kept.token)), "object");
      // Throttled: immediate checks did not hammer disk with retries.
      assert.strictEqual(writeAttempts, 1);

      // Even if restarted before EMFILE clears, kept is not wiped.
      failKind = "none";
      const restartedBeforeRetry = yield* start;
      assert.strictEqual(
        typeof (yield* restartedBeforeRetry.authorizeSocket(kept.token)),
        "object",
      );

      // Once EMFILE clears and the retry interval passes, the live host persists the ended state.
      yield* TestClock.adjust("5 seconds");
      assert.strictEqual(yield* host.authorizeSocket(attacker.token), "ended");
      const restartedAfterRetry = yield* start;
      assert.strictEqual(yield* restartedAfterRetry.authorizeSocket(attacker.token), "ended");
      assert.strictEqual(typeof (yield* restartedAfterRetry.authorizeSocket(kept.token)), "object");

      // ENOSPC removes link-host.json once, clears fileOutlivesLink, and throttles subsequent retries.
      failKind = "enospc";
      writeAttempts = 0;
      removeAttempts = 0;
      yield* host.unlinkFromPeer(extra.shareId, extra.sessionId, "unlinked");
      assert.strictEqual(yield* fs.exists(stateFile), false);
      assert.strictEqual(removeAttempts, 1);

      writeAttempts = 0;
      removeAttempts = 0;
      assert.strictEqual(typeof (yield* host.authorizeSocket(kept.token)), "object");
      assert.strictEqual(writeAttempts, 0);
      assert.strictEqual(removeAttempts, 0);

      // After cooldown, a single authorizeSocket tries writing at most once and never removes again.
      yield* TestClock.adjust("5 seconds");
      assert.strictEqual(typeof (yield* host.authorizeSocket(kept.token)), "object");
      assert.strictEqual(writeAttempts, 1);
      assert.strictEqual(removeAttempts, 0);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a save that only adds or renews a link on a full disk ends no other link", () =>
  Effect.gen(function* () {
    const { host, start, disk, invite, link, access } = yield* fullDiskHosts;
    const kept = yield* link("kept");
    const open = yield* invite("open");
    const waiting = yield* invite("waiting");
    const { access_token: waitingToken } = yield* host.redeemInvite(waiting.secret);

    disk.full = true;
    assert.strictEqual((yield* Effect.result(invite("new")))._tag, "Failure");
    assert.strictEqual((yield* Effect.result(host.redeemInvite(open.secret)))._tag, "Failure");
    assert.strictEqual(
      (yield* Effect.result(host.seam.approve({ linkId: waiting.id })))._tag,
      "Failure",
    );
    assert.strictEqual(yield* access(host, waitingToken), "pending");
    yield* TestClock.adjust("11 minutes");
    yield* host.recordContact(kept.id, kept.sessionId);
    assert.strictEqual(yield* access(host, kept.token), "live");
    assert.strictEqual(yield* access(yield* start, kept.token), "live");

    disk.full = false;
    yield* host.seam.approve({ linkId: waiting.id });
    yield* host.redeemInvite(open.secret);
    const restarted = yield* start;
    assert.strictEqual(yield* access(restarted, kept.token), "live");
    assert.strictEqual(yield* access(restarted, waitingToken), "live");
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("an invite that runs out on a full disk leaves the saved links alone", () =>
  Effect.gen(function* () {
    const { host, start, disk, invite, link, access } = yield* fullDiskHosts;
    const kept = yield* link("kept");
    yield* invite("runs-out");

    disk.full = true;
    yield* TestClock.adjust("25 hours");
    assert.strictEqual(yield* access(host, kept.token), "live");
    assert.strictEqual(yield* access(yield* start, kept.token), "live");
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a state file the owner puts back is loaded while an ended link waits to be saved", () =>
  Effect.gen(function* () {
    const { host, disk, link, access, file } = yield* fullDiskHosts;
    const fs = yield* FileSystem.FileSystem;
    const kept = yield* link("kept");
    const backup = yield* fs.readFileString(file);
    const ended = yield* link("ended");

    disk.full = true;
    yield* host.seam.revokeInvite({ linkId: ended.id });
    yield* fs.writeFileString(file, backup, { mode: 0o600 });
    disk.full = false;
    assert.strictEqual(yield* access(host, kept.token), "live");
    assert.strictEqual(yield* access(host, ended.token), "unknown");
    assert.strictEqual(yield* fs.readFileString(file), backup);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a link the other computer ends stays over when its request stops halfway", () =>
  Effect.gen(function* () {
    const { host, start, disk, link, access } = yield* fullDiskHosts;
    const ended = yield* link("ended");
    const saving = yield* Deferred.make<void>();
    const saved = yield* Deferred.make<void>();
    disk.saving = Deferred.succeed(saving, undefined).pipe(Effect.andThen(Deferred.await(saved)));

    const request = yield* host
      .unlinkFromPeer(ended.id, ended.sessionId, "unlinked")
      .pipe(Effect.forkScoped);
    yield* Deferred.await(saving);
    const stopping = yield* Fiber.interrupt(request).pipe(Effect.forkScoped);
    yield* Effect.yieldNow;
    yield* Deferred.succeed(saved, undefined);
    yield* Fiber.join(stopping);
    assert.strictEqual(yield* access(yield* start, ended.token), "ended");
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a link ended while the saved links cannot be read stays ended once they can", () =>
  Effect.gen(function* () {
    const { host, link, invite, access, file } = yield* fullDiskHosts;
    const fs = yield* FileSystem.FileSystem;
    const unlinked = yield* link("unlinked");
    const kept = yield* link("kept");
    const cancelled = yield* invite("cancelled");
    const asked = yield* invite("asked");
    yield* host.redeemInvite(asked.secret);
    const saved = yield* fs.readFileString(file);

    yield* fs.writeFileString(file, "{", { mode: 0o600 });
    for (const pressed of [
      host.seam.revokeInvite({ linkId: cancelled.id }),
      host.seam.decline({ linkId: asked.id }),
    ])
      assert.include((yield* Effect.flip(pressed)).message, "link-host.json");
    yield* host.seam.end!({ linkId: unlinked.id, reason: "unlinked" });

    yield* fs.writeFileString(file, saved, { mode: 0o600 });
    assert.strictEqual(yield* access(host, unlinked.token), "ended");
    assert.strictEqual(yield* access(host, kept.token), "live");
    assert.strictEqual((yield* Effect.flip(host.redeemInvite(cancelled.secret))).reason, "ended");
    // Pressed again, both are over without a word.
    yield* host.seam.revokeInvite({ linkId: cancelled.id });
    yield* host.seam.decline({ linkId: asked.id });
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a link ended while the file is unreadable stays ended even when recovering an earlier unsaved end",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-host-outlives-owed-" });
      let readOnly = false;
      let unreadable = false;
      const eio = (method: string, pathOrDescriptor: string) =>
        PlatformError.systemError({
          _tag: "Unknown",
          module: "FileSystem",
          method,
          pathOrDescriptor,
          description: "EIO: i/o error",
        });
      const start = makeLinkHost({
        stateDir,
        endpointOrigin: Effect.succeed("https://relay-host.example.test"),
      }).pipe(
        Effect.provide(layerFixed("on")),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          stat: (file) =>
            Effect.suspend(() => (unreadable ? Effect.fail(eio("stat", file)) : fs.stat(file))),
          writeFileString: (file, data, options) =>
            Effect.suspend(() =>
              readOnly
                ? Effect.fail(eio("writeFileString", file))
                : fs.writeFileString(file, data, options),
            ),
        }),
      );
      const host = yield* start;
      const makeApproved = Effect.fnUntraced(function* (name: string) {
        const invite = yield* host.seam.createInvite({
          linkId: CommandId.make(name),
          threadId: ThreadId.make(`thread-${name}`),
          audience: "other",
        });
        const { access_token: token } = yield* host.redeemInvite(
          parseLinkInviteUrl(invite.inviteUrl)!.secret,
        );
        const id = CommandId.make(invite.shareId);
        yield* host.seam.approve({ linkId: id });
        return { id, token };
      });
      const first = yield* makeApproved("first");
      const second = yield* makeApproved("second");
      const kept = yield* makeApproved("kept");

      // Non-disk-full save failure leaves fileOutlivesLink = true with the same policyStamp.
      readOnly = true;
      yield* host.seam.revokeInvite({ linkId: first.id });

      // Then the file becomes temporarily unreadable and a second link is ended while locked down.
      unreadable = true;
      assert.strictEqual(yield* host.authorizeSocket(second.token), "unknown");
      assert.include(
        (yield* Effect.flip(host.seam.revokeInvite({ linkId: second.id }))).message,
        "link-host.json",
      );

      // File returns with the same stamp and is writable again: both ends must hold.
      unreadable = false;
      readOnly = false;
      assert.strictEqual(yield* host.authorizeSocket(first.token), "ended");
      assert.strictEqual(yield* host.authorizeSocket(second.token), "ended");
      assert.isObject(yield* host.authorizeSocket(kept.token));
      assert.strictEqual(yield* (yield* start).authorizeSocket(second.token), "ended");
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("switching links off while the saved links cannot be read ends them all", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-host-off-" });
    const file = path.join(stateDir, LINK_HOST_STATE_FILE);
    const start = (state: "on" | "off") =>
      makeLinkHost({
        stateDir,
        endpointOrigin: Effect.succeed("https://relay-host.example.test"),
      }).pipe(Effect.provide(layerFixed(state)));
    const invite = yield* (yield* start("on")).seam.createInvite({
      linkId: CommandId.make("link-off"),
      threadId: ThreadId.make("thread-off"),
      audience: "other",
    });
    const saved = yield* fs.readFileString(file);
    yield* fs.writeFileString(file, "{", { mode: 0o600 });
    const off = yield* start("off");
    yield* fs.writeFileString(file, saved, { mode: 0o600 });
    yield* off.anyLiveLink;

    const secret = parseLinkInviteUrl(invite.inviteUrl)!.secret;
    const refused = yield* Effect.flip((yield* start("on")).redeemInvite(secret));
    assert.strictEqual(refused.reason, "invalid");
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

it.effect(
  "LinkHost fails closed when link-host.json cannot be checked at start, preserving revocation and saved links",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-host-boot-emfile-" });
      const stateFile = path.join(stateDir, LINK_HOST_STATE_FILE);

      // 1. Seed a real approved link on disk.
      const seeded = yield* makeLinkHost({
        stateDir,
        endpointOrigin: Effect.succeed("https://relay-host.example.test"),
      }).pipe(Effect.provide(layerFixed("on")));
      const inv = yield* seeded.seam.createInvite({
        linkId: CommandId.make("kept-link"),
        threadId: ThreadId.make("thread-kept"),
        audience: "other",
      });
      const secret = parseLinkInviteUrl(inv.inviteUrl)!.secret;
      const { access_token: token } = yield* seeded.redeemInvite(secret);
      yield* seeded.seam.approve({ linkId: CommandId.make(inv.shareId) });
      assert.strictEqual(typeof (yield* seeded.authorizeSocket(token)), "object");

      const emfile = (method: string, file: string) =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "Unknown",
            module: "FileSystem",
            method,
            pathOrDescriptor: file,
            description: "EMFILE: too many open files",
          }),
        );

      // 2. Restart with EMFILE on exists/stat/read while links are on: createInvite must fail
      // closed instead of overwriting link-host.json and wiping the existing link.
      let busy = true;
      const busyFs: FileSystem.FileSystem = {
        ...fs,
        exists: (file) =>
          Effect.suspend(() =>
            busy && file === stateFile ? emfile("access", file) : fs.exists(file),
          ),
        stat: (file) =>
          Effect.suspend(() => (busy && file === stateFile ? emfile("stat", file) : fs.stat(file))),
        readFileString: (file, encoding) =>
          Effect.suspend(() =>
            busy && file === stateFile
              ? emfile("readFile", file)
              : fs.readFileString(file, encoding),
          ),
      };
      const hostWhileBusy = yield* makeLinkHost({
        stateDir,
        endpointOrigin: Effect.succeed("https://relay-host.example.test"),
      }).pipe(
        Effect.provide(layerFixed("on")),
        Effect.provideService(FileSystem.FileSystem, busyFs),
      );

      const createWhileBusy = yield* hostWhileBusy.seam
        .createInvite({
          linkId: CommandId.make("new-link"),
          threadId: ThreadId.make("thread-new"),
          audience: "other",
        })
        .pipe(Effect.result);
      assert.strictEqual(createWhileBusy._tag, "Failure");
      assert.include(yield* fs.readFileString(stateFile), inv.shareId);

      // 3. Restart with EMFILE on exists/stat/read while links are switched OFF: startup endAll
      // must queue and revoke the saved link as soon as EMFILE clears, never resurrecting it.
      busy = true;
      const hostSwitchedOff = yield* makeLinkHost({
        stateDir,
        endpointOrigin: Effect.succeed("https://relay-host.example.test"),
      }).pipe(
        Effect.provide(layerFixed("off")),
        Effect.provideService(FileSystem.FileSystem, busyFs),
      );
      busy = false;
      // Once disk access recovers and links are checked, the owed revocation runs and wipes it.
      assert.strictEqual(yield* hostSwitchedOff.authorizeSocket(token), "unknown");
      // Even after turning links back on in a fresh host, the link must stay revoked on disk.
      const reopened = yield* makeLinkHost({
        stateDir,
        endpointOrigin: Effect.succeed("https://relay-host.example.test"),
      }).pipe(Effect.provide(layerFixed("on")));
      assert.strictEqual(yield* reopened.authorizeSocket(token), "unknown");
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect.each([
  { when: "at start", early: true },
  { when: "later", early: false },
])("links work again after one failed look $when for a file that was never there", ({ early }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-host-never-" });
    const stateFile = path.join(stateDir, LINK_HOST_STATE_FILE);
    let busy = early;
    const emfile = Effect.fail(
      PlatformError.systemError({
        _tag: "Unknown",
        module: "FileSystem",
        method: "stat",
        pathOrDescriptor: stateFile,
        description: "EMFILE: too many open files",
      }),
    );
    const host = yield* makeLinkHost({
      stateDir,
      endpointOrigin: Effect.succeed("https://relay-host.example.test"),
    }).pipe(
      Effect.provide(layerFixed("on")),
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        exists: (file) =>
          Effect.suspend(() => (busy && file === stateFile ? emfile : fs.exists(file))),
        stat: (file) => Effect.suspend(() => (busy && file === stateFile ? emfile : fs.stat(file))),
      }),
    );
    busy = true;
    const invite = host.seam
      .createInvite({
        linkId: CommandId.make("first-link"),
        threadId: ThreadId.make("thread-new"),
        audience: "other",
      })
      .pipe(Effect.result);
    assert.strictEqual((yield* invite)._tag, "Failure");
    busy = false;
    assert.strictEqual((yield* invite)._tag, "Success");
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "LinkHost fails closed when stat fails at boot even if read succeeds, and stays closed if an observed unreadable file is deleted",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-host-boot-stat-" });
      const stateFile = path.join(stateDir, LINK_HOST_STATE_FILE);

      const seeded = yield* makeLinkHost({
        stateDir,
        endpointOrigin: Effect.succeed("https://relay-host.example.test"),
      }).pipe(Effect.provide(layerFixed("on")));
      const inv = yield* seeded.seam.createInvite({
        linkId: CommandId.make("kept-link"),
        threadId: ThreadId.make("thread-kept"),
        audience: "other",
      });
      const secret = parseLinkInviteUrl(inv.inviteUrl)!.secret;
      const { access_token: token } = yield* seeded.redeemInvite(secret);
      yield* seeded.seam.approve({ linkId: CommandId.make(inv.shareId) });

      const emfile = (method: string) =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "Unknown",
            module: "FileSystem",
            method,
            pathOrDescriptor: stateFile,
            description: "EMFILE: too many open files",
          }),
        );

      // 1a. stat fails at boot while readFileString succeeds: deleting link-host.json before stat
      //     recovers must NEVER leave the link authorized in memory.
      let failStat = true;
      const statFailedThenDeleted = yield* makeLinkHost({
        stateDir,
        endpointOrigin: Effect.succeed("https://relay-host.example.test"),
      }).pipe(
        Effect.provide(layerFixed("on")),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          stat: (file) =>
            Effect.suspend(() => (failStat && file === stateFile ? emfile("stat") : fs.stat(file))),
        }),
      );
      const savedState = yield* fs.readFileString(stateFile);
      assert.strictEqual(yield* statFailedThenDeleted.authorizeSocket(token), "unknown");
      yield* fs.remove(stateFile);
      failStat = false;
      assert.strictEqual(yield* statFailedThenDeleted.authorizeSocket(token), "unknown");

      // 1b. Once the file is intact and stat recovers, the owner's working link works again.
      yield* fs.writeFileString(stateFile, savedState, { mode: 0o600 });
      failStat = true;
      const statFailedAtBoot = yield* makeLinkHost({
        stateDir,
        endpointOrigin: Effect.succeed("https://relay-host.example.test"),
      }).pipe(
        Effect.provide(layerFixed("on")),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          stat: (file) =>
            Effect.suspend(() => (failStat && file === stateFile ? emfile("stat") : fs.stat(file))),
        }),
      );
      assert.strictEqual(yield* statFailedAtBoot.authorizeSocket(token), "unknown");
      failStat = false;
      assert.isObject(yield* statFailedAtBoot.authorizeSocket(token));

      // 2. stat succeeds at boot (proving a file exists) while readFileString fails:
      //    if that file is then deleted, recovery must NOT mistake it for "never existed".
      let failRead = true;
      const readFailedAtBoot = yield* makeLinkHost({
        stateDir,
        endpointOrigin: Effect.succeed("https://relay-host.example.test"),
      }).pipe(
        Effect.provide(layerFixed("on")),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readFileString: (file, encoding) =>
            Effect.suspend(() =>
              failRead && file === stateFile
                ? emfile("readFile")
                : fs.readFileString(file, encoding),
            ),
        }),
      );
      yield* fs.remove(stateFile);
      failRead = false;
      const inviteAfterDelete = yield* readFailedAtBoot.seam
        .createInvite({
          linkId: CommandId.make("after-delete"),
          threadId: ThreadId.make("thread-after-delete"),
          audience: "other",
        })
        .pipe(Effect.result);
      assert.strictEqual(inviteAfterDelete._tag, "Failure");
      assert.strictEqual(yield* readFailedAtBoot.authorizeSocket(token), "unknown");
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
