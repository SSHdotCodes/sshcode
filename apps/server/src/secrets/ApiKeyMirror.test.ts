import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../config.ts";
import * as ApiKeyStore from "./ApiKeyStore.ts";
import * as ApiKeyVault from "./ApiKeyVault.ts";
import { seal, open } from "./ApiKeyMirror.ts";
import type { Writer } from "./ApiKeyLedger.ts";

const fixt = "throwaway-secret-qa-31";
const example = {
  name: "QA_TOOL_KEY",
  label: "Example",
  threadId: ThreadId.make("fixture"),
  value: Redacted.make(fixt),
  scope: "all" as const,
  expiresAt: null,
};
it.effect("authenticates the encrypted batch and its sender without errors echoing payloads", () =>
  Effect.gen(function* () {
    const key = Redacted.make(Buffer.alloc(32, 7).toString("base64url"));
    const wrong = Redacted.make(Buffer.alloc(32, 8).toString("base64url"));
    const token = yield* seal(key, "Remote", []);
    assert.deepEqual(yield* open(key, "Remote", token), []);
    for (const call of [
      open(key, "Mac", token),
      open(key, "Remote", token.slice(0, -6)),
      open(wrong, "Remote", token),
      open(key, "Remote", fixt),
    ]) {
      const error = yield* call.pipe(Effect.flip);
      assert.equal(error.reason, "storage");
      assert.isFalse(JSON.stringify(error).includes(fixt));
    }
  }),
);
it.effect(
  "encrypted mailboxes confirm each revision, work without a network, and retain no enrollment after adoption",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const machine = (name: Writer) =>
        Effect.gen(function* () {
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "api-key-exchange-test-" });
          const store = yield* Effect.provide(
            ApiKeyStore.ApiKeyStore,
            ApiKeyStore.layerForDevice(name).pipe(
              Layer.provide(Layer.fresh(ApiKeyVault.layerMemory)),
              Layer.provide(ServerConfig.layerTest(dir, dir)),
            ),
          );
          return { store, mirror: store.mirror!, files: dir + "/userdata/secrets/" };
        });
      const mac = yield* machine("Mac"),
        remote = yield* machine("Remote");
      const saved = yield* mac.store.save(example);
      let stamp = "";
      const send = (enroll: boolean) =>
        Effect.gen(function* () {
          const batch = yield* mac.mirror.mac(enroll ? "" : stamp);
          assert.isFalse(JSON.stringify(batch).includes(fixt));
          if (batch.enrollment)
            yield* fs.writeFileString(
              remote.files + "api-key-enroll.bin",
              "fixture:" + Redacted.value(batch.enrollment),
              { mode: 0o600 },
            );
          yield* fs.writeFileString(remote.files + "api-key-in.bin", batch.box, { mode: 0o600 });
          yield* remote.mirror.remote;
          const outbound = yield* fs.readFileString(remote.files + "api-key-out.bin");
          assert.isFalse(outbound.includes(fixt));
          stamp =
            JSON.parse(Buffer.from(outbound.split(".")[0]!, "base64url").toString("utf8")).kid +
            ":";
          yield* mac.mirror.accept(outbound);
        });
      yield* fs.makeDirectory(remote.files, { recursive: true, mode: 0o700 });
      // Exercise retirement of the matching legacy file through the receiver too.
      const legacyName = remote.files + ApiKeyStore.copiedApiKeySecretName(saved) + ".bin";
      const legacyIndex = remote.files + ApiKeyStore.COPIED_API_KEYS_SECRET + ".bin";
      yield* fs.writeFileString(legacyIndex, JSON.stringify([saved]), { mode: 0o600 });
      yield* fs.writeFileString(legacyName, "fixture", { mode: 0o600 });
      yield* send(true);
      assert.isUndefined(mac.store.browserPeer);
      assert.isDefined(remote.store.browserPeer);
      yield* Effect.promise(() =>
        remote.store.browserPeer!.update("default", {
          read: async () => [
            {
              name: "auth",
              value: "test-browser",
              secure: true,
              httpOnly: true,
              path: "/",
              domain: "www.example.com",
              sameSite: "Strict",
              expires: 4_000_000_000,
            },
          ],
          apply: async () => {},
        }),
      );
      const browserBox = yield* fs.readFileString(remote.files + "preview-out.bin");
      assert.isFalse(browserBox.includes("test-browser"));
      assert.isFalse(browserBox.includes("example.com"));
      assert.isFalse(yield* fs.exists(legacyIndex));
      assert.isFalse(yield* fs.exists(legacyName));
      assert.isFalse(yield* fs.exists(remote.files + "api-key-enroll.bin"));
      assert.sameMembers([...(yield* mac.store.list())[0]!.devices!], ["Mac", "Remote"]);
      assert.isTrue(Redacted.value((yield* remote.store.shared(example.name))!) === fixt);
      // Pass both choices through the real encrypted packets, including the
      // unchanged key ID and the return trip with no value rotation.
      const projectKey = { provider: "OPENAI_API_KEY", note: "For the test project" };
      yield* mac.store.manage({
        action: "assign",
        id: saved.id,
        replaceId: null,
        previous: null,
        projectKey,
      });
      yield* send(false);
      const copied = (yield* remote.store.list())[0]!;
      assert.deepStrictEqual(copied.projectKey, projectKey);
      assert.equal(copied.id, saved.id);
      const edited = { ...projectKey, note: "For the second project" };
      yield* remote.store.manage({
        action: "assign",
        id: saved.id,
        replaceId: null,
        previous: projectKey,
        projectKey: edited,
        expiry: { previous: null, expiresAt: 86_400_000 },
      });
      yield* send(false);
      const returned = (yield* mac.store.list())[0]!;
      assert.deepStrictEqual(returned.projectKey, edited);
      assert.equal(returned.expiresAt, 86_400_000);
      yield* send(false);
      assert.sameMembers([...(yield* remote.store.list())[0]!.devices!], ["Mac", "Remote"]);
      yield* remote.store.remove(saved.id);
      yield* send(false);
      assert.lengthOf(yield* mac.store.list(), 0);
      yield* remote.store.save({ ...example, name: "FROM_REMOTE" });
      yield* send(false);
      assert.isTrue(Redacted.value((yield* mac.store.shared("FROM_REMOTE"))!) === fixt);
      yield* send(false);
      assert.sameMembers([...(yield* remote.store.list())[0]!.devices!], ["Mac", "Remote"]);
      // Mac Keychain reset with Remote's prior outbox still on disk. Only
      // a replacement offer matching its authenticated packet is adopted.
      const fresh = yield* machine("Mac");
      const renewed = yield* fresh.mirror.mac(stamp);
      assert.isDefined(renewed.enrollment);
      const offer = remote.files + "api-key-enroll.bin";
      yield* fs.writeFileString(offer, "fixture:" + Redacted.value(renewed.enrollment!), {
        mode: 0o600,
      });
      assert.equal((yield* remote.mirror.remote.pipe(Effect.flip)).reason, "storage");
      yield* fs.writeFileString(remote.files + "api-key-in.bin", renewed.box, { mode: 0o600 });
      yield* remote.mirror.remote;
      const rewrapped = yield* fs.readFileString(remote.files + "preview-out.bin");
      assert.notEqual(rewrapped, browserBox);
      assert.isFalse(rewrapped.includes("test-browser"));
      assert.isFalse(yield* fs.exists(offer));
      yield* fresh.mirror.accept(yield* fs.readFileString(remote.files + "api-key-out.bin"));
      assert.isTrue(Redacted.value((yield* fresh.store.shared("FROM_REMOTE"))!) === fixt);
      // Re-enroll again with a write from *two* keys ago on disk.
      const renewedAgain = yield* (yield* machine("Mac")).mirror.mac("");
      yield* fs.writeFileString(remote.files + "preview-out.bin", browserBox, { mode: 0o600 });
      yield* fs.writeFileString(offer, "fixture:" + Redacted.value(renewedAgain.enrollment!), {
        mode: 0o600,
      });
      yield* fs.writeFileString(remote.files + "api-key-in.bin", renewedAgain.box, { mode: 0o600 });
      yield* remote.mirror.remote;
      assert.isFalse(yield* fs.exists(remote.files + "preview-out.bin"));
      assert.isFalse(yield* fs.exists(offer));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

it.effect(
  "protects enrollment against orphan/malformed offers, substring-spoofed stamps, and heals corrupt outboxes",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const makeMachine = (name: Writer) =>
        Effect.gen(function* () {
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "api-key-mirror-guard-" });
          const store = yield* Effect.provide(
            ApiKeyStore.ApiKeyStore,
            ApiKeyStore.layerForDevice(name).pipe(
              Layer.provide(Layer.fresh(ApiKeyVault.layerMemory)),
              Layer.provide(ServerConfig.layerTest(dir, dir)),
            ),
          );
          return { store, mirror: store.mirror!, files: dir + "/userdata/secrets/" };
        });
      const mac = yield* makeMachine("Mac");
      const remote = yield* makeMachine("Remote");
      yield* fs.makeDirectory(remote.files, { recursive: true, mode: 0o700 });

      // Chat-only keys never leave Mac in sealed batches or legacy migration payloads.
      yield* mac.store.save({ ...example, scope: "chat", name: "CHAT_SECRET_ONLY" });
      const initial = yield* mac.mirror.mac("previous:");
      assert.isDefined(initial.enrollment);
      assert.isDefined(initial.previous);
      assert.lengthOf(Redacted.value(initial.previous!), 0);
      assert.deepEqual(yield* open(initial.enrollment!, "Mac", initial.box), []);

      // Enrollment offer alone (without api-key-in.bin) is not adopted.
      yield* fs.writeFileString(
        remote.files + "api-key-enroll.bin",
        "fixture:" + Redacted.value(initial.enrollment!),
        { mode: 0o600 },
      );
      yield* remote.mirror.remote;
      assert.isTrue(yield* fs.exists(remote.files + "api-key-enroll.bin"));
      assert.isFalse(yield* fs.exists(remote.files + "api-key-out.bin"));

      // Malformed enrollment key (not canonical 43-char base64url) fails without echoing value.
      yield* fs.writeFileString(remote.files + "api-key-in.bin", initial.box, { mode: 0o600 });
      yield* fs.writeFileString(remote.files + "api-key-enroll.bin", "fixture:short-bad-key", {
        mode: 0o600,
      });
      const badEnroll = yield* remote.mirror.remote.pipe(Effect.flip);
      assert.equal(badEnroll.reason, "storage");
      assert.isFalse(JSON.stringify(badEnroll).includes("short-bad-key"));

      // Complete valid enrollment.
      yield* fs.writeFileString(
        remote.files + "api-key-enroll.bin",
        "fixture:" + Redacted.value(initial.enrollment!),
        { mode: 0o600 },
      );
      yield* remote.mirror.remote;
      const out = yield* fs.readFileString(remote.files + "api-key-out.bin");
      const kid = JSON.parse(Buffer.from(out.split(".")[0]!, "base64url").toString("utf8"))
        .kid as string;

      // Exact stamp kid matching: substring-spoofed stamp still triggers enrollment.
      assert.isUndefined((yield* mac.mirror.mac(`${kid}:123-456`)).enrollment);
      assert.isUndefined((yield* mac.mirror.mac(`previous:${kid}:123-456`)).enrollment);
      assert.isDefined((yield* mac.mirror.mac(`000000000000000000000000:123-${kid}:`)).enrollment);
      assert.isDefined((yield* mac.mirror.mac(`previous:previous:${kid}:123-456`)).enrollment);

      // Corrupted/truncated api-key-out.bin is automatically re-sealed on next remote tick.
      yield* fs.writeFileString(remote.files + "api-key-out.bin", "corrupted-outbox", {
        mode: 0o600,
      });
      yield* remote.mirror.remote;
      const healed = yield* fs.readFileString(remote.files + "api-key-out.bin");
      assert.notEqual(healed, "corrupted-outbox");
      assert.deepEqual(yield* open(initial.enrollment!, "Remote", healed), []);

      // Unenrolled Remote without an offer clears leftover api-key-out.bin to request re-enrollment.
      const resetRemote = yield* makeMachine("Remote");
      yield* fs.makeDirectory(resetRemote.files, { recursive: true, mode: 0o700 });
      yield* fs.writeFileString(resetRemote.files + "api-key-out.bin", out, { mode: 0o600 });
      yield* resetRemote.mirror.remote;
      assert.isFalse(yield* fs.exists(resetRemote.files + "api-key-out.bin"));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

it.effect(
  "retires rotated, expired, and shortened-expiry legacy files so offline expiry cannot resurrect them",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dirMac = yield* fs.makeTempDirectoryScoped({ prefix: "api-key-legacy-mac-" });
      const dirRemote = yield* fs.makeTempDirectoryScoped({ prefix: "api-key-legacy-remote-" });
      const macVault = yield* ApiKeyVault.ApiKeyVault.pipe(
        Effect.provide(Layer.fresh(ApiKeyVault.layerMemory)),
      );
      const openMac = (machine?: Writer) =>
        ApiKeyStore.ApiKeyStore.pipe(
          Effect.provide(
            ApiKeyStore.layerForDevice(machine).pipe(
              Layer.provide(Layer.succeed(ApiKeyVault.ApiKeyVault, macVault)),
              Layer.provide(ServerConfig.layerTest(dirMac, dirMac)),
            ),
          ),
        );
      // Pre-upgrade Mac key becomes macManaged on upgrade, then rotates and shortens expiry.
      const preMac = yield* openMac();
      const orig = yield* preMac.save({
        ...example,
        name: "LEGACY_ROTATED_KEY",
        expiresAt: null,
        value: Redacted.make("old-legacy-value"),
      });
      const mac = yield* openMac("Mac");
      const rotated = yield* mac.save({
        ...example,
        name: "LEGACY_ROTATED_KEY",
        expiresAt: 10_000,
        value: Redacted.make("new-short-expiry-value"),
      });
      yield* mac.updateExpiry({ id: rotated.id, expiresAt: 10_000 });
      const binding = { provider: "ANTHROPIC_API_KEY" };
      yield* mac.manage({
        action: "assign",
        id: rotated.id,
        previous: null,
        replaceId: null,
        projectKey: binding,
      });

      const remote = yield* ApiKeyStore.ApiKeyStore.pipe(
        Effect.provide(
          ApiKeyStore.layerForDevice("Remote").pipe(
            Layer.provide(Layer.fresh(ApiKeyVault.layerMemory)),
            Layer.provide(ServerConfig.layerTest(dirRemote, dirRemote)),
          ),
        ),
      );
      const remoteFiles = dirRemote + "/userdata/secrets/";
      yield* fs.makeDirectory(remoteFiles, { recursive: true, mode: 0o700 });
      const expiredLegacy = {
        id: "legacy-already-expired",
        name: "EXPIRED_LEGACY_KEY",
        label: "Expired",
        scope: "all" as const,
        threadId: null,
        createdAt: 1,
        expiresAt: 500,
      };
      const uncoveredLegacy = {
        id: "legacy-still-pending",
        name: "PENDING_LEGACY_KEY",
        label: "Pending",
        scope: "all" as const,
        threadId: null,
        createdAt: 1,
        expiresAt: null,
      };
      const origFile = remoteFiles + ApiKeyStore.copiedApiKeySecretName(orig) + ".bin";
      const expiredFile = remoteFiles + ApiKeyStore.copiedApiKeySecretName(expiredLegacy) + ".bin";
      const uncoveredFile =
        remoteFiles + ApiKeyStore.copiedApiKeySecretName(uncoveredLegacy) + ".bin";
      const indexFile = remoteFiles + ApiKeyStore.COPIED_API_KEYS_SECRET + ".bin";
      yield* fs.writeFileString(indexFile, JSON.stringify([orig, expiredLegacy, uncoveredLegacy]), {
        mode: 0o600,
      });
      yield* fs.writeFileString(origFile, "old-legacy-value", { mode: 0o600 });
      yield* fs.writeFileString(expiredFile, "expired-legacy-value", { mode: 0o600 });
      yield* fs.writeFileString(uncoveredFile, "pending-legacy-value", { mode: 0o600 });

      yield* TestClock.adjust(1_000);
      const batch = yield* mac.mirror!.mac("previous:");
      yield* fs.writeFileString(
        remoteFiles + "api-key-enroll.bin",
        "fixture:" + Redacted.value(batch.enrollment!),
        { mode: 0o600 },
      );
      yield* fs.writeFileString(remoteFiles + "api-key-in.bin", batch.box, { mode: 0o600 });
      yield* remote.mirror!.remote;

      // Both the rotated key's old plaintext file and the expired legacy value file are retired immediately.
      const managed = (yield* remote.manage({ action: "list" })).find((k) => k.id === rotated.id);
      assert.isTrue(managed?.originalMacCopy);
      assert.deepStrictEqual(managed?.projectKey, binding);
      assert.equal(
        (yield* remote.redeem(yield* remote.prepare(binding.provider, example.threadId))).item.id,
        rotated.id,
      );
      assert.equal(
        (yield* remote
          .manage({
            action: "assign",
            id: rotated.id,
            previous: binding,
            replaceId: null,
            projectKey: null,
          })
          .pipe(Effect.flip)).reason,
        "invalid_project",
      );
      assert.isFalse(yield* fs.exists(origFile));
      assert.isFalse(yield* fs.exists(expiredFile));
      // Uncovered legacy key stays until Mac finishes retire handoff.
      assert.isTrue(yield* fs.exists(uncoveredFile));
      assert.isTrue(yield* fs.exists(indexFile));
      assert.equal(
        Redacted.value((yield* remote.shared("LEGACY_ROTATED_KEY"))!),
        "new-short-expiry-value",
      );

      // Now Mac goes offline and time passes the shortened expiry: Remote MUST NOT resurrect the old legacy key!
      yield* TestClock.adjust(10_000);
      assert.isUndefined(yield* remote.shared("LEGACY_ROTATED_KEY"));
      assert.isUndefined(yield* remote.shared("EXPIRED_LEGACY_KEY"));

      // When only covered + expired rows remain in legacy index, the entire index is retired cleanly.
      yield* fs.writeFileString(indexFile, JSON.stringify([orig, expiredLegacy]), { mode: 0o600 });
      yield* fs.writeFileString(origFile, "old-legacy-value", { mode: 0o600 });
      const nextBatch = yield* mac.mirror!.mac("");
      yield* fs.writeFileString(remoteFiles + "api-key-in.bin", nextBatch.box, { mode: 0o600 });
      yield* remote.mirror!.remote;
      assert.isFalse(yield* fs.exists(origFile));
      assert.isFalse(yield* fs.exists(indexFile));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

it.effect("a key whose value one or both computers lost does not hold back the others", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const machine = (name: Writer) =>
      Effect.gen(function* () {
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "api-key-lost-test-" });
        const inner = yield* ApiKeyVault.ApiKeyVault.pipe(
          Effect.provide(Layer.fresh(ApiKeyVault.layerMemory)),
        );
        const state = { locked: false };
        const vault = ApiKeyVault.ApiKeyVault.of({
          ...inner,
          get: (id) =>
            Effect.suspend(() => (state.locked ? Effect.succeed(undefined) : inner.get(id))),
        });
        const store = yield* ApiKeyStore.ApiKeyStore.pipe(
          Effect.provide(
            ApiKeyStore.layerForDevice(name).pipe(
              Layer.provide(Layer.succeed(ApiKeyVault.ApiKeyVault, vault)),
              Layer.provide(ServerConfig.layerTest(dir, dir)),
            ),
          ),
        );
        return { store, mirror: store.mirror!, vault, state, files: dir + "/userdata/secrets/" };
      });
    const mac = yield* machine("Mac");
    const remote = yield* machine("Remote");
    yield* fs.makeDirectory(remote.files, { recursive: true, mode: 0o700 });
    const outbox = remote.files + "api-key-out.bin";
    let stamp = "";
    const exchange = Effect.gen(function* () {
      const batch = yield* mac.mirror.mac(stamp);
      if (batch.enrollment)
        yield* fs.writeFileString(
          remote.files + "api-key-enroll.bin",
          "fixture:" + Redacted.value(batch.enrollment),
          { mode: 0o600 },
        );
      yield* fs.writeFileString(remote.files + "api-key-in.bin", batch.box, { mode: 0o600 });
      yield* remote.mirror.remote;
      const box = yield* fs.readFileString(outbox);
      stamp = JSON.parse(Buffer.from(box.split(".")[0]!, "base64url").toString("utf8")).kid + ":";
      yield* mac.mirror.accept(box);
      return batch.revision;
    });
    const reads = (store: typeof mac.store, name: string) =>
      store.shared(name).pipe(Effect.map((value) => value !== undefined && Redacted.value(value)));
    const lost = yield* mac.store.save({ ...example, name: "LOST_KEY" });
    yield* exchange;

    // Gone on the Mac alone: Remote's copy brings it back.
    yield* mac.vault.remove(lost.id);
    yield* exchange;
    assert.equal(yield* reads(mac.store, "LOST_KEY"), fixt);

    // Gone on both: every other key still travels, in both directions.
    yield* mac.vault.remove(lost.id);
    yield* remote.vault.remove(lost.id);
    yield* mac.store.save({ ...example, name: "FROM_MAC" });
    yield* remote.store.save({ ...example, name: "FROM_REMOTE" });
    const revision = yield* exchange;
    assert.equal(yield* reads(remote.store, "FROM_MAC"), fixt);
    assert.equal(yield* reads(mac.store, "FROM_REMOTE"), fixt);
    assert.isTrue((yield* mac.store.list()).some((key) => key.name === "LOST_KEY"));
    // It counts as sent, so neither side packs and sends again and again.
    assert.include(revision, "LOST_KEY");
    const packed = yield* fs.readFileString(outbox);
    yield* remote.mirror.remote;
    assert.equal(yield* fs.readFileString(outbox), packed);

    // A locked keychain shows nothing at all. That sends nothing, instead of a list without keys.
    mac.state.locked = true;
    assert.equal((yield* mac.mirror.mac(stamp).pipe(Effect.flip)).reason, "storage");
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);
