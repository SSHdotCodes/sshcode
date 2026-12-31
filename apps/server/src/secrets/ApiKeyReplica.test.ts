import {
  registerThreadLinkAndLineageCheck,
  unregisterThreadLinkAndLineageCheck,
} from "../bots/botsRuntime.ts";
import { apiKeyProvider } from "./ApiKeyProvider.ts";
import { projectTarget, projectListing } from "./ProjectKeys.ts";
import { reconcile, type WireKey } from "./ApiKeyLedger.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ApiKeyError,
  ThreadId,
  projectProviders,
  MODAL_ID,
  MODAL_SECRET,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../config.ts";
import * as ApiKeyStore from "./ApiKeyStore.ts";
import * as ApiKeyVault from "./ApiKeyVault.ts";
import type { Writer } from "./ApiKeyLedger.ts";

type Store = ApiKeyStore.ApiKeyStore["Service"];
const threadId = ThreadId.make("fake-thread");
const input = {
  threadId,
  scope: "all" as const,
  label: "Throwaway",
  name: "TEST_API_KEY",
  expiresAt: null,
  value: Redacted.make("private-fixture-one"),
};
const binding = {
  device: "Remote",
  kind: "mcp",
  tool: "test-server",
  variable: "TEST_TOKEN",
  target: "https://test.invalid/mcp",
  delivery: "env",
} as const;
type Vault = ApiKeyVault.ApiKeyVault["Service"];
const withPair = <A, E, R>(
  run: (mac: Store, remote: Store, remoteVault: Vault) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const make = (machine: Writer) =>
      Effect.gen(function* () {
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "sshcode-fake-keys-" });
        return yield* Effect.gen(function* () {
          return {
            store: yield* ApiKeyStore.ApiKeyStore,
            vault: yield* ApiKeyVault.ApiKeyVault,
            home,
          };
        }).pipe(
          Effect.provide(
            ApiKeyStore.layerForDevice(machine).pipe(
              Layer.provideMerge(Layer.fresh(ApiKeyVault.layerMemory)),
              Layer.provide(ServerConfig.layerTest(home, home)),
            ),
          ),
        );
      });
    const mac = yield* make("Mac"),
      remote = yield* make("Remote");
    const answer = yield* run(mac.store, remote.store, remote.vault);
    for (const { home } of [mac, remote]) {
      const raw = yield* fs
        .readFileString(home + "/userdata/sshcode-api-keys.json")
        .pipe(Effect.orElseSucceed(() => ""));
      assert.isFalse(raw.includes("private-fixture"));
    }
    return answer;
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped);
const sync = (from: Store, to: Store) =>
  Effect.gen(function* () {
    const changes = yield* from.peer!.snapshot;
    assert.isFalse(JSON.stringify(changes).includes("private-fixture"));
    yield* to.peer!.receive(changes);
    yield* from.peer!.confirm(to.peer!.machine, yield* to.peer!.index);
  });
const matches = (store: Store, fixture: string) =>
  store
    .shared(input.name)
    .pipe(Effect.map((x) => x !== undefined && Redacted.value(x) === fixture));

const openAI = { provider: "OPENAI_API_KEY", note: "Keep experiments separate" };
it.effect(
  "replicates explicit approvals, preserves the chosen default, and propagates revocation across both computers",
  () =>
    withPair((mac, remote) =>
      Effect.gen(function* () {
        const privacy = { isLive: () => true, isLinked: () => false, lineageOf: () => undefined };
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            registerThreadLinkAndLineageCheck(privacy);
          }),
          () =>
            Effect.sync(() => {
              unregisterThreadLinkAndLineageCheck(privacy);
            }),
        );
        const saved = yield* mac.save(input);
        yield* mac.manage({
          id: saved.id,
          action: "assign",
          previous: null,
          projectKey: openAI,
          replaceId: null,
        });
        yield* sync(mac, remote);
        const caller = {
          chat: { device: "Mac" as const, id: threadId, title: "A durable chat" },
          thread: threadId,
          project: { id: "sample", name: "Example" },
          current: async () => true,
          privateNow: () => true,
        };
        const remoteCaller = { ...caller, chat: { ...caller.chat, device: "Remote" as const } };
        const macCommands = mac.projectCommands!,
          remoteCommands = remote.projectCommands!;
        const ask = yield* macCommands.request(caller, [openAI.provider], false);
        assert.isDefined(ask.access);
        const grant = yield* macCommands.approve(threadId, ask.access!);
        yield* sync(mac, remote);
        assert.equal((yield* remote.list())[0]?.projectPermissions?.[0]?.id, grant);
        // A different computer using the same string as an id is still a different chat.
        assert.isDefined(
          (yield* remoteCommands.request(remoteCaller, [openAI.provider], false)).access,
        );
        assert.isTrue(
          (yield* remoteCommands.request(
            { ...remoteCaller, peerGrants: [grant] },
            [openAI.provider],
            false,
          )).ready,
        );
        yield* remoteCommands.revoke(grant);
        yield* sync(remote, mac);
        assert.isUndefined((yield* mac.list())[0]?.projectPermissions);
        assert.equal((yield* mac.list())[0]?.projectKey?.provider, openAI.provider);
        assert.isDefined((yield* macCommands.request(caller, [openAI.provider], false)).access);
      }),
    ),
);
it.effect(
  "an approval of a key that is no default stays on its computer through synced edits",
  () =>
    withPair((mac, remote) =>
      Effect.gen(function* () {
        const privacy = { isLive: () => true, isLinked: () => false, lineageOf: () => undefined };
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            registerThreadLinkAndLineageCheck(privacy);
          }),
          () =>
            Effect.sync(() => {
              unregisterThreadLinkAndLineageCheck(privacy);
            }),
        );
        const saved = yield* mac.save({ ...input, provider: openAI.provider });
        yield* sync(mac, remote);
        const chat = { device: "Mac" as const, id: threadId, title: "A durable chat" };
        const caller = {
          chat,
          thread: threadId,
          project: { id: "sample", name: "Example" },
          current: async () => true,
          privateNow: () => true,
        };
        const ready = mac.projectCommands!.request(caller, [input.name], false);
        assert.isDefined((yield* ready).access);
        yield* mac.projectCommands!.approveSaved(chat, saved.id);
        assert.isTrue((yield* ready).ready);
        yield* sync(mac, remote);
        assert.isUndefined((yield* remote.list())[0]?.projectPermissions);
        yield* remote.updateExpiry({ id: saved.id, expiresAt: 365 * 86_400_000 });
        yield* sync(remote, mac);
        assert.equal((yield* mac.list())[0]?.expiresAt, 365 * 86_400_000);
        assert.isTrue((yield* ready).ready);
        // A proxy chosen elsewhere is another recipient, also after it is removed again.
        const proxy = {
          device: "Mac",
          kind: "api",
          tool: "api",
          variable: "API_KEY",
          target: "https://proxy.example",
          providerProxy: true,
          delivery: "env",
        } as const;
        yield* remote.manage({ action: "connect", id: saved.id, connection: proxy });
        yield* sync(remote, mac);
        yield* remote.manage({ action: "disconnect", id: saved.id, connection: proxy });
        yield* sync(remote, mac);
        assert.isDefined((yield* ready).access);
        yield* mac.projectCommands!.approveSaved(chat, saved.id);
        assert.isTrue((yield* ready).ready);
        // Nor does an approval pass to a replacement that belongs to another provider.
        const moved = yield* mac.save({ ...input, provider: "OPENROUTER_API_KEY" });
        assert.isUndefined(
          (yield* mac.list()).find((key) => key.id === moved.id)?.projectPermissions,
        );
        yield* sync(mac, remote);
        // Making it the default elsewhere starts its approvals afresh.
        yield* mac.projectCommands!.approveSaved(chat, moved.id);
        assert.isTrue((yield* ready).ready);
        yield* remote.manage({
          id: moved.id,
          action: "assign",
          previous: null,
          projectKey: { provider: "OPENROUTER_API_KEY" },
          replaceId: null,
        });
        yield* sync(remote, mac);
        assert.isDefined((yield* ready).access);
      }),
    ),
);
it.effect(
  "syncs an expiry and a provider choice together in both directions and rejects stale edits",
  () =>
    withPair((mac, remote) =>
      Effect.gen(function* () {
        const year = 365 * 86_400_000;
        const week = 7 * 86_400_000;
        const [saved] = yield* remote.manage({
          action: "add-project",
          name: input.name,
          secret: input.value,
          projectKey: openAI,
          replaceId: null,
          expiresAt: year,
        });
        yield* sync(remote, mac);
        const id = saved!.id;
        for (const s of [mac, remote]) {
          const actual = (yield* s.redeem(yield* s.prepare(openAI.provider, threadId))).item;
          assert.equal(actual.id, id);
          assert.equal(actual.expiresAt, year);
          assert.deepStrictEqual(actual.projectKey, openAI);
        }
        const next = { provider: "ANTHROPIC_API_KEY" };
        const assign = {
          action: "assign",
          id,
          projectKey: next,
          previous: openAI,
          replaceId: null,
        } as const;
        yield* mac.manage({ ...assign, expiry: { previous: year, expiresAt: week } });
        yield* sync(mac, remote);
        for (const s of [remote, mac]) {
          const updated = (yield* s.redeem(yield* s.prepare(next.provider, threadId))).item;
          assert.equal(updated.id, id);
          assert.equal(updated.expiresAt, week);
          assert.equal(
            (yield* s.prepare(openAI.provider, threadId).pipe(Effect.flip)).reason,
            "unavailable",
          );
        }
        const reversal = { ...assign, previous: next, projectKey: openAI };
        assert.equal(
          (yield* remote
            .manage({ ...reversal, expiry: { previous: year, expiresAt: null } })
            .pipe(Effect.flip)).reason,
          "invalid_project",
        );
        yield* TestClock.adjust("1 second");
        assert.equal(
          (yield* remote
            .manage({ ...reversal, expiry: { previous: week, expiresAt: 1 } })
            .pipe(Effect.flip)).reason,
          "invalid_expiry",
        );
        yield* sync(remote, mac);
        assert.equal((yield* mac.list())[0]?.expiresAt, week);
        assert.deepStrictEqual((yield* mac.list())[0]?.projectKey, next);
        yield* TestClock.adjust("7 days");
        for (const s of [remote, mac]) {
          assert.equal(
            (yield* s.prepare(next.provider, threadId).pipe(Effect.flip)).reason,
            "unavailable",
          );
        }
      }),
    ),
);
it.effect("moves only an owner-selected alias between devices and invalidates old tickets", () =>
  withPair((mac, remote) =>
    Effect.gen(function* () {
      const saved = yield* mac.save(input);
      yield* mac.manage({
        id: saved.id,
        action: "assign",
        previous: null,
        projectKey: openAI,
        replaceId: null,
      });
      yield* sync(mac, remote);
      assert.isUndefined(yield* remote.shared(openAI.provider));
      const listed = yield* remote.list(threadId);
      assert.equal(projectTarget(listed[0]!, "Remote"), "https://api.openai.com");
      assert.equal(projectListing(listed)[0]?.savedAs, input.name);
      const pending = yield* remote.prepare(openAI.provider, threadId);
      const newEntry = yield* remote.save({ ...input, name: "SECOND_KEY" });
      assert.equal(
        (yield* remote
          .manage({
            id: newEntry.id,
            action: "assign",
            previous: null,
            projectKey: openAI,
            replaceId: null,
          })
          .pipe(Effect.flip)).reason,
        "invalid_project",
      );
      yield* remote.manage({
        id: newEntry.id,
        action: "assign",
        previous: null,
        projectKey: openAI,
        replaceId: saved.id,
      });
      assert.equal((yield* remote.redeem(pending).pipe(Effect.flip)).reason, "unavailable");
      yield* sync(remote, mac);
      const valid = yield* mac.prepare(openAI.provider, threadId);
      const redeemed = yield* mac.redeem(valid);
      assert.equal(redeemed.name, openAI.provider);
      assert.equal(redeemed.item.id, newEntry.id);
      const rotated = yield* mac.save({
        ...input,
        name: "SECOND_KEY",
        expectedId: newEntry.id,
        value: Redacted.make("private-fixture-two"),
      });
      yield* sync(mac, remote);
      const ticket = yield* remote.prepare(openAI.provider, threadId);
      assert.equal((yield* remote.redeem(ticket)).item.id, rotated.id);
      yield* mac.remove(rotated.id);
      yield* sync(mac, remote);
      assert.equal(
        (yield* remote.prepare(openAI.provider, threadId).pipe(Effect.flip)).reason,
        "unavailable",
      );
      assert.isUndefined((yield* mac.peer!.index).find((x) => x.id === rotated.id)?.projectKey);
    }),
  ),
);
it.effect(
  "pastes a project key atomically and keeps a Mistral project key out of the provider login",
  () =>
    withPair((mac, remote) =>
      Effect.gen(function* () {
        const name = "MISTRAL_API_KEY";
        const meta = yield* mac.manage({
          action: "add-project",
          expiresAt: null,
          name,
          projectKey: { provider: name },
          replaceId: null,
          secret: input.value,
        });
        assert.equal(meta[0]?.projectKey?.provider, name);
        assert.isFalse(JSON.stringify(meta).includes("private-fixture"));
        yield* sync(mac, remote);
        for (const s of [mac, remote]) {
          assert.isUndefined(yield* s.shared(name, { forProvider: true }));
          assert.equal((yield* s.redeem(yield* s.prepare(name, threadId))).name, name);
          assert.equal(
            (yield* s
              .manage({
                id: meta[0]!.id,
                action: "connect",
                connection: {
                  kind: "harness",
                  device: "Mac",
                  tool: "mistral",
                  target: "https://api.mistral.ai",
                  variable: name,
                  baseVariable: "MISTRAL_API_BASE",
                  delivery: "env",
                },
              })
              .pipe(Effect.flip)).reason,
            "invalid_connection",
          );
        }
        const paste = {
          action: "add-project",
          expiresAt: null,
          name: "OTHER_API_KEY",
          replaceId: null,
          secret: input.value,
        } as const;
        for (const projectKey of [
          { provider: name },
          { provider: "NODE_API_KEY", custom: { title: "Test", origin: "https://test.invalid" } },
          { provider: "OPENAI_API_KEY", custom: { title: "Fake", origin: "https://test.invalid" } },
          { provider: "LOCAL_API_KEY", custom: { title: "Fake", origin: "http://test.invalid" } },
        ]) {
          assert.equal(
            (yield* mac.manage({ ...paste, projectKey }).pipe(Effect.flip)).reason,
            "invalid_project",
          );
          assert.equal((yield* mac.list()).length, 1);
        }
        yield* remote.manage({
          action: "assign",
          id: meta[0]!.id,
          previous: { provider: name },
          projectKey: null,
          replaceId: null,
        });
        yield* sync(remote, mac);
        for (const s of [mac, remote]) {
          assert.isNull((yield* s.list())[0]?.projectKey);
          assert.isDefined(yield* s.shared(name));
          assert.isUndefined(yield* s.shared(name, { forProvider: true }));
        }
      }),
    ),
);
it.effect("starts with no Gemini choice and only uses Ultra after a synced owner selection", () =>
  withPair((mac, remote) =>
    Effect.gen(function* () {
      const name = "GEMINI_API_KEY_AUTO",
        alias = "GEMINI_API_KEY";
      const { id } = yield* mac.save({ ...input, name });
      yield* sync(mac, remote);
      for (const s of [mac, remote]) {
        assert.isUndefined(
          projectListing(yield* s.list(threadId)).find((row) => row.name === alias),
        );
        assert.equal((yield* s.prepare(alias, threadId).pipe(Effect.flip)).reason, "unavailable");
      }
      yield* mac.manage({
        action: "assign",
        id,
        previous: null,
        projectKey: { provider: alias },
        replaceId: null,
      });
      yield* sync(mac, remote);
      for (const side of [mac, remote]) {
        const listing = projectListing(yield* side.list(threadId));
        assert.isTrue(listing.some((row) => row.name === alias));
        assert.isTrue(listing.every((row) => !("rule" in row)));
      }
      const res = yield* remote.redeem(yield* remote.prepare(alias, threadId));
      assert.equal(res.item.id, id);
      assert.equal(projectTarget(res.item, "Remote"), "https://generativelanguage.googleapis.com");
      assert.isUndefined(apiKeyProvider(res.item, "Remote"));
      assert.isDefined(yield* mac.shared(name));
      assert.isUndefined(yield* remote.shared(name, { forProvider: true }));
      assert.equal(
        (yield* mac
          .manage({
            action: "assign",
            id,
            previous: { provider: alias },
            projectKey: openAI,
            replaceId: null,
          })
          .pipe(Effect.flip)).reason,
        "invalid_project",
      );
      yield* mac.manage({
        action: "assign",
        id,
        previous: { provider: alias },
        projectKey: null,
        replaceId: null,
      });
      yield* sync(mac, remote);
      assert.equal(
        (yield* remote.prepare(alias, threadId).pipe(Effect.flip)).reason,
        "unavailable",
      );
    }),
  ),
);
it.effect("a chat grant wins over a default and an extra never takes over on expiry", () =>
  withPair((mac, remote) =>
    Effect.gen(function* () {
      const a = yield* mac.save({ ...input, expiresAt: 1000 });
      const b = yield* mac.save({ ...input, name: "SECOND_KEY" });
      yield* mac.manage({
        action: "assign",
        id: a.id,
        previous: null,
        projectKey: openAI,
        replaceId: null,
      });
      yield* mac.manage({
        action: "assign",
        id: b.id,
        previous: null,
        projectKey: { ...openAI, account: "Account 2" },
        replaceId: null,
      });
      yield* sync(mac, remote);
      const c = yield* mac.save({ ...input, name: openAI.provider, scope: "chat" });
      assert.equal(
        (yield* mac.redeem(yield* mac.prepare(openAI.provider, threadId))).item.id,
        c.id,
      );
      assert.equal(
        (yield* remote
          .prepare(openAI.provider, threadId, { includeShared: false })
          .pipe(Effect.flip)).reason,
        "unavailable",
      );
      yield* TestClock.adjust("2 seconds");
      assert.equal(
        (yield* remote.prepare(openAI.provider, threadId).pipe(Effect.flip)).reason,
        "unavailable",
      );
      assert.equal(
        (yield* remote.redeem(yield* remote.prepare("SECOND_KEY", threadId))).item.id,
        b.id,
      );
    }),
  ),
);

it.effect("save once, use while offline, rotate from the peer and retain the connection", () =>
  withPair((mac, remote) =>
    Effect.gen(function* () {
      const saved = yield* mac.save(input);
      assert.equal((yield* mac.peer!.index).length, 1);
      yield* mac.manage({ action: "connect", id: saved.id, connection: binding });
      yield* sync(mac, remote);
      assert.isTrue(yield* matches(remote, "private-fixture-one"));
      assert.sameMembers([...(yield* mac.list())[0]!.devices!], ["Mac", "Remote"]);
      const issued = yield* mac.prepare(input.name, threadId);
      yield* remote.manage({
        action: "save",
        name: input.name,
        replaceId: saved.id,
        secret: Redacted.make("private-fixture-two"),
      });
      assert.isTrue(yield* matches(mac, "private-fixture-one"));
      assert.isTrue(yield* matches(remote, "private-fixture-two"));
      yield* sync(remote, mac);
      yield* sync(mac, remote);
      assert.isTrue(yield* matches(mac, "private-fixture-two"));
      assert.deepEqual((yield* mac.list())[0]?.connections, [binding]);
      assert.equal((yield* mac.redeem(issued).pipe(Effect.flip)).reason, "unavailable");
    }),
  ),
);
it.effect("a computer whose vault forgot its values gets them back at the next sync", () =>
  withPair((mac, remote, remoteVault) =>
    Effect.gen(function* () {
      const saved = yield* mac.save(input);
      yield* sync(mac, remote);
      yield* remoteVault.remove(saved.id);
      assert.isFalse(yield* matches(remote, "private-fixture-one"));
      yield* sync(mac, remote);
      assert.isTrue(yield* matches(remote, "private-fixture-one"));

      // Also when the key changed in the meantime.
      yield* remoteVault.remove(saved.id);
      yield* mac.manage({ action: "connect", id: saved.id, connection: binding });
      yield* sync(mac, remote);
      assert.isTrue(yield* matches(remote, "private-fixture-one"));

      // A deleted key does not come back, nor does an old copy of it.
      const old = yield* mac.peer!.snapshot;
      yield* remote.remove(saved.id);
      yield* remote.peer!.receive(old);
      assert.isUndefined(yield* remoteVault.get(saved.id));
    }),
  ),
);
it.effect("keeps chat credentials and uncommitted saves off both transports", () =>
  withPair((mac, remote) =>
    Effect.gen(function* () {
      yield* mac.save({ ...input, scope: "chat" });
      const staged = yield* mac.save({ ...input, requestId: "test-request" });
      assert.lengthOf(yield* mac.peer!.snapshot, 0);
      yield* sync(mac, remote);
      assert.lengthOf(yield* remote.list(), 0);
      yield* mac.finalize(staged.id);
      yield* mac.finalize(staged.id);
      yield* sync(mac, remote);
      assert.lengthOf(yield* mac.list(), 2);
      assert.lengthOf(yield* remote.list(), 1);
      assert.equal((yield* remote.list())[0]?.scope, "all");
    }),
  ),
);
it.effect(
  "deletion defeats a simultaneous expiry change, rotation, stale replay and an empty inventory",
  () =>
    withPair((mac, remote) =>
      Effect.gen(function* () {
        const first = yield* mac.save(input);
        yield* sync(mac, remote);
        const old = yield* mac.peer!.snapshot;
        yield* mac.peer!.receive([]);
        assert.isTrue(yield* matches(mac, "private-fixture-one"));
        yield* remote.updateExpiry({ id: first.id, expiresAt: 20_000 });
        yield* remote.save({ ...input, value: Redacted.make("private-fixture-rotated") });
        yield* mac.remove(first.id);
        const a = yield* mac.peer!.snapshot,
          b = yield* remote.peer!.snapshot;
        yield* mac.peer!.receive(b);
        yield* remote.peer!.receive(a);
        assert.deepEqual(yield* mac.peer!.index, yield* remote.peer!.index);
        for (const host of [mac, remote]) {
          yield* host.peer!.receive(old);
          assert.lengthOf(yield* host.list(), 0);
          assert.isUndefined(yield* host.shared(input.name));
          assert.isUndefined((yield* host.peer!.snapshot)[0]!.value);
        }
        yield* mac.save({ ...input, value: Redacted.make("private-fixture-new") });
        yield* sync(mac, remote);
        assert.isTrue(yield* matches(remote, "private-fixture-new"));
      }),
    ),
);
it.effect(
  "expiry works while disconnected and malformed or incomplete changes fail before writing",
  () =>
    withPair((mac, remote) =>
      Effect.gen(function* () {
        yield* remote.save({ ...input, expiresAt: 20_000 });
        const first = (yield* remote.peer!.snapshot)[0]!;
        for (const changes of [
          [{ item: first.item }],
          [first, first],
          [{ ...first, item: { ...first.item, id: "../../invalid" } }],
        ]) {
          assert.equal((yield* mac.peer!.receive(changes).pipe(Effect.flip)).reason, "storage");
          assert.lengthOf(yield* mac.list(), 0);
        }
        yield* sync(remote, mac);
        yield* TestClock.adjust(20_001);
        assert.isUndefined(yield* mac.shared(input.name));
        yield* sync(mac, remote);
        assert.isUndefined(yield* remote.shared(input.name));
      }),
    ),
);
it.effect("keeps provider plan sessions independent of MCP credential bindings", () =>
  withPair((mac) =>
    Effect.gen(function* () {
      const key = yield* mac.save({ ...input, name: "ANTHROPIC_API_KEY" });
      for (const tool of ["claude", "codex", "claude-code"]) {
        const result = yield* mac
          .manage({
            action: "connect",
            id: key.id,
            connection: { ...binding, tool, kind: "harness" },
          })
          .pipe(Effect.flip);
        assert.equal(result.reason, "invalid_connection");
      }
      const differentOrigin = yield* mac
        .manage({ action: "connect", id: key.id, connection: binding })
        .pipe(Effect.flip);
      assert.equal(differentOrigin.reason, "invalid_connection");
      const own = { ...binding, target: "https://api.anthropic.com" };
      yield* mac.manage({ action: "connect", id: key.id, connection: own });
      yield* mac.manage({ action: "disconnect", id: key.id, connection: own });
      assert.isUndefined((yield* mac.list())[0]?.connections);
    }),
  ),
);

it.effect(
  "a proxy or private file is a proposal until the owner approves that exact destination",
  () =>
    withPair((mac, remote) =>
      Effect.gen(function* () {
        const name = "OPENROUTER_API_KEY";
        const item = yield* mac.save({ ...input, name });
        const endpoint = yield* mac.propose!(
          item.id,
          {
            ...binding,
            kind: "api",
            tool: "api",
            variable: "API_KEY",
            target: "https://proxy.example.invalid/api",
          },
          [],
        );
        assert.isTrue(endpoint.providerProxy);
        const apiOnRemote = Effect.map(remote.list(), (rows) => apiKeyProvider(rows[0]!, "Remote"));
        yield* sync(mac, remote);
        assert.equal(yield* apiOnRemote, "https://openrouter.ai");
        yield* mac.manage({ action: "connect", id: item.id, connection: endpoint });
        yield* sync(mac, remote);
        assert.equal(yield* apiOnRemote, endpoint.target);
        assert.equal(apiKeyProvider((yield* mac.list())[0]!, "Mac"), "https://openrouter.ai");
        const template = '{"token":"{{KEY}}"}';
        const config = yield* mac.propose!(
          item.id,
          {
            device: "Remote",
            kind: "command",
            tool: "example",
            variable: "EXAMPLE_CONFIG",
            target: "/opt/fixture",
            delivery: "file",
            fileTemplate: template,
          },
          ["--config", "{{EXAMPLE_CONFIG}}"],
        );
        assert.equal(config.fileTemplate, template);
        assert.isUndefined(yield* mac.resolveTool!(name, config));
        yield* mac.manage({ action: "connect", id: item.id, connection: config });
        yield* sync(mac, remote);
        assert.isDefined(yield* remote.resolveTool!(name, config));
        assert.isUndefined(
          yield* remote.resolveTool!(name, { ...config, fileTemplate: "changed {{KEY}}" }),
        );
        yield* mac.manage({ action: "disconnect", id: item.id, connection: endpoint });
        yield* sync(mac, remote);
        assert.equal(yield* apiOnRemote, "https://openrouter.ai");
      }),
    ),
);

it.effect(
  "a proposal says where a linked program leads, and one that is not there is refused",
  () =>
    withPair((mac) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const folder = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const link = `${folder}/python`;
        const real = yield* fs.realPath("/bin/sh");
        yield* fs.symlink(real, link);
        const key = yield* mac.save(input);
        const program = {
          ...binding,
          device: "Mac" as const,
          kind: "service" as const,
          target: link,
        };
        const proposal = yield* mac.propose!(key.id, program, ["run.py"]);
        assert.equal(proposal.resolved, real);
        yield* mac.manage({ action: "connect", id: key.id, connection: proposal });
        assert.deepEqual((yield* mac.list())[0]?.connections, [proposal]);
        // The same thing again is the connection it has.
        assert.deepEqual(yield* mac.propose!(key.id, program, ["run.py"]), proposal);
        const error = yield* mac.propose!(
          key.id,
          { ...program, target: `${folder}/gone` },
          [],
        ).pipe(Effect.flip);
        assert.equal(error.message, `There is no program at ${folder}/gone.`);
      }),
    ),
);

it.effect("an agent can suggest a destination but only an owner command can connect it", () =>
  withPair((mac, remote) =>
    Effect.gen(function* () {
      const key = yield* mac.save(input);
      const proposal = yield* mac.propose!(key.id, binding, []);
      assert.isUndefined((yield* mac.list())[0]?.connections);
      yield* sync(mac, remote);
      assert.isUndefined(yield* remote.resolveTool!(key.name, proposal));
      yield* mac.manage({ action: "connect", id: key.id, connection: proposal });
      yield* sync(mac, remote);
      assert.isDefined(yield* remote.resolveTool!(key.name, proposal));
      assert.isUndefined(
        yield* remote.resolveTool!(key.name, { ...proposal, target: "https://other.invalid/mcp" }),
      );
      yield* mac.manage({ action: "disconnect", id: key.id, connection: proposal });
      yield* sync(mac, remote);
      assert.isUndefined(yield* remote.resolveTool!(key.name, proposal));
      for (const variable of [
        "NODE_EXTRA_CA_CERTS",
        "GIT_SSH",
        "PATH",
        "LD_PRELOAD",
        "http_proxy",
      ]) {
        const error = yield* mac.propose!(key.id, { ...binding, variable }, []).pipe(Effect.flip);
        assert.equal(error.reason, "invalid_connection");
      }
      assert.equal(
        (yield* mac.propose!(key.id, { ...binding, delivery: "file" }, []).pipe(Effect.flip))
          .reason,
        "invalid_connection",
      );
    }),
  ),
);

it.effect(
  "reconcile converges symmetrically and receive blocks resurrection, bad clocks, and bad targets",
  () =>
    withPair((mac, remote) =>
      Effect.gen(function* () {
        // Concurrent edits with identical (deleted, createdAt, at, by, id) must pick the same winner on both hosts.
        const baseWire: WireKey = {
          id: "same-id",
          name: "SYNC_KEY",
          label: "Sync",
          scope: "all",
          threadId: null,
          createdAt: 100,
          expiresAt: null,
          revision: { Mac: 3, Remote: 0, deleted: false, at: 200, by: "Mac" },
          connections: [binding],
        };
        const peerWire: WireKey = {
          ...baseWire,
          revision: { Mac: 2, Remote: 1, deleted: false, at: 200, by: "Mac" },
          connections: [],
        };
        const fromMac = reconcile(baseWire, peerWire);
        const fromRemote = reconcile(peerWire, baseWire);
        assert.deepEqual(fromMac.winner, fromRemote.winner);
        assert.deepEqual(fromMac.revision, fromRemote.revision);

        // Chat-only key is never overwritten even if an incoming wire key reuses its id.
        const chatKey = yield* remote.save({ ...input, scope: "chat", name: "LOCAL_CHAT_KEY" });
        const macKey = yield* mac.save(input);
        const macSnap = yield* mac.peer!.snapshot;
        yield* remote.peer!.receive([
          { ...macSnap[0]!, item: { ...macSnap[0]!.item, id: chatKey.id } },
        ]);
        assert.lengthOf(yield* remote.list(threadId), 1);
        assert.equal((yield* remote.list(threadId))[0]!.scope, "chat");
        assert.equal((yield* remote.list(threadId))[0]!.name, "LOCAL_CHAT_KEY");

        // Tombstone ID cannot be resurrected by a higher-counter non-deleted wire packet.
        yield* sync(mac, remote);
        yield* mac.remove(macKey.id);
        yield* sync(mac, remote);
        const tombstone = (yield* remote.peer!.index)[0]!;
        assert.isTrue(tombstone.revision.deleted);
        const resurrect = yield* remote
          .peer!.receive([
            {
              item: {
                ...macSnap[0]!.item,
                id: tombstone.id,
                revision: {
                  Mac: tombstone.revision.Mac + 1,
                  Remote: 0,
                  deleted: false,
                  at: 999,
                  by: "Mac",
                },
              },
              value: Redacted.make("private-fixture-resurrect"),
            },
          ])
          .pipe(Effect.flip);
        assert.equal(resurrect.reason, "storage");
        assert.isUndefined(yield* remote.shared(input.name));

        // Malformed vector clocks, tombstones with connections/expiry, duplicate connection slots,
        // trailing dot-segment paths, and dangerous harness baseVariable prefixes are rejected before writing.
        const fresh = yield* mac.save({ ...input, name: "GUARD_KEY" });
        const validRow = (yield* mac.peer!.snapshot).find((r) => r.item.id === fresh.id)!;
        const badPackets = [
          // Zero clock
          [
            {
              ...validRow,
              item: {
                ...validRow.item,
                revision: { Mac: 0, Remote: 0, deleted: false, at: 1, by: "Mac" as const },
              },
            },
          ],
          // Author counter is 0
          [
            {
              ...validRow,
              item: {
                ...validRow.item,
                revision: { Mac: 0, Remote: 1, deleted: false, at: 1, by: "Mac" as const },
              },
            },
          ],
          // Tombstone carrying connections
          [
            {
              item: {
                ...validRow.item,
                revision: { Mac: 2, Remote: 0, deleted: true, at: 2, by: "Mac" as const },
                connections: [binding],
              },
            },
          ],
          // Tombstone carrying expiresAt
          [
            {
              item: {
                ...validRow.item,
                expiresAt: 99_999,
                revision: { Mac: 2, Remote: 0, deleted: true, at: 2, by: "Mac" as const },
                connections: [],
              },
            },
          ],
          // Duplicate connection slot
          [
            {
              ...validRow,
              item: {
                ...validRow.item,
                connections: [binding, { ...binding, target: "https://other.invalid/mcp" }],
              },
            },
          ],
          // Trailing dot-segment executable path
          [
            {
              ...validRow,
              item: {
                ...validRow.item,
                connections: [
                  {
                    device: "Remote" as const,
                    kind: "command" as const,
                    tool: "example",
                    variable: "EXAMPLE_TOKEN",
                    target: "/usr/bin/..",
                    argsDigest: "a".repeat(64),
                    delivery: "env" as const,
                  },
                ],
              },
            },
          ],
          // Dangerous harness baseVariable prefix
          [
            {
              ...validRow,
              item: {
                ...validRow.item,
                connections: [
                  {
                    device: "Remote" as const,
                    kind: "harness" as const,
                    tool: "example",
                    variable: "EXAMPLE_API_KEY",
                    baseVariable: "ELECTRON_API_BASE",
                    target: "https://api.example.invalid",
                    delivery: "env" as const,
                  },
                ],
              },
            },
          ],
        ];
        for (const packet of badPackets) {
          assert.equal((yield* remote.peer!.receive(packet).pipe(Effect.flip)).reason, "storage");
          assert.isUndefined(yield* remote.shared("GUARD_KEY"));
        }
      }),
    ),
);

it.effect(
  "propose strips forged proxy flags, blocks dot-segment paths and Ultra, and clears on delete/rotate",
  () =>
    withPair((mac, remote) =>
      Effect.gen(function* () {
        const openAi = yield* mac.save({ ...input, name: "OPENAI_API_KEY" });
        // Caller-supplied providerProxy: true on default origin is stripped; custom origin forces it.
        const defaultProposal = yield* mac.propose!(
          openAi.id,
          {
            device: "Remote",
            kind: "api",
            tool: "api",
            variable: "API_KEY",
            target: "https://api.openai.com",
            providerProxy: true,
            delivery: "env",
          },
          [],
        );
        assert.isUndefined(defaultProposal.providerProxy);
        for (const badTarget of ["/usr/bin/.", "/usr/bin/.."]) {
          const err = yield* mac.propose!(
            openAi.id,
            {
              device: "Remote",
              kind: "command",
              tool: "example",
              variable: "EXAMPLE_TOKEN",
              target: badTarget,
              delivery: "env",
            },
            [],
          ).pipe(Effect.flip);
          assert.equal(err.reason, "invalid_connection");
        }
        const badHarness = yield* mac.propose!(
          openAi.id,
          {
            device: "Remote",
            kind: "harness",
            tool: "example",
            variable: "OPENAI_API_KEY",
            baseVariable: "NODE_API_URL",
            target: "https://api.openai.com",
            delivery: "env",
          },
          [],
        ).pipe(Effect.flip);
        assert.equal(badHarness.reason, "invalid_connection");

        const ultra = yield* mac.save({ ...input, name: "GEMINI_API_KEY_AUTO" });
        assert.equal(
          (yield* mac.propose!(
            ultra.id,
            {
              device: "Remote",
              kind: "api",
              tool: "api",
              variable: "API_KEY",
              target: "https://generativelanguage.googleapis.com",
              delivery: "env",
            },
            [],
          ).pipe(Effect.flip)).reason,
          "invalid_connection",
        );

        // Disconnecting an absent binding is a no-op (no spurious revision bump).
        const before = (yield* mac.peer!.index).find((r) => r.id === openAi.id)!;
        yield* mac.manage({ action: "disconnect", id: openAi.id, connection: defaultProposal });
        const after = (yield* mac.peer!.index).find((r) => r.id === openAi.id)!;
        assert.deepEqual(after.revision, before.revision);

        yield* mac.manage({
          action: "save",
          name: "OPENAI_API_KEY",
          replaceId: openAi.id,
          secret: Redacted.make("private-fixture-rotated"),
        });
        const rotated = (yield* mac.manage({ action: "list" })).find(
          (r) => r.name === "OPENAI_API_KEY",
        )!;
        yield* mac.remove(rotated.id);
        yield* sync(mac, remote);
        assert.isUndefined(yield* remote.shared("OPENAI_API_KEY"));
      }),
    ),
);

it.effect(
  "syncs every provider destination, with owners selecting Vast and no automatic harness sign-ins",
  () =>
    withPair((mac, remote) =>
      Effect.gen(function* () {
        for (const { provider, origin } of projectProviders) {
          if (provider === MODAL_SECRET) continue;
          const saved = yield* mac.save({ ...input, name: provider });
          assert.isUndefined(saved.projectKey);
          yield* mac.manage({
            action: "assign",
            id: saved.id,
            previous: null,
            projectKey: { provider },
            replaceId: null,
          });
          const current = (yield* mac.list()).find((x) => x.id === saved.id);
          assert.equal(current && projectTarget(current, "Mac"), origin, provider);
        }
        yield* sync(mac, remote);
        const mirrored = yield* remote.list();
        for (const { provider, origin } of projectProviders) {
          if (provider === MODAL_SECRET) continue;
          const row = mirrored.find((r) => r.projectKey?.provider === provider);
          assert.equal(row && projectTarget(row, "Remote"), origin, provider);
          assert.isUndefined(yield* remote.shared(provider, { forProvider: true }));
        }
      }),
    ),
);
const pastePair = {
  action: "modal-default",
  previous: null,
  selection: {
    kind: "paste",
    tokenId: Redacted.make("private-fixture-id"),
    tokenSecret: Redacted.make("private-fixture-password"),
    expiresAt: 700000,
  },
} as const;
it.effect(
  "keeps the Modal choice atomic across devices, missing halves, expiry, clear and stale edits",
  () =>
    withPair((mac, remote) =>
      Effect.gen(function* () {
        const saved = yield* mac.manage(pastePair);
        assert.lengthOf(saved, 2);
        const id = saved.find((k) => k.projectKey?.provider === MODAL_ID)!;
        const token = saved.find((k) => k.projectKey?.provider === MODAL_SECRET)!;
        const previous = id.projectKey!.pairId!;
        assert.isString(previous);
        assert.equal(previous, token.projectKey?.pairId);
        assert.notEqual(id.id, token.id);
        assert.isFalse(JSON.stringify(saved).includes("private-fixture"));
        assert.equal((yield* mac.manage(pastePair).pipe(Effect.flip)).reason, "invalid_project");
        assert.equal(
          (yield* mac
            .manage({
              action: "assign",
              id: id.id,
              previous: id.projectKey!,
              projectKey: null,
              replaceId: null,
            })
            .pipe(Effect.flip)).reason,
          "invalid_project",
        );
        const snapshot = yield* mac.peer!.snapshot;
        yield* remote.peer!.receive(snapshot.slice(0, 1));
        assert.lengthOf(projectListing(yield* remote.list()), 0);
        assert.equal(
          (yield* remote
            .manage({
              action: "assign",
              id: snapshot[0]!.item.id,
              previous: snapshot[0]!.item.projectKey!,
              projectKey: null,
              replaceId: null,
            })
            .pipe(Effect.flip)).reason,
          "invalid_project",
        );
        for (const name of [MODAL_ID, MODAL_SECRET])
          assert.equal(
            (yield* remote.prepare(name, threadId).pipe(Effect.flip)).reason,
            "unavailable",
          );
        yield* sync(mac, remote);
        for (const item of [id, token]) {
          const name = item.projectKey!.provider;
          const alias = projectListing(yield* remote.list()).find((x) => x.name === name);
          assert.equal(alias?.savedAs, item.name);
          assert.equal(alias?.expiresAt, pastePair.selection.expiresAt);
          const result = yield* remote.redeem(yield* remote.prepare(name, threadId));
          assert.equal(result.item.id, item.id);
          assert.equal(projectTarget(result.item, "Remote"), "https://api.modal.com");
          assert.isUndefined(yield* remote.shared(item.name, { forProvider: true }));
        }
        const ticket = yield* mac.prepare(MODAL_ID, threadId);
        const clear = { action: "modal-default", previous, selection: { kind: "clear" } } as const;
        yield* remote.manage(clear);
        yield* sync(remote, mac);
        assert.equal((yield* mac.manage(clear).pipe(Effect.flip)).reason, "invalid_project");
        assert.isTrue((yield* mac.list()).every((r) => r.projectKey === null));
        assert.equal((yield* mac.redeem(ticket).pipe(Effect.flip)).reason, "unavailable");
        const savedPair = {
          kind: "saved",
          tokenId: { id: id.id, expiresAt: id.expiresAt },
          tokenSecret: { id: token.id, expiresAt: token.expiresAt },
          expiresAt: 60_000,
        } as const;
        for (const selection of [
          { ...savedPair, tokenId: savedPair.tokenSecret, tokenSecret: savedPair.tokenId },
          { ...savedPair, tokenSecret: savedPair.tokenId },
          { ...savedPair, tokenId: { id: id.id, expiresAt: null } },
        ])
          assert.equal(
            (yield* mac.manage({ ...pastePair, selection }).pipe(Effect.flip)).reason,
            "invalid_project",
          );
        yield* remote.manage({ ...pastePair, selection: savedPair });
        yield* sync(remote, mac);
        assert.isTrue((yield* mac.list()).every((r) => r.expiresAt === 60_000));
        yield* TestClock.adjust("1 minute");
        for (const store of [mac, remote]) assert.lengthOf(yield* store.list(), 0);
      }),
    ),
);
it.effect("rejects empty, duplicate and stale pasted parts without publishing a new key", () =>
  withPair((mac) =>
    Effect.gen(function* () {
      for (const tokenId of [Redacted.make(""), pastePair.selection.tokenSecret]) {
        const invalid = { ...pastePair, selection: { ...pastePair.selection, tokenId } };
        assert.equal((yield* mac.manage(invalid).pipe(Effect.flip)).reason, "invalid_key");
      }
      assert.lengthOf(yield* mac.list(), 0);
      const original = yield* mac.manage(pastePair);
      const second = yield* mac.manage({ ...pastePair, account: "Account 2" });
      assert.lengthOf(second, 4);
      assert.lengthOf(
        second.filter((k) => k.projectKey?.account === "Account 2"),
        2,
      );
      assert.isTrue(original.every((x) => second.some((k) => k.id === x.id)));
    }),
  ),
);

it.effect("invalidates a ticket when only the other half of a Modal pair rotates", () =>
  withPair((mac, remote) =>
    Effect.gen(function* () {
      const keys = yield* mac.manage(pastePair);
      yield* sync(mac, remote);
      const token = keys.find((r) => r.projectKey?.provider === MODAL_SECRET)!;
      const ticket = yield* remote.prepare(MODAL_ID, threadId);
      yield* mac.manage({
        action: "save",
        name: token.name,
        secret: Redacted.make("private-fixture-replacement"),
        replaceId: token.id,
      });
      yield* sync(mac, remote);
      assert.equal((yield* remote.redeem(ticket).pipe(Effect.flip)).reason, "unavailable");
      const fresh = yield* remote.redeem(yield* remote.prepare(MODAL_ID, threadId));
      assert.notEqual(fresh.partnerId, token.id);
      assert.isString(fresh.partnerId);
    }),
  ),
);

it.effect("a request card's provider drops the connection and default it no longer allows", () =>
  withPair((mac, remote) =>
    Effect.gen(function* () {
      const key = yield* mac.save(input);
      yield* mac.manage({ action: "connect", id: key.id, connection: binding });
      yield* mac.manage({
        action: "assign",
        id: key.id,
        previous: null,
        projectKey: { provider: "OPENROUTER_API_KEY" },
        replaceId: null,
      });
      yield* sync(mac, remote);
      const replacement = yield* mac.save({
        ...input,
        provider: "ANTHROPIC_API_KEY",
        requestId: "card-request",
        value: Redacted.make("private-fixture-two"),
      });
      yield* mac.finalize(replacement.id);
      const [row] = yield* mac.list();
      assert.equal(row?.id, replacement.id);
      assert.isUndefined(row?.connections);
      assert.isUndefined(row?.projectKey);
      // The other computer accepts the replacement instead of refusing every packet.
      yield* sync(mac, remote);
      assert.equal((yield* remote.list())[0]?.id, replacement.id);
      assert.isTrue(yield* matches(remote, "private-fixture-two"));
    }),
  ),
);

it.effect("an API proxy for a custom-named project default is marked and keeps it usable", () =>
  withPair((mac, remote) =>
    Effect.gen(function* () {
      const key = yield* mac.save(input);
      yield* mac.manage({
        action: "assign",
        id: key.id,
        previous: null,
        projectKey: { provider: "OPENROUTER_API_KEY" },
        replaceId: null,
      });
      const api = {
        device: "Remote",
        kind: "api",
        tool: "api",
        variable: "API_KEY",
        target: "https://proxy.example.invalid/v1",
        delivery: "env",
      } as const;
      const proposal = yield* mac.propose!(key.id, api, []);
      assert.isTrue(proposal.providerProxy);
      const unmarked = yield* mac
        .manage({ action: "connect", id: key.id, connection: api })
        .pipe(Effect.flip);
      assert.equal(unmarked.reason, "invalid_connection");
      yield* mac.manage({ action: "connect", id: key.id, connection: proposal });
      yield* sync(mac, remote);
      assert.equal(projectTarget((yield* remote.list())[0]!, "Remote"), api.target);
    }),
  ),
);

it.effect(
  "expiring a Mac-managed key on Remote also removes its previously retired vault values",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "sshcode-replica-retired-" });
      let refuseId: string | undefined;
      const remoteVault = yield* ApiKeyVault.ApiKeyVault.pipe(
        Effect.provide(Layer.fresh(ApiKeyVault.layerMemory)),
      );
      const wrappedVault = ApiKeyVault.ApiKeyVault.of({
        ...remoteVault,
        remove: (id) =>
          id === refuseId
            ? Effect.fail(new ApiKeyError({ reason: "storage" }))
            : remoteVault.remove(id),
      });
      const remote = yield* ApiKeyStore.ApiKeyStore.pipe(
        Effect.provide(
          ApiKeyStore.layerForDevice("Remote").pipe(
            Layer.provide(Layer.succeed(ApiKeyVault.ApiKeyVault, wrappedVault)),
            Layer.provide(ServerConfig.layerTest(home, home)),
          ),
        ),
      );
      const baseItem = {
        name: "OPENAI_API_KEY",
        label: "OpenAI",
        macManaged: true as const,
        scope: "all" as const,
        threadId: null,
        createdAt: 1_000,
        connections: [],
      };
      yield* remote.peer!.receive([
        {
          item: {
            ...baseItem,
            id: "mac-key-1",
            expiresAt: 120_000,
            revision: { Mac: 1, Remote: 0, deleted: false, at: 1_000, by: "Mac" },
          },
          value: Redacted.make("private-fixture-1"),
        },
      ]);
      // Rotate to mac-key-2 while removing mac-key-1 fails, leaving mac-key-1 in `retired`.
      refuseId = "mac-key-1";
      yield* remote.peer!.receive([
        {
          item: {
            ...baseItem,
            id: "mac-key-2",
            expiresAt: 120_000,
            revision: { Mac: 2, Remote: 0, deleted: false, at: 2_000, by: "Mac" },
          },
          value: Redacted.make("private-fixture-2"),
        },
      ]);
      assert.isDefined(yield* remoteVault.get("mac-key-1"));
      assert.isDefined(yield* remoteVault.get("mac-key-2"));

      // Receive an update that expires mac-key-2 while mac-key-1 is still refusing removal:
      // receive must fail rather than dropping mac-key-2 and orphaning mac-key-1 forever.
      yield* TestClock.adjust("60 seconds");
      const expiredUpdate = [
        {
          item: {
            ...baseItem,
            id: "mac-key-2",
            expiresAt: 30_000,
            revision: { Mac: 3, Remote: 0, deleted: false, at: 3_000, by: "Mac" as const },
          },
          value: Redacted.make("private-fixture-2"),
        },
      ];
      const failed = yield* remote.peer!.receive(expiredUpdate).pipe(Effect.flip);
      assert.equal(failed.reason, "storage");

      // Once removal works again, both the retired key and the expired key are removed.
      refuseId = undefined;
      yield* remote.peer!.receive(expiredUpdate);
      assert.isUndefined(yield* remoteVault.get("mac-key-1"));
      assert.isUndefined(yield* remoteVault.get("mac-key-2"));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);
