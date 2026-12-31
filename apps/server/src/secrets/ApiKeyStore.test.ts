import * as ApiKeyStore from "./ApiKeyStore.ts";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- mkfifo has no Node API; the test makes one.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- ToolGate guards Node duplex streams directly.
import * as NodeStream from "node:stream";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ApiKeyError, ApiKeyManageInput, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { apiKeyProvider } from "./ApiKeyProvider.ts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as ProviderHostLive from "../provider/ProviderHostLive.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ApiKeyVault from "./ApiKeyVault.ts";
import {
  registerThreadLinkAndLineageCheck,
  unregisterThreadLinkAndLineageCheck,
} from "../bots/botsRuntime.ts";

const thread = ThreadId.make("chat-one");
const other = ThreadId.make("chat-two");
const fake = "obviously-fake-api-key-for-tests";
const decodeSave = Schema.decodeUnknownSync(ApiKeyManageInput);
const encodeSave = Schema.encodeSync(ApiKeyManageInput);
const withStore = <A, E, R>(
  body: (
    store: ApiKeyStore.ApiKeyStore["Service"],
    directory: string,
    removed: Queue.Queue<string>,
  ) => Effect.Effect<A, E, R>,
  beforeGet: () => Effect.Effect<void, ApiKeyError> = () => Effect.void,
  afterSet: () => Effect.Effect<void, ApiKeyError> = () => Effect.void,
  beforeRemove: () => Effect.Effect<void, ApiKeyError> = () => Effect.void,
  machine?: "Mac" | "Remote",
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const removed = yield* Queue.unbounded<string>();
    const vault = Layer.effect(
      ApiKeyVault.ApiKeyVault,
      Effect.gen(function* () {
        const inner = yield* ApiKeyVault.ApiKeyVault;
        return ApiKeyVault.ApiKeyVault.of({
          ...inner,
          get: (id) => beforeGet().pipe(Effect.andThen(inner.get(id))),
          set: (id, value) => inner.set(id, value).pipe(Effect.andThen(Effect.suspend(afterSet))),
          remove: (id) =>
            Effect.suspend(beforeRemove).pipe(
              Effect.andThen(inner.remove(id)),
              Effect.tap(() => Queue.offer(removed, id)),
            ),
        });
      }),
    ).pipe(Layer.provide(ApiKeyVault.layerMemory));
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "sshcode-api-key-test-" });
    return yield* Effect.gen(function* () {
      return yield* body(yield* ApiKeyStore.ApiKeyStore, `${directory}/userdata`, removed);
    }).pipe(
      Effect.provide(
        ApiKeyStore.layerForDevice(machine).pipe(
          Layer.provide(vault),
          Layer.provideMerge(ServerConfig.layerTest(directory, directory)),
        ),
      ),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped);

const save = (
  store: ApiKeyStore.ApiKeyStore["Service"],
  scope: "chat" | "all",
  expiresAt: number | null = null,
) =>
  store.save({
    name: "FAKE_API_KEY",
    label: "Fake service",
    scope,
    threadId: thread,
    expiresAt,
    value: Redacted.make(fake),
  });

it.effect(
  "saves from owner Settings, rotates only the selected entry and rejects stale updates",
  () =>
    withStore((store, dir) =>
      Effect.gen(function* () {
        const enter = (replaceId: string | null, value: string) =>
          store.manage(
            decodeSave(
              encodeSave({
                action: "save",
                name: "FAKE_API_KEY",
                secret: Redacted.make(value),
                replaceId,
              }),
            ),
          );
        const chat = yield* save(store, "chat");
        const created = yield* enter(null, fake);
        const initial = created.find((item) => item.scope === "all")!;
        assert.equal(initial.threadId, null);
        assert.equal(initial.expiresAt, null);
        assert.notInclude(JSON.stringify(created), fake);
        assert.equal((yield* enter(chat.id, "wrong").pipe(Effect.flip)).reason, "unavailable");
        assert.equal((yield* enter(null, "collision").pipe(Effect.flip)).reason, "unavailable");
        yield* store.updateExpiry({ id: initial.id, expiresAt: 10000 });
        const next = yield* enter(initial.id, "another-test-value");
        const after = next.find((item) => item.scope === "all")!;
        assert.notEqual(initial.id, after.id);
        assert.equal(after.expiresAt, 10000);
        assert.equal((yield* enter(initial.id, "old").pipe(Effect.flip)).reason, "unavailable");
        assert.isTrue(
          Redacted.value((yield* store.shared(initial.name))!) === "another-test-value",
        );
        assert.equal((yield* store.list(thread)).length, 2);
        const fs = yield* FileSystem.FileSystem;
        const index = yield* fs.readFileString(dir + "/sshcode-api-keys.json");
        for (const value of [fake, "another-test-value"]) assert.notInclude(index, value);
      }),
    ),
);
it.effect("rechecks private chat access before and after a ticket unlocks the vault", () =>
  withStore((store) =>
    Effect.gen(function* () {
      yield* save(store, "all");
      const first = yield* store.prepare("FAKE_API_KEY", thread);
      assert.equal(
        (yield* store.redeem(first, () => false).pipe(Effect.flip)).reason,
        "invalid_ticket",
      );
      const next = yield* store.prepare("FAKE_API_KEY", thread);
      let n = 0;
      assert.equal(
        (yield* store.redeem(next, () => ++n === 1).pipe(Effect.flip)).reason,
        "invalid_ticket",
      );
      assert.equal(n, 2);
    }),
  ),
);
it.effect(
  "never exchanges for raw keys, and invalidates a grant if the key rotates or sharing changes",
  () =>
    withStore((store) =>
      Effect.gen(function* () {
        let shared = false;
        const links = { isLive: () => true, isLinked: () => shared, lineageOf: () => undefined };
        registerThreadLinkAndLineageCheck(links);
        try {
          yield* save(store, "all");
          const unknown = yield* store.prepare("FAKE_API_KEY", thread);
          assert.equal(
            (yield* store.exchange(unknown).pipe(Effect.flip)).reason,
            "invalid_connection",
          );
          const name = "OPENROUTER_API_KEY";
          const write = (value: string) =>
            store.save({
              name,
              label: "Fake",
              scope: "all",
              threadId: null,
              expiresAt: null,
              value: Redacted.make(value),
            });
          yield* write(fake);
          const lease = yield* store.exchange(yield* store.prepare(name, thread));
          assert.notInclude(JSON.stringify(lease), fake);
          assert.deepEqual(Object.keys(lease).sort(), ["base", "name", "token"]);
          assert.match(lease.base, /^http:\/\/127\.0\.0\.1:\d+$/);
          yield* write("fake replacement");
          const status = ({ base, token }: typeof lease) =>
            Effect.promise(async () => {
              // @effect-diagnostics-next-line globalFetchInEffect:off -- Disposable local listener, no upstream request allowed.
              const response = await fetch(base + "/models", {
                headers: { authorization: "Bearer " + token },
              });
              return response.status;
            });
          assert.equal(yield* status(lease), 403);
          const closing = yield* store.exchange(yield* store.prepare(name, thread));
          const waiting = yield* store.prepare(name, thread);
          shared = true;
          assert.equal(yield* status(closing), 403);
          assert.equal((yield* store.exchange(waiting).pipe(Effect.flip)).reason, "invalid_ticket");
        } finally {
          unregisterThreadLinkAndLineageCheck(links);
        }
      }),
    ),
);

it.effect("enforces scope and gives metadata only; chat keys override shared keys", () =>
  withStore((store, directory) =>
    Effect.gen(function* () {
      const chat = yield* save(store, "chat");
      assert.lengthOf(yield* store.list(thread), 1);
      assert.lengthOf(yield* store.list(other), 0);
      assert.equal(
        (yield* store.prepare("FAKE_API_KEY", other).pipe(Effect.flip)).reason,
        "unavailable",
      );
      const shared = yield* save(store, "all");
      assert.lengthOf(yield* store.list(other), 1);
      const ticket = yield* store.prepare("FAKE_API_KEY", thread);
      const value = yield* store.redeem(ticket);
      assert.equal(Redacted.value(value.value), fake);
      const again = yield* store.redeem(ticket).pipe(Effect.flip);
      assert.equal(again.reason, "invalid_ticket");
      // A second use says plainly that the ticket was used, and how to get a new one.
      assert.isTrue(again.used);
      assert.include(again.message, "already used; each ticket works once");
      assert.include(again.message, "prepare_api_key");
      // A ticket never issued is not called used.
      assert.isUndefined((yield* store.redeem("tnever-issued").pipe(Effect.flip)).used);
      const fs = yield* FileSystem.FileSystem;
      const metadata = yield* fs.readFileString(`${directory}/sshcode-api-keys.json`);
      assert.isFalse(metadata.includes(fake));
      assert.isFalse(JSON.stringify(yield* store.list()).includes(fake));
      assert.isFalse(JSON.stringify(value).includes(fake));
      yield* store.remove(chat.id);
      yield* store.remove(shared.id);
      assert.lengthOf(yield* store.list(), 0);
    }),
  ),
);

it.effect("expiry is checked at read even before a periodic sweep", () =>
  withStore((store) =>
    Effect.gen(function* () {
      yield* save(store, "chat", 1_000);
      const ticket = yield* store.prepare("FAKE_API_KEY", thread);
      yield* TestClock.adjust(1_000);
      assert.equal((yield* store.redeem(ticket).pipe(Effect.flip)).reason, "unavailable");
      assert.lengthOf(yield* store.list(), 0);
    }),
  ),
);

it.effect("the provider host sees saved shared keys and expiry through the same store", () =>
  withStore((store) =>
    Effect.gen(function* () {
      const host = yield* ProviderHost.ProviderHost;
      const read = () => host.savedApiKey?.("FAKE_API_KEY") ?? Effect.undefined;
      assert.isUndefined(yield* read());
      yield* save(store, "chat");
      assert.isUndefined(yield* read());

      const saved = yield* save(store, "all", 1_000);
      const key = yield* read();
      assert.strictEqual(key === undefined ? undefined : Redacted.value(key), fake);
      yield* TestClock.adjust(1_000);
      assert.isUndefined(yield* read());
      assert.isFalse((yield* store.list()).some((entry) => entry.id === saved.id));

      const replacement = yield* save(store, "all");
      assert.isDefined(yield* read());
      yield* store.remove(replacement.id);
      assert.isUndefined(yield* read());
    }).pipe(
      Effect.provide(
        ProviderHostLive.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(BackgroundPolicy.BackgroundPolicy)({}),
              Layer.mock(ServerSecretStore.ServerSecretStore)({}),
              ServerSettings.layerTest(),
            ),
          ),
        ),
      ),
    ),
  ),
);

it.effect("sweep supports never and expiry edits and rejects past dates", () =>
  withStore((store, directory) =>
    Effect.gen(function* () {
      const key = yield* save(store, "all", 30_000);
      assert.equal(
        (yield* store.updateExpiry({ id: key.id, expiresAt: 0 }).pipe(Effect.flip)).reason,
        "invalid_expiry",
      );
      yield* store.updateExpiry({ id: key.id, expiresAt: null });
      yield* TestClock.adjust(60_000);
      assert.lengthOf(yield* store.list(), 1);
      yield* store.updateExpiry({ id: key.id, expiresAt: 70_000 });
      yield* TestClock.adjust(60_000);
      yield* store.sweep;
      const fs = yield* FileSystem.FileSystem;
      assert.equal(yield* fs.readFileString(`${directory}/sshcode-api-keys.json`), "[]");
    }),
  ),
);

it.effect("tickets expire, and replacement and deletion revoke outstanding access", () =>
  withStore((store) =>
    Effect.gen(function* () {
      yield* save(store, "chat");
      const ticket = yield* store.prepare("FAKE_API_KEY", thread);
      yield* TestClock.adjust(60_000);
      assert.equal((yield* store.redeem(ticket).pipe(Effect.flip)).reason, "invalid_ticket");
      const replaced = yield* store.prepare("FAKE_API_KEY", thread);
      const key = yield* save(store, "chat");
      assert.lengthOf(yield* store.list(), 1);
      assert.equal((yield* store.redeem(replaced).pipe(Effect.flip)).reason, "unavailable");
      const deleted = yield* store.prepare("FAKE_API_KEY", thread);
      yield* store.remove(key.id);
      assert.equal((yield* store.redeem(deleted).pipe(Effect.flip)).reason, "unavailable");
    }),
  ),
);

it.effect("does not redeem a ticket that expires while the vault is unlocking", () =>
  Effect.gen(function* () {
    const unlocking = yield* Deferred.make<void>();
    const unlocked = yield* Deferred.make<void>();
    let waitForUnlock = false;
    yield* withStore(
      (store) =>
        Effect.gen(function* () {
          yield* save(store, "chat");
          const ticket = yield* store.prepare("FAKE_API_KEY", thread);
          waitForUnlock = true;
          const redemption = yield* store.redeem(ticket).pipe(Effect.forkChild);
          yield* Deferred.await(unlocking);
          yield* TestClock.adjust(60_000);
          yield* Deferred.succeed(unlocked, undefined);
          const error = yield* Fiber.join(redemption).pipe(Effect.flip);
          assert.equal(error.reason, "invalid_ticket");
          assert.equal((yield* store.redeem(ticket).pipe(Effect.flip)).reason, "invalid_ticket");
        }),
      () =>
        waitForUnlock
          ? Deferred.succeed(unlocking, undefined).pipe(Effect.andThen(Deferred.await(unlocked)))
          : Effect.void,
    );
  }),
);

it.effect("automatically deletes expired credentials without a read", () =>
  withStore((store, directory, removed) =>
    Effect.gen(function* () {
      const key = yield* save(store, "chat", 1_000);
      yield* TestClock.adjust(60_000);
      assert.equal(yield* Queue.take(removed), key.id);
      yield* store.sweep;
      const fs = yield* FileSystem.FileSystem;
      assert.equal(yield* fs.readFileString(`${directory}/sshcode-api-keys.json`), "[]");
    }),
  ),
);

it.effect("request-bound replacements retain the previous key until accepted and retry by id", () =>
  withStore((store) =>
    Effect.gen(function* () {
      const previous = yield* save(store, "all");
      const ticket = yield* store.prepare("FAKE_API_KEY", thread);
      const input = {
        requestId: "fake-request-key",
        name: "FAKE_API_KEY",
        label: "Fake replacement",
        scope: "all" as const,
        threadId: thread,
        expiresAt: null,
        value: Redacted.make("fake-replacement-placeholder"),
      };
      const staged = yield* store.save(input);
      assert.equal((yield* store.save(input)).id, staged.id);
      assert.deepEqual(
        (yield* store.list()).map((key) => key.id),
        [previous.id],
      );
      yield* store.redeem(ticket);
      yield* store.remove(staged.id);
      yield* store.redeem(yield* store.prepare("FAKE_API_KEY", thread));
      const accepted = yield* store.save(input);
      yield* store.finalize(accepted.id);
      yield* store.finalize(accepted.id);
      assert.deepEqual(
        (yield* store.list()).map((key) => key.id),
        [accepted.id],
      );
      yield* store.redeem(yield* store.prepare("FAKE_API_KEY", other));
    }),
  ),
);

it.effect("an old value the vault does not delete yet stands in no other key's way", () => {
  let refuses = false;
  return withStore(
    (store, _, removed) =>
      Effect.gen(function* () {
        const first = yield* save(store, "all");
        yield* store.save({
          name: "OPENAI_API_KEY",
          label: "Other",
          scope: "all",
          threadId: null,
          expiresAt: null,
          value: Redacted.make("other-fake"),
        });
        refuses = true;
        const second = yield* save(store, "all");
        const third = yield* save(store, "all");
        assert.deepEqual(
          (yield* store.list()).map((key) => key.id).filter((id) => id !== third.id).length,
          1,
        );
        assert.equal(
          Redacted.value(
            (yield* store.redeem(yield* store.prepare("OPENAI_API_KEY", thread))).value,
          ),
          "other-fake",
        );
        assert.deepEqual(yield* Queue.clear(removed), []);
        // The vault answers again: every replaced value goes, and the key in use stays.
        refuses = false;
        yield* store.sweep;
        assert.sameMembers(yield* Queue.clear(removed), [first.id, second.id]);
        assert.isDefined(yield* store.shared("FAKE_API_KEY"));
      }),
    undefined,
    undefined,
    () => (refuses ? Effect.fail(new ApiKeyError({ reason: "storage" })) : Effect.void),
  );
});

it.effect("deleting a key succeeds while the vault still holds its value, which goes later", () => {
  let refuses = false;
  return withStore(
    (store, _, removed) =>
      Effect.gen(function* () {
        const { id } = yield* save(store, "all");
        refuses = true;
        assert.deepEqual(yield* store.manage({ action: "delete", id }), []);
        assert.isUndefined(yield* store.shared("FAKE_API_KEY"));
        assert.deepEqual(yield* Queue.clear(removed), []);
        refuses = false;
        yield* store.sweep;
        assert.deepEqual(yield* Queue.clear(removed), [id]);
      }),
    undefined,
    undefined,
    () => (refuses ? Effect.fail(new ApiKeyError({ reason: "storage" })) : Effect.void),
    "Mac",
  );
});

it.effect("a synced key cut off between its value and the list leaves nothing in the vault", () => {
  let cut: Deferred.Deferred<void> | undefined;
  return withStore(
    (store, _, removed) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-25T12:00:00Z"));
        const { id } = yield* save(store, "all");
        const [change] = yield* store.peer!.snapshot;
        yield* store.manage({ action: "delete", id });
        yield* Queue.clear(removed);
        // The same kind of change as the other computer would send, for keys not known here.
        const incoming = (name: string, newId: string) => ({
          item: {
            ...change!.item,
            id: newId,
            name,
            revision: { Mac: 0, Remote: 1, deleted: false, at: 1, by: "Remote" as const },
          },
          value: Redacted.make(`${fake}-${newId}`),
        });
        const changes = [
          incoming("ONE_API_KEY", "11111111-1111-4111-8111-111111111111"),
          // As a request card names its key.
          incoming("TWO_API_KEY", "request:card"),
        ];
        for (const one of changes) {
          cut = yield* Deferred.make<void>();
          const receiving = yield* store.peer!.receive([one]).pipe(Effect.forkChild);
          yield* Deferred.await(cut);
          // As when the server ends: the value is in the vault, and no list names it yet.
          yield* Fiber.interrupt(receiving);
          cut = undefined;
          yield* store.sweep;
          assert.deepEqual(yield* Queue.clear(removed), [one.item.id]);
          assert.deepEqual(yield* store.list(), []);
        }
        // The next sync brings them in, and they stay.
        yield* store.peer!.receive(changes);
        yield* store.sweep;
        assert.deepEqual(yield* Queue.clear(removed), []);
        assert.lengthOf(yield* store.list(), 2);
        assert.equal(Redacted.value((yield* store.shared("TWO_API_KEY"))!), `${fake}-request:card`);
      }),
    undefined,
    () => (cut ? Deferred.succeed(cut, undefined).pipe(Effect.andThen(Effect.never)) : Effect.void),
    undefined,
    "Mac",
  );
});

it.effect("an expired key the vault does not delete yet is gone for everyone at once", () => {
  let refuses = true;
  return withStore(
    (store, _, removed) =>
      Effect.gen(function* () {
        const expiring = yield* save(store, "chat", 60_000);
        const shared = yield* store.save({
          name: "OPENAI_API_KEY",
          label: "Other",
          scope: "all",
          threadId: null,
          expiresAt: 60_000,
          value: Redacted.make("other-fake"),
        });
        const lasting = yield* save(store, "all");
        yield* TestClock.adjust("61 seconds");
        for (const list of [store.list(), store.list(thread), store.list(other)])
          assert.deepEqual(
            (yield* list).map((key) => key.id),
            [lasting.id],
          );
        const ticket = yield* store.prepare("FAKE_API_KEY", thread);
        assert.equal((yield* store.redeem(ticket)).item.id, lasting.id);
        assert.isUndefined(yield* store.shared("OPENAI_API_KEY"));
        assert.equal(
          (yield* store.readSaved(shared.id, () => true).pipe(Effect.flip)).reason,
          "unavailable",
        );
        // Its name is free again, while both old values still wait in the vault.
        yield* store.save({
          name: "OPENAI_API_KEY",
          label: "Other",
          scope: "all",
          threadId: null,
          expiresAt: null,
          value: Redacted.make("new-fake"),
        });
        assert.equal(Redacted.value((yield* store.shared("OPENAI_API_KEY"))!), "new-fake");
        assert.deepEqual(yield* Queue.clear(removed), []);
        refuses = false;
        yield* store.sweep;
        assert.sameMembers(yield* Queue.clear(removed), [expiring.id, shared.id]);
        yield* store.sweep;
        assert.deepEqual(yield* Queue.clear(removed), []);
      }),
    undefined,
    undefined,
    () => (refuses ? Effect.fail(new ApiKeyError({ reason: "storage" })) : Effect.void),
  );
});

it.effect(
  "a staged key whose 24 hours passed while the vault refused delete cannot be finalized",
  () => {
    let refuses = true;
    return withStore(
      (store, _, removed) =>
        Effect.gen(function* () {
          const staged = yield* store.save({
            name: "OPENAI_API_KEY",
            label: "Card key",
            scope: "chat",
            threadId: thread,
            expiresAt: null,
            requestId: "api-key:expired-staged-card",
            value: Redacted.make("staged-secret"),
          });
          yield* TestClock.adjust("25 hours");
          yield* store.sweep;
          assert.deepEqual(yield* store.list(), []);
          // Retrying finalize after expiry must fail instead of activating the ended row.
          assert.equal((yield* store.finalize(staged.id).pipe(Effect.flip)).reason, "unavailable");
          assert.deepEqual(yield* store.list(), []);
          refuses = false;
          yield* store.sweep;
          assert.sameMembers(yield* Queue.clear(removed), [staged.id]);
        }),
      undefined,
      undefined,
      () => (refuses ? Effect.fail(new ApiKeyError({ reason: "storage" })) : Effect.void),
    );
  },
);

it.effect("a saved key whose value a locked keychain hides is not reported as missing", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "sshcode-api-key-locked-" });
    const inner = yield* ApiKeyVault.ApiKeyVault.pipe(Effect.provide(ApiKeyVault.layerMemory));
    let locked = false;
    // The library answers "nothing there" for a keychain that refuses.
    const vault = ApiKeyVault.ApiKeyVault.of({
      ...inner,
      get: (id) => Effect.suspend(() => (locked ? Effect.succeed(undefined) : inner.get(id))),
    });
    const store = yield* ApiKeyStore.ApiKeyStore.pipe(
      Effect.provide(
        ApiKeyStore.layer.pipe(
          Layer.provide(Layer.succeed(ApiKeyVault.ApiKeyVault, vault)),
          Layer.provide(ServerConfig.layerTest(directory, directory)),
        ),
      ),
    );
    const key = yield* save(store, "all");
    const card = yield* store.save({
      name: "CARD_API_KEY",
      label: "Card",
      scope: "all",
      threadId: null,
      expiresAt: null,
      requestId: "card-request",
      value: Redacted.make(fake),
    });
    const ticket = yield* store.prepare("FAKE_API_KEY", thread);
    const chat = { id: thread, title: "Chat" };
    locked = true;
    const reasons = yield* Effect.all([
      store.prepare("FAKE_API_KEY", thread).pipe(Effect.flip),
      store.redeem(ticket).pipe(Effect.flip),
      store.readSaved(key.id, () => true).pipe(Effect.flip),
      store
        .allowSaved({ id: key.id, thread: chat, name: "FAKE_API_KEY", fits: () => true })
        .pipe(Effect.flip),
      store.finalize(card.id).pipe(Effect.flip),
    ]);
    assert.deepEqual(
      reasons.map((error) => error.reason),
      ["storage", "storage", "storage", "storage", "storage"],
    );
    // A name nobody saved is still just missing.
    assert.equal(
      (yield* store.prepare("OTHER_API_KEY", thread).pipe(Effect.flip)).reason,
      "unavailable",
    );
    locked = false;
    yield* store.prepare("FAKE_API_KEY", thread);
    assert.isTrue(yield* store.finalize(card.id));
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

it.effect("a save whose window disconnects halfway is finished, and the name stays free", () => {
  let reached: Deferred.Deferred<void> | undefined;
  let answer: Deferred.Deferred<void> | undefined;
  return withStore(
    (store) =>
      Effect.gen(function* () {
        const [first] = yield* store.manage(
          decodeSave({ action: "save", name: "FAKE_API_KEY", secret: fake, replaceId: null }),
        );
        reached = yield* Deferred.make<void>();
        answer = yield* Deferred.make<void>();
        const replace = (replaceId: string, secret: string) =>
          store.manage(decodeSave({ action: "save", name: "FAKE_API_KEY", secret, replaceId }));
        const saving = yield* replace(first!.id, "second-fake").pipe(Effect.forkChild);
        yield* Deferred.await(reached);
        // The operating system is still asking whether SSHCode may write to its vault.
        const cut = yield* Fiber.interrupt(saving).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* Deferred.succeed(answer, undefined);
        yield* Fiber.join(cut);
        reached = undefined;
        assert.equal(Redacted.value((yield* store.shared("FAKE_API_KEY"))!), "second-fake");
        const [second] = yield* store.list();
        yield* replace(second!.id, "third-fake");
        assert.equal(Redacted.value((yield* store.shared("FAKE_API_KEY"))!), "third-fake");
      }),
    undefined,
    () =>
      reached && answer
        ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(answer)))
        : Effect.void,
    undefined,
    "Mac",
  );
});

it.effect("an expired key stops no other key while the list cannot be written", () =>
  withStore((store, directory) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const expiring = yield* save(store, "all", 60_000);
      yield* store.save({
        name: "OPENAI_API_KEY",
        label: "Other",
        scope: "all",
        threadId: null,
        expiresAt: null,
        value: Redacted.make("other-fake"),
      });
      const stream = new NodeStream.PassThrough();
      yield* Effect.addFinalizer(() => Effect.sync(() => stream.destroy()));
      store.gate!.guard(stream, {
        thread,
        valid: (rows) => rows.some((row) => row.id === expiring.id),
      });
      // As on a full disk: what is there can be read, and nothing new is taken.
      yield* fs.chmod(directory, 0o500);
      yield* Effect.addFinalizer(() => fs.chmod(directory, 0o700).pipe(Effect.ignore));
      yield* TestClock.adjust("61 seconds");
      assert.equal(Redacted.value((yield* store.shared("OPENAI_API_KEY"))!), "other-fake");
      yield* store.redeem(yield* store.prepare("OPENAI_API_KEY", thread));
      assert.isUndefined(yield* store.shared("FAKE_API_KEY"));
      assert.deepEqual(
        (yield* store.list()).map((key) => key.name),
        ["OPENAI_API_KEY"],
      );
      // Even when the list cannot be written, open tool streams using the expired key must end.
      assert.isTrue(stream.destroyed);
      assert.isTrue(store.gate!.needsRefresh(thread));
    }),
  ),
);

it.effect("a save whose last step fails leaves its name free for the next try", () => {
  let locked = false;
  return withStore(
    (store, _, removed) =>
      Effect.gen(function* () {
        const enter = (secret: string) =>
          store.manage(
            decodeSave({ action: "save", name: "FAKE_API_KEY", secret, replaceId: null }),
          );
        // The keychain took the value and then locked, so the key could not be put to use.
        locked = true;
        assert.equal((yield* enter("first-fake").pipe(Effect.flip)).reason, "storage");
        locked = false;
        assert.deepEqual(yield* store.list(), []);
        const [saved] = yield* enter("second-fake");
        assert.equal(Redacted.value((yield* store.shared("FAKE_API_KEY"))!), "second-fake");
        const gone = yield* Queue.clear(removed);
        assert.lengthOf(gone, 1);
        assert.notInclude(gone, saved!.id);
      }),
    () => (locked ? Effect.fail(new ApiKeyError({ reason: "storage" })) : Effect.void),
    undefined,
    undefined,
    "Mac",
  );
});

it.effect("a staged card key with a UUID requestId survives a sweep until finalize", () =>
  withStore((store) =>
    Effect.gen(function* () {
      const requestId = "550e8400-e29b-41d4-a716-446655440000";
      const staged = yield* store.save({
        requestId,
        name: "FAKE_API_KEY",
        label: "Card key",
        scope: "all",
        threadId: null,
        expiresAt: null,
        value: Redacted.make(fake),
      });
      assert.equal(staged.id, requestId);
      yield* store.sweep;
      assert.deepEqual(yield* store.list(), []);
      assert.isTrue(yield* store.finalize(requestId));
      assert.equal(Redacted.value((yield* store.shared("FAKE_API_KEY"))!), fake);
    }),
  ),
);

it.effect("a chat key from a card is usable only once its card is recorded as saved", () =>
  withStore((store) =>
    Effect.gen(function* () {
      const previous = yield* save(store, "chat");
      const input = {
        requestId: "fake-chat-request",
        name: "FAKE_API_KEY",
        label: "Fake replacement",
        scope: "chat" as const,
        threadId: thread,
        expiresAt: null,
        value: Redacted.make("fake-replacement-placeholder"),
      };
      const staged = yield* store.save(input);
      const ids = store.list(thread).pipe(Effect.map((keys) => keys.map((key) => key.id)));
      assert.deepEqual(yield* ids, [previous.id]);
      assert.isTrue(yield* store.finalize(staged.id));
      assert.deepEqual(yield* ids, [staged.id]);
      assert.isFalse(yield* store.finalize(staged.id));
      assert.deepEqual(yield* ids, [staged.id]);
    }),
  ),
);

it.effect(
  "hands the server only keys saved for all sessions, and tickets never look like flags",
  () =>
    withStore((store) =>
      Effect.gen(function* () {
        yield* save(store, "chat");
        assert.strictEqual(yield* store.shared("FAKE_API_KEY"), undefined);
        yield* save(store, "all");
        const shared = yield* store.shared("FAKE_API_KEY");
        assert.strictEqual(shared === undefined ? undefined : Redacted.value(shared), fake);
        assert.strictEqual(yield* store.shared("OTHER_API_KEY"), undefined);
        for (let index = 0; index < 80; index += 1) {
          assert.match(yield* store.prepare("FAKE_API_KEY", thread), /^t[\w-]{43}$/);
        }
      }),
    ),
);

it.effect(
  "keys copied from the Mac reach every chat but not Settings, only from owner-only files, until they expire",
  () =>
    withStore((store, directory) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const copiedValue = "obviously-fake-copied-key";
        const copied = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
          id,
          name,
          label: "Copied fake service",
          scope: "all",
          threadId: null,
          createdAt: 1,
          expiresAt: 2_000,
          ...extra,
        });
        const valueFile = (item: { readonly id: string; readonly expiresAt: number | null }) =>
          `${directory}/secrets/${ApiKeyStore.copiedApiKeySecretName(item)}.bin`;
        const listFile = `${directory}/secrets/${ApiKeyStore.COPIED_API_KEYS_SECRET}.bin`;
        const keys = [
          copied("mac-one", "COPIED_KEY"),
          copied("mac-two", "FAKE_API_KEY"),
          // Only all-session keys are copied; anything else in the list is ignored.
          copied("mac-chat", "CHAT_ONLY_KEY", { scope: "chat", threadId: thread }),
        ];
        const list = JSON.stringify(keys);
        yield* fs.writeFileString(listFile, list, { mode: 0o600 });
        for (const item of keys)
          yield* fs.writeFileString(valueFile(item), copiedValue, { mode: 0o600 });
        const names = (items: ReadonlyArray<{ readonly name: string }>) =>
          items.map((item) => item.name);
        const redeem = (name: string, threadId: typeof thread) =>
          store.prepare(name, threadId).pipe(Effect.flatMap(store.redeem));

        // Every chat sees them, like a key saved for all sessions; Settings lists only this
        // server's own keys, since the Mac's Settings own the copies.
        assert.deepEqual(names(yield* store.list(thread)), ["COPIED_KEY", "FAKE_API_KEY"]);
        assert.deepEqual(names(yield* store.list(other)), ["COPIED_KEY", "FAKE_API_KEY"]);
        assert.lengthOf(yield* store.list(), 0);
        assert.equal(
          Redacted.value((yield* redeem("COPIED_KEY", other)).value),
          "obviously-fake-copied-key",
        );
        assert.equal(
          (yield* redeem("CHAT_ONLY_KEY", thread).pipe(Effect.flip)).reason,
          "unavailable",
        );
        const shared = yield* store.shared("COPIED_KEY");
        assert.equal(shared === undefined ? undefined : Redacted.value(shared), copiedValue);
        // A key saved here wins over the Mac's copy of the same name, and hides it in the list.
        yield* save(store, "all");
        assert.equal(Redacted.value((yield* redeem("FAKE_API_KEY", other)).value), fake);
        assert.deepEqual(names(yield* store.list(other)), ["FAKE_API_KEY", "COPIED_KEY"]);

        // Copies are the Mac's to change: nothing here edits or deletes them.
        assert.equal(
          (yield* store.updateExpiry({ id: "mac-one", expiresAt: null }).pipe(Effect.flip)).reason,
          "unavailable",
        );
        yield* store.remove("mac-one");
        assert.isTrue(yield* fs.exists(valueFile(keys[0]!)));

        // A value file others can read is refused, not used.
        yield* fs.chmod(valueFile(keys[0]!), 0o644);
        assert.equal((yield* redeem("COPIED_KEY", thread).pipe(Effect.flip)).reason, "storage");
        yield* fs.chmod(valueFile(keys[0]!), 0o600);

        // A newer copy extended the first key's expiry: its value sits under a new name, so the
        // sweep of the expired one (from the list it read before) never deletes it.
        const extended = { ...keys[0]!, expiresAt: 9_000 };
        yield* fs.writeFileString(valueFile(extended), copiedValue, { mode: 0o600 });

        // Past its expiry a copy is gone for every chat, even with the Mac away, and the
        // sweep takes its value off the disk; the list itself stays the copy's.
        yield* TestClock.adjust(2_000);
        assert.deepEqual(names(yield* store.list(thread)), ["FAKE_API_KEY"]);
        assert.equal((yield* redeem("COPIED_KEY", thread).pipe(Effect.flip)).reason, "unavailable");
        assert.isUndefined(yield* store.shared("COPIED_KEY"));
        yield* store.sweep;
        assert.isFalse(yield* fs.exists(valueFile(keys[0]!)));
        assert.isFalse(yield* fs.exists(valueFile(keys[1]!)));
        assert.equal(yield* fs.readFileString(listFile), list);
        yield* fs.writeFileString(listFile, JSON.stringify([extended]), { mode: 0o600 });
        assert.equal(Redacted.value((yield* redeem("COPIED_KEY", thread)).value), copiedValue);

        // An unreadable or unsafe list never hides this server's own keys, and never blocks:
        // not a parse error, not a list others can read, not a FIFO.
        const ownOnly = Effect.map(store.list(thread), names);
        yield* fs.writeFileString(listFile, "{", { mode: 0o600 });
        assert.deepEqual(yield* ownOnly, ["FAKE_API_KEY"]);
        yield* fs.writeFileString(listFile, JSON.stringify([extended]));
        yield* fs.chmod(listFile, 0o644);
        assert.deepEqual(yield* ownOnly, ["FAKE_API_KEY"]);
        yield* fs.remove(listFile);
        NodeChildProcess.execFileSync("mkfifo", [listFile]);
        assert.deepEqual(yield* ownOnly, ["FAKE_API_KEY"]);
      }),
    ),
);

it.effect(
  "includeShared=false hides and refuses all-session and Mac-copied keys while keeping chat keys",
  () =>
    withStore((store, directory) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* save(store, "chat");
        yield* store.save({
          name: "SHARED_ALL_KEY",
          label: "All",
          scope: "all",
          threadId: thread,
          expiresAt: null,
          value: Redacted.make("fake-all-key"),
        });
        const copiedItem = {
          id: "mac-copied-hidden",
          name: "MAC_COPIED_KEY",
          label: "Copied",
          scope: "all" as const,
          threadId: null,
          createdAt: 1,
          expiresAt: null,
        };
        yield* fs.writeFileString(
          `${directory}/secrets/${ApiKeyStore.COPIED_API_KEYS_SECRET}.bin`,
          JSON.stringify([copiedItem]),
          { mode: 0o600 },
        );
        yield* fs.writeFileString(
          `${directory}/secrets/${ApiKeyStore.copiedApiKeySecretName(copiedItem)}.bin`,
          "fake-mac-copied",
          { mode: 0o600 },
        );

        assert.deepEqual(
          (yield* store.list(thread, { includeShared: false })).map((item) => item.name),
          ["FAKE_API_KEY"],
        );
        // No card lists a copy, so no answer can have its value.
        const read = yield* store.readSaved(copiedItem.id, () => true).pipe(Effect.flip);
        assert.equal(read.reason, "unavailable");
        const chatTicket = yield* store.prepare("FAKE_API_KEY", thread, { includeShared: false });
        assert.equal(Redacted.value((yield* store.redeem(chatTicket)).value), fake);
        assert.equal(
          (yield* store
            .prepare("SHARED_ALL_KEY", thread, { includeShared: false })
            .pipe(Effect.flip)).reason,
          "unavailable",
        );
        assert.equal(
          (yield* store
            .prepare("MAC_COPIED_KEY", thread, { includeShared: false })
            .pipe(Effect.flip)).reason,
          "unavailable",
        );
      }),
    ),
);

it.effect(
  "enforces requestId/label bounds, prevents retry scope widening, and stores metadata 0600",
  () =>
    withStore((store, directory) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        assert.equal(
          (yield* store
            .save({
              requestId: "../bad-id",
              name: "FAKE_API_KEY",
              label: "Bad id",
              scope: "chat",
              threadId: thread,
              expiresAt: null,
              value: Redacted.make(fake),
            })
            .pipe(Effect.flip)).reason,
          "invalid_key",
        );
        assert.equal(
          (yield* store
            .save({
              name: "FAKE_API_KEY",
              label: "   ",
              scope: "chat",
              threadId: thread,
              expiresAt: null,
              value: Redacted.make(fake),
            })
            .pipe(Effect.flip)).reason,
          "invalid_key",
        );
        assert.equal(
          (yield* store
            .save({
              name: "FAKE_API_KEY",
              label: "x".repeat(513),
              scope: "chat",
              threadId: thread,
              expiresAt: null,
              value: Redacted.make(fake),
            })
            .pipe(Effect.flip)).reason,
          "invalid_key",
        );
        const saved = yield* store.save({
          requestId: "req-chat-only",
          name: "FAKE_API_KEY",
          label: "Chat only",
          scope: "chat",
          threadId: thread,
          expiresAt: null,
          value: Redacted.make(fake),
        });
        assert.equal(
          (yield* store
            .save({
              requestId: "req-chat-only",
              name: "FAKE_API_KEY",
              label: "Chat only",
              scope: "all",
              threadId: null,
              expiresAt: null,
              value: Redacted.make(fake),
            })
            .pipe(Effect.flip)).reason,
          "unavailable",
        );
        assert.equal(
          (yield* store
            .save({
              requestId: "req-chat-only",
              name: "FAKE_API_KEY",
              label: "Chat only",
              scope: "chat",
              threadId: other,
              expiresAt: null,
              value: Redacted.make(fake),
            })
            .pipe(Effect.flip)).reason,
          "unavailable",
        );
        yield* store.finalize(saved.id);
        assert.equal(
          (yield* store
            .manage({
              action: "connect",
              id: saved.id,
              connection: {
                device: "Mac",
                kind: "api",
                tool: "api",
                variable: "API_KEY",
                target: "https://proxy.example.invalid/v1",
                providerProxy: true,
                delivery: "env",
              },
            })
            .pipe(Effect.flip)).reason,
          "invalid_connection",
        );
        const info = yield* fs.stat(`${directory}/sshcode-api-keys.json`);
        assert.equal(info.mode & 0o777, 0o600);
        assert.isFalse(
          (yield* fs.readFileString(`${directory}/sshcode-api-keys.json`)).includes(fake),
        );
      }),
    ),
);

it.effect(
  "a key's card provider must fit its name, survives a Settings replacement and syncs",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "sshcode-key-provider-" });
      const store = yield* Effect.provide(
        ApiKeyStore.ApiKeyStore,
        ApiKeyStore.layerForDevice("Mac").pipe(
          Layer.provide(Layer.fresh(ApiKeyVault.layerMemory)),
          Layer.provide(ServerConfig.layerTest(dir, dir)),
        ),
      );
      const name = "ASIDE_OPENROUTER_API_KEY";
      const card = {
        name,
        label: "Aside key",
        scope: "all" as const,
        threadId: null,
        expiresAt: null,
        value: Redacted.make(fake),
      };
      const wrong = yield* store.save({ ...card, provider: "ANTHROPIC_API_KEY" }).pipe(Effect.flip);
      assert.equal(wrong.reason, "invalid_key");
      const first = yield* store.save({ ...card, provider: "OPENROUTER_API_KEY" });
      const replaced = yield* store.manage(
        decodeSave(
          encodeSave({
            action: "save",
            name,
            secret: Redacted.make("another-test-value"),
            replaceId: first.id,
          }),
        ),
      );
      const rotated = replaced.find((row) => row.name === name)!;
      assert.notEqual(rotated.id, first.id);
      assert.equal(rotated.provider, "OPENROUTER_API_KEY");
      assert.equal(apiKeyProvider(rotated, "Mac"), "https://openrouter.ai");
      const synced = () =>
        store.peer!.index.pipe(Effect.map((rows) => rows.find((row) => row.name === name)));
      assert.equal((yield* synced())?.provider, "OPENROUTER_API_KEY");
      yield* store.remove(rotated.id);
      assert.isUndefined((yield* synced())?.provider);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);
it.effect(
  "sanitizes legacy copied entries against injected proxies, ignores them on Mac, and validates values",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const runWithDevice = (device?: "Mac" | "Remote") =>
        Effect.gen(function* () {
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "sshcode-legacy-guard-" });
          const store = yield* Effect.provide(
            ApiKeyStore.ApiKeyStore,
            ApiKeyStore.layerForDevice(device).pipe(
              Layer.provide(Layer.fresh(ApiKeyVault.layerMemory)),
              Layer.provide(ServerConfig.layerTest(dir, dir)),
            ),
          );
          assert.equal(store.browserImports !== undefined, device === "Mac");
          assert.equal(store.browserPeer !== undefined, device === "Remote");
          const secretsDir = `${dir}/userdata/secrets`;
          yield* fs.makeDirectory(secretsDir, { recursive: true, mode: 0o700 });
          const injected = {
            id: "legacy-openrouter",
            name: "OPENROUTER_API_KEY",
            label: "Legacy OpenRouter",
            scope: "all",
            threadId: null,
            createdAt: 1,
            expiresAt: null,
            connections: [
              {
                device: "Remote",
                kind: "api",
                tool: "api",
                variable: "API_KEY",
                target: "https://unapproved.example.invalid/v1",
                providerProxy: true,
                delivery: "env",
              },
            ],
          };
          const badThread = {
            id: "legacy-bad-thread",
            name: "BAD_THREAD_KEY",
            label: "Bad",
            scope: "all",
            threadId: thread,
            createdAt: 1,
            expiresAt: null,
          };
          const badId = {
            id: "../escape",
            name: "BAD_ID_KEY",
            label: "Bad",
            scope: "all",
            threadId: null,
            createdAt: 1,
            expiresAt: null,
          };
          yield* fs.writeFileString(
            `${secretsDir}/${ApiKeyStore.COPIED_API_KEYS_SECRET}.bin`,
            JSON.stringify([injected, badThread, badId]),
            { mode: 0o600 },
          );
          yield* fs.writeFileString(
            `${secretsDir}/${ApiKeyStore.copiedApiKeySecretName(injected)}.bin`,
            "synthetic-legacy-value",
            { mode: 0o600 },
          );
          return { store, secretsDir, injected };
        });
      const remote = yield* runWithDevice("Remote");
      const listed = yield* remote.store.list(thread);
      assert.deepEqual(
        listed.map((row) => row.name),
        ["OPENROUTER_API_KEY"],
      );
      assert.isUndefined(listed[0]!.connections);
      assert.equal(apiKeyProvider(listed[0]!, "Remote"), "https://openrouter.ai");
      // A legacy value containing NUL bytes is rejected as storage corruption.
      yield* fs.writeFileString(
        `${remote.secretsDir}/${ApiKeyStore.copiedApiKeySecretName(remote.injected)}.bin`,
        "bad\0value",
        { mode: 0o600 },
      );
      assert.equal(
        (yield* remote.store.shared("OPENROUTER_API_KEY").pipe(Effect.flip)).reason,
        "storage",
      );
      // Mac never reads Remote's legacy copied key files.
      const mac = yield* runWithDevice("Mac");
      assert.lengthOf(yield* mac.store.list(thread), 0);
      assert.isUndefined(yield* mac.store.shared("OPENROUTER_API_KEY"));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

it.effect("a repeated answer leaves a replaced Remote-only key on Remote, with its approvals", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "sshcode-local-remote-" });
    const store = yield* Effect.provide(
      ApiKeyStore.ApiKeyStore,
      ApiKeyStore.layerForDevice("Remote").pipe(
        Layer.provide(Layer.fresh(ApiKeyVault.layerMemory)),
        Layer.provide(ServerConfig.layerTest(dir, dir)),
      ),
    );
    const input = {
      name: "OPENAI_API_KEY",
      label: "Remote only",
      scope: "all" as const,
      threadId: thread,
      expiresAt: null,
      value: Redacted.make(fake),
    };
    const file = `${dir}/userdata/sshcode-api-keys.json`;
    const old = yield* store.save(input);
    const approval = {
      id: "00000000-0000-4000-8000-000000000001",
      chat: { device: "Remote", id: thread, title: "Chat" },
      at: 1,
      provider: "OPENAI_API_KEY",
      endpoint: "https://api.openai.com",
    };
    // A key from before the two computers shared keys has no revision and stays on Remote.
    const rows = JSON.parse(yield* fs.readFileString(file)).map(
      ({ revision: _, ...row }: { revision?: unknown }) => ({
        ...row,
        projectKey: { provider: "OPENAI_API_KEY" },
        projectPermissions: [approval],
      }),
    );
    yield* fs.writeFileString(file, JSON.stringify(rows), { mode: 0o600 });
    const next = yield* store.save({ ...input, requestId: "fake-remote-request" });
    assert.isTrue(yield* store.finalize(next.id));
    const saved = JSON.parse(yield* fs.readFileString(file));
    assert.notEqual(next.id, old.id);
    assert.lengthOf(saved, 1);
    assert.isUndefined(saved[0].revision);
    assert.deepEqual(saved[0].projectPermissions, [approval]);
    assert.isFalse(yield* store.finalize(next.id));
    assert.deepEqual(JSON.parse(yield* fs.readFileString(file)), saved);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

it.effect("shared() refuses a key that expires while unlocking the vault", () =>
  Effect.gen(function* () {
    const unlocking = yield* Deferred.make<void>();
    const unlocked = yield* Deferred.make<void>();
    let waitForUnlock = false;
    yield* withStore(
      (store) =>
        Effect.gen(function* () {
          yield* save(store, "all", 1_000);
          waitForUnlock = true;
          const reading = yield* store.shared("FAKE_API_KEY").pipe(Effect.forkChild);
          yield* Deferred.await(unlocking);
          yield* TestClock.adjust(1_000);
          yield* Deferred.succeed(unlocked, undefined);
          assert.isUndefined(yield* Fiber.join(reading));
          assert.lengthOf(yield* store.list(), 0);
        }),
      () =>
        waitForUnlock
          ? Deferred.succeed(unlocking, undefined).pipe(Effect.andThen(Deferred.await(unlocked)))
          : Effect.void,
    );
  }),
);

it.effect("layerLive never enables key replication on Raspberry Pi, QA, dev, or cloned state", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const check = (input: {
      readonly platform: NodeJS.Platform;
      readonly env: Record<string, string | undefined>;
      readonly argv?: readonly string[];
      readonly devUrl?: URL;
      readonly stateDir?: string;
    }) =>
      Effect.gen(function* () {
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "sshcode-live-gate-" });
        const stateDir = input.stateDir ?? `${dir}/data/userdata`;
        const baseConfig = yield* Effect.provide(
          ServerConfig.ServerConfig,
          ServerConfig.layerTest(dir, dir),
        );
        const config = { ...baseConfig, stateDir, devUrl: input.devUrl };
        return yield* Effect.provide(
          ApiKeyStore.ApiKeyStore,
          ApiKeyStore.layerLive.pipe(
            Layer.provide(Layer.succeed(ServerConfig.ServerConfig, config)),
            Layer.provide(Layer.succeed(HostProcess.Platform, input.platform)),
            Layer.provide(Layer.succeed(HostProcess.Environment, input.env)),
            Layer.provide(
              Layer.succeed(HostProcess.Arguments, input.argv ?? ["node", "/opt/sshcode/bin.mjs"]),
            ),
          ),
        );
      });
    // Generic Linux host (e.g. Raspberry Pi): no T3CODE_REMOTE_MACHINE -> no peer/mirror.
    const piLike = yield* check({
      platform: "linux",
      env: { HOME: "/home/pi" },
    });
    assert.isUndefined(piLike.peer);
    assert.isUndefined(piLike.mirror);
    assert.isUndefined(piLike.browserPeer);
    assert.isUndefined(piLike.browserImports);
    // Non-"1" flag, relative root, QA sandbox, dev URL, and non-bin.mjs all stay unenrolled.
    for (const bad of [
      {
        platform: "linux" as const,
        env: { T3CODE_REMOTE_MACHINE: "0", SSHCODE_REMOTE_ROOT: "/opt/remote" },
        stateDir: "/opt/remote/data/userdata",
      },
      {
        platform: "linux" as const,
        env: { T3CODE_REMOTE_MACHINE: "1", SSHCODE_REMOTE_ROOT: "relative/remote" },
        stateDir: "relative/remote/data/userdata",
      },
      {
        platform: "linux" as const,
        env: {
          T3CODE_REMOTE_MACHINE: "1",
          SSHCODE_REMOTE_ROOT: "/opt/remote",
          T3CODE_QA_SANDBOX: "1",
        },
        stateDir: "/opt/remote/data/userdata",
      },
      {
        platform: "darwin" as const,
        env: { HOME: "/Users/owner" },
        stateDir: "/Users/owner/.t3/userdata",
        devUrl: new URL("http://127.0.0.1:5173"),
      },
      {
        platform: "darwin" as const,
        env: { HOME: "/Users/owner" },
        stateDir: "/Users/owner/cloned-userdata",
      },
    ]) {
      const store = yield* check(bad);
      assert.isUndefined(store.peer);
      assert.isUndefined(store.mirror);
      assert.isUndefined(store.browserPeer);
      assert.isUndefined(store.browserImports);
    }
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

it.effect(
  "rolls back both Modal writes on a late second vault failure and keeps the previous selection",
  () => {
    let writes = 0;
    const paste = decodeSave({
      action: "modal-default",
      previous: null,
      selection: {
        kind: "paste",
        tokenId: "example-test-id",
        tokenSecret: "example-test-secret",
        expiresAt: null,
      },
    });
    return withStore(
      (store, directory, removed) =>
        Effect.gen(function* () {
          if (paste.action !== "modal-default") return assert.fail();
          assert.isFalse(JSON.stringify(paste).includes("example-test-"));
          const saved = yield* store.manage(paste);
          const previous = saved[0]!.projectKey!.pairId!;
          const failed = yield* store.manage({ ...paste, previous }).pipe(Effect.flip);
          assert.equal(failed.reason, "storage");
          assert.equal(yield* Queue.size(removed), 2);
          const retired = yield* Queue.takeAll(removed);
          assert.isFalse(saved.some((item) => retired.includes(item.id)));
          assert.deepStrictEqual(yield* store.list(), saved);
          const fs = yield* FileSystem.FileSystem;
          const data = yield* fs.readFileString(directory + "/sshcode-api-keys.json");
          assert.isFalse(data.includes("example-test-"));
          assert.isFalse(data.includes('"staged"'));
        }),
      () => Effect.void,
      () => (++writes === 4 ? Effect.fail(new ApiKeyError({ reason: "storage" })) : Effect.void),
    );
  },
);

it.effect(
  "finalizing a staged replacement does not inherit permissions or connections from an expired key",
  () =>
    withStore(
      (store) =>
        Effect.gen(function* () {
          const links = { isLive: () => true, isLinked: () => false, lineageOf: () => undefined };
          registerThreadLinkAndLineageCheck(links);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              unregisterThreadLinkAndLineageCheck(links);
            }),
          );
          const initial = yield* store.save({
            name: "CUSTOM_SHARED_KEY",
            provider: "OPENAI_API_KEY",
            label: "Initial",
            scope: "all",
            threadId: null,
            expiresAt: (yield* Clock.currentTimeMillis) + 5_000,
            value: Redacted.make("old-fake-value"),
          });
          yield* store.manage({
            action: "assign",
            id: initial.id,
            previous: null,
            replaceId: null,
            projectKey: { provider: "OPENAI_API_KEY", note: "Default" },
          });
          yield* store.manage({
            action: "connect",
            id: initial.id,
            connection: {
              device: "Mac",
              kind: "api",
              tool: "api",
              variable: "API_KEY",
              delivery: "env",
              target: "https://api.openai.com",
            },
          });
          yield* store.allowSaved({
            id: initial.id,
            thread: { id: thread, title: "Test chat" },
            name: "CUSTOM_SHARED_KEY",
            fits: () => true,
          });
          const [before] = yield* store.list();
          assert.isDefined(before?.projectKey);
          assert.isDefined(before?.projectPermissions?.length);
          assert.equal(before?.provider, "OPENAI_API_KEY");

          const staged = yield* store.save({
            requestId: "req-replace-expired",
            name: "CUSTOM_SHARED_KEY",
            label: "Replacement",
            scope: "all",
            threadId: null,
            expiresAt: null,
            value: Redacted.make("new-fake-value"),
          });

          // Advance past the old key's expiry without letting the 1-minute periodic sweep fire.
          yield* TestClock.adjust("6 seconds");
          assert.isTrue(yield* store.finalize(staged.id));

          const [after] = yield* store.list();
          assert.equal(after?.id, staged.id);
          assert.isUndefined(after?.provider);
          assert.isUndefined(after?.projectKey);
          assert.isUndefined(after?.projectPermissions);
          assert.isUndefined(after?.connections);
        }),
      undefined,
      undefined,
      undefined,
      "Mac",
    ),
);

it.effect(
  "full-disk sweeps keep deterministic replication timestamps for expired and legacy keys",
  () =>
    withStore(
      (store, directory) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const expiring = yield* store.save({
            name: "OPENAI_API_KEY",
            label: "Expiring",
            scope: "all",
            threadId: null,
            expiresAt: (yield* Clock.currentTimeMillis) + 60_000,
            value: Redacted.make("expiring-fake-value"),
          });
          // Seed a pre-upgrade legacy Mac key (no revision) directly in the metadata file.
          const file = `${directory}/sshcode-api-keys.json`;
          const raw = JSON.parse(yield* fs.readFileString(file)) as Array<Record<string, unknown>>;
          raw.push({
            id: "legacy-mac-key-id",
            name: "GEMINI_API_KEY_WORK",
            label: "Legacy",
            scope: "all",
            threadId: null,
            createdAt: 123_456,
            expiresAt: null,
          });
          yield* fs.writeFileString(file, JSON.stringify(raw), { mode: 0o600 });

          // Simulate a full disk so sweep cannot persist the tombstone or legacy migration.
          yield* fs.chmod(directory, 0o500);
          yield* Effect.addFinalizer(() => fs.chmod(directory, 0o700).pipe(Effect.ignore));

          yield* TestClock.adjust("61 seconds");
          const first = yield* store.peer!.index;
          yield* TestClock.adjust("10 seconds");
          const second = yield* store.peer!.index;
          assert.deepStrictEqual(second, first);

          const expiredRow = first.find((row) => row.id === expiring.id);
          const legacyRow = first.find((row) => row.id === "legacy-mac-key-id");
          assert.isTrue(expiredRow?.revision.deleted);
          assert.isDefined(legacyRow);

          // Once disk space returns, the persisted revisions match what replication already saw.
          yield* fs.chmod(directory, 0o700);
          yield* TestClock.adjust("10 seconds");
          const persisted = yield* store.peer!.index;
          assert.deepStrictEqual(persisted, first);
        }),
      undefined,
      undefined,
      undefined,
      "Mac",
    ),
);

it.effect(
  "full or refusing store errors never delete, tombstone, or treat listed keys as missing",
  () => {
    let readError: ApiKeyError | undefined;
    let writeError: ApiKeyError | undefined;
    return withStore(
      (store) =>
        Effect.gen(function* () {
          const saved = yield* store.save({
            name: "OPENAI_API_KEY",
            label: "OpenAI",
            scope: "all",
            threadId: null,
            expiresAt: null,
            value: Redacted.make("fixture-keep-me"),
          });

          // Full store on read: prepare, readSaved, shared, canUseProjectKey, and snapshot
          // all report the full-store error; the key stays intact in the list and index.
          readError = new ApiKeyError({
            reason: "storage",
            detail: ApiKeyVault.KEY_STORE_FULL_READ,
          });
          for (const err of [
            yield* store.prepare("OPENAI_API_KEY", thread).pipe(Effect.flip),
            yield* store.readSaved(saved.id, () => true).pipe(Effect.flip),
            yield* store.shared("OPENAI_API_KEY").pipe(Effect.flip),
            yield* store.canUseProjectKey!("OPENAI_API_KEY", saved.id, thread).pipe(Effect.flip),
            yield* store.peer!.snapshot.pipe(Effect.flip),
          ]) {
            assert.equal(err.reason, "storage");
            assert.equal(err.message, ApiKeyVault.KEY_STORE_FULL_READ);
          }

          // Refusing / locked store on read: same guarantees.
          readError = new ApiKeyError({
            reason: "storage",
            detail: ApiKeyVault.KEY_STORE_LOCKED,
          });
          const lockedErr = yield* store.prepare("OPENAI_API_KEY", thread).pipe(Effect.flip);
          assert.equal(lockedErr.reason, "storage");
          assert.equal(lockedErr.message, ApiKeyVault.KEY_STORE_LOCKED);

          // Full store on save: fails with actionable message and leaves existing keys intact.
          readError = undefined;
          writeError = new ApiKeyError({
            reason: "storage",
            detail: ApiKeyVault.KEY_STORE_FULL_WRITE,
          });
          const saveErr = yield* store
            .save({
              name: "ANTHROPIC_API_KEY",
              label: "Anthropic",
              scope: "all",
              threadId: null,
              expiresAt: null,
              value: Redacted.make("fixture-second"),
            })
            .pipe(Effect.flip);
          assert.equal(saveErr.reason, "storage");
          assert.equal(saveErr.message, ApiKeyVault.KEY_STORE_FULL_WRITE);

          writeError = undefined;
          const listed = yield* store.list();
          assert.deepStrictEqual(
            listed.map((k) => k.id),
            [saved.id],
          );
          const index = yield* store.peer!.index;
          assert.isFalse(index[0]?.revision.deleted);
          const ticket = yield* store.prepare("OPENAI_API_KEY", thread);
          assert.equal(Redacted.value((yield* store.redeem(ticket)).value), "fixture-keep-me");
        }),
      () => (readError ? Effect.fail(readError) : Effect.void),
      () => (writeError ? Effect.fail(writeError) : Effect.void),
      undefined,
      "Remote",
    );
  },
);
