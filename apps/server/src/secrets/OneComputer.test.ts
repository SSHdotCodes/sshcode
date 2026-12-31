// @effect-diagnostics nodeBuiltinImport:off -- Reads the stored key list as an older version would, and runs a real command.
import * as NodeFS from "node:fs";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ApiKeyManageInput, ThreadId, type ApiKeyConnection } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import {
  registerThreadLinkAndLineageCheck,
  unregisterThreadLinkAndLineageCheck,
} from "../bots/botsRuntime.ts";
import { runProjectCommand } from "../cli/projectSecret.ts";
import { selectToolBindings } from "../cli/connectedTool.ts";
import * as ServerConfig from "../config.ts";
import { StoredKey } from "./ApiKeyLedger.ts";
import * as ApiKeyStore from "./ApiKeyStore.ts";
import * as ApiKeyVault from "./ApiKeyVault.ts";
import type { ProjectCaller } from "./ProjectCommands.ts";
import { pinConnection } from "./ToolDestination.ts";

// A computer by itself, which is what every installation is.
const lead = ThreadId.make("lead-chat");
const elsewhere = ThreadId.make("another-chat");
const value = "made-up-key-for-one-computer";
const decodeInput = Schema.decodeUnknownSync(ApiKeyManageInput);
const encodeInput = Schema.encodeSync(ApiKeyManageInput);
const manage = (store: ApiKeyStore.ApiKeyStore["Service"], input: ApiKeyManageInput) =>
  store.manage(decodeInput(encodeInput(input)));
const settingsSave = (
  store: ApiKeyStore.ApiKeyStore["Service"],
  name: string,
  replaceId: string | null = null,
  secret = value,
) => manage(store, { action: "save", name, replaceId, secret: Redacted.make(secret) });

const decodeStored = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(StoredKey)));
/** The key list as it lies on disk, and as the previous version reads it. */
const stored = (stateDir: string) => {
  const text = NodeFS.readFileSync(`${stateDir}/sshcode-api-keys.json`, "utf8");
  return { text, rows: decodeStored(text) };
};

const withComputer = <A, E, R>(
  body: (input: {
    readonly store: ApiKeyStore.ApiKeyStore["Service"];
    readonly stateDir: string;
    readonly read: (id: string) => Promise<string | undefined>;
  }) => Effect.Effect<A, E, R>,
  options: { readonly alone?: boolean; readonly before?: (stateDir: string) => void } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "sshcode-one-computer-" });
    const stateDir = `${directory}/userdata`;
    options.before?.(stateDir);
    // The vault of this test: the store writes it, and the launcher reads it as the same account.
    const values = new Map<string, string>();
    const vault = ApiKeyVault.ApiKeyVault.of({
      get: (id) =>
        Effect.sync(() => {
          const found = values.get(id);
          return found === undefined ? undefined : Redacted.make(found);
        }),
      set: (id, secret) => Effect.sync(() => void values.set(id, Redacted.value(secret))),
      remove: (id) => Effect.sync(() => void values.delete(id)),
      openEnrollment: () => Effect.die("unused"),
    });
    return yield* Effect.gen(function* () {
      return yield* body({
        store: yield* ApiKeyStore.ApiKeyStore,
        stateDir,
        read: async (id) => values.get(id),
      });
    }).pipe(
      Effect.provide(
        (options.alone === false
          ? ApiKeyStore.layerForDevice()
          : ApiKeyStore.layerForDevice("Mac", true)
        ).pipe(
          Layer.provideMerge(Layer.succeed(ApiKeyVault.ApiKeyVault, vault)),
          Layer.provideMerge(ServerConfig.layerTest(directory, directory)),
        ),
      ),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped);

/** Which chats are private, shared or subagents, as the running server tells the key store. */
const chats = (shared: () => boolean = () => false) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const index = { isLive: () => true, isLinked: shared, lineageOf: () => undefined };
      registerThreadLinkAndLineageCheck(index);
      return index;
    }),
    (index) => Effect.sync(() => unregisterThreadLinkAndLineageCheck(index)),
  );
const caller = (thread: ThreadId, more: Partial<ProjectCaller> = {}): ProjectCaller => ({
  thread,
  project: { id: "project", name: "Star Chart" },
  chat: { id: thread, device: "Mac", title: "Fix tests" },
  current: async () => true,
  privateNow: () => true,
  ...more,
});

/** Runs a real command through the launcher and gives back what it printed. */
const launch = async (
  ticket: string,
  command: readonly string[],
  read: (id: string) => Promise<string | undefined>,
) => {
  let out = "";
  const code = await runProjectCommand(
    { ticket, command, stdout: (bytes) => (out += bytes.toString()), stderr: () => undefined },
    read,
  );
  return { code, out };
};
const printLength = (name: string) => [
  process.execPath,
  "-e",
  `process.stdout.write(String((process.env.${name} ?? "").length) + " " + (process.env.${name} ?? ""))`,
];

it.live("one Allow in a chat works for every command there, and for no other chat", () =>
  withComputer(({ store, read }) =>
    Effect.gen(function* () {
      yield* chats();
      const commands = store.projectCommands;
      assert.isDefined(commands, "an installed computer approves keys for commands");
      if (!commands) return;
      const name = "PARALLEL_API_KEY";
      yield* settingsSave(store, name);

      const first = yield* commands.request(caller(lead), [name], true);
      assert.deepEqual(
        first.access?.keys.map((key) => [key.title, key.savedAs, key.endpoint]),
        [["Parallel", name, null]],
      );
      assert.isUndefined(first.ticket, "nothing runs before the person allowed it");
      yield* commands.approve(lead, first.access!);

      // Every later command of the chat, with no further card.
      for (let run = 0; run < 3; run++) {
        const ready = yield* commands.request(caller(lead), [name], true);
        assert.isUndefined(ready.access);
        const { code, out } = yield* Effect.promise(() =>
          launch(ready.ticket!, printLength(name), read),
        );
        // The command got the saved value, and the launcher kept it out of what it printed.
        assert.deepEqual([code, out], [0, `${value.length} [REDACTED]`]);
      }
      // A subagent of that chat is covered. Another chat, and so a fork, is asked itself.
      const child = ThreadId.make("subagent-chat");
      assert.isDefined(
        (yield* commands.request(caller(child, { ancestors: [lead] }), [name], true)).ticket,
      );
      assert.isDefined((yield* commands.request(caller(elsewhere), [name], true)).access);
    }),
  ),
);

it.live("a key stays as earlier versions wrote it, and the previous version still reads it", () =>
  withComputer(({ store, stateDir }) =>
    Effect.gen(function* () {
      yield* chats();
      const name = "PARALLEL_API_KEY";
      const [key] = yield* settingsSave(store, name);
      const commands = store.projectCommands!;
      const { access } = yield* commands.request(caller(lead), [name], true);
      const approval = yield* commands.approve(lead, access!);
      yield* store.sweep;

      const { rows, text } = stored(stateDir);
      // The fields the previous version wrote, and the approval. No revision, no list of
      // computers, no "managed on the Mac".
      assert.deepEqual(
        rows.map((row) => Object.keys(row).sort()),
        [
          [
            "createdAt",
            "expiresAt",
            "id",
            "label",
            "name",
            "projectPermissions",
            "retired",
            "scope",
            "threadId",
          ],
        ],
        text,
      );
      assert.deepEqual(rows[0]!.retired, []);
      assert.deepEqual(
        rows[0]!.projectPermissions?.map((p) => [p.id, p.chat.id, p.endpoint]),
        [[approval, lead, null]],
      );
      // Nothing waits for, or tells of, another computer.
      const listed = yield* manage(store, { action: "list" });
      assert.deepEqual(
        listed.map(({ id, alone, devices, storedOn, macManaged }) => ({
          id,
          alone,
          devices,
          storedOn,
          macManaged,
        })),
        [
          {
            id: key!.id,
            alone: true,
            devices: undefined,
            storedOn: undefined,
            macManaged: undefined,
          },
        ],
      );
      assert.equal(store.mirror, undefined);
      assert.equal(store.browserImports, undefined);
      assert.equal(store.browserPeer, undefined);
      assert.deepEqual(yield* store.peer!.snapshot, []);
      assert.isTrue(yield* Effect.isFailure(store.peer!.receive([])));

      // Deleted is gone: no row is kept to tell another computer.
      yield* manage(store, { action: "delete", id: key!.id });
      assert.equal(stored(stateDir).text, "[]");
    }),
  ),
);

it.live("keys saved by the previous version work without being saved again", () => {
  const old = {
    id: "0f8fad5b-d9cb-469f-a165-70867728950e",
    name: "PARALLEL_API_KEY",
    label: "Parallel",
    scope: "all",
    threadId: null,
    createdAt: 1,
    expiresAt: null,
    retired: [],
  };
  const write = (stateDir: string) => {
    NodeFS.mkdirSync(stateDir, { recursive: true });
    NodeFS.writeFileSync(`${stateDir}/sshcode-api-keys.json`, JSON.stringify([old]));
  };
  return withComputer(
    ({ store, stateDir, read }) =>
      Effect.gen(function* () {
        yield* chats();
        // The value is where the previous version put it: the vault entry named by the key's id.
        const vault = yield* ApiKeyVault.ApiKeyVault;
        yield* vault.set(old.id, Redacted.make(value));
        yield* store.sweep;
        // Left exactly as it was: no mark of a second computer is added to it.
        assert.equal(stored(stateDir).text, JSON.stringify([old]));

        const commands = store.projectCommands!;
        const { access } = yield* commands.request(caller(lead), [old.name], true);
        yield* commands.approve(lead, access!);
        const { ticket } = yield* commands.request(caller(lead), [old.name], true);
        const { out } = yield* Effect.promise(() => launch(ticket!, printLength(old.name), read));
        assert.equal(out, `${value.length} [REDACTED]`);
      }),
    { before: write },
  );
});

it.live("a list two computers once shared belongs to this one, and nothing in it counts on", () => {
  const revision = { Mac: 3, Remote: 2, deleted: false, at: 5, by: "Remote" as const };
  const base = { scope: "all", threadId: null, createdAt: 1, expiresAt: null, revision };
  const list = [
    {
      ...base,
      id: "1f8fad5b-d9cb-469f-a165-70867728950e",
      name: "OPENROUTER_API_KEY",
      label: "OpenRouter",
      devices: ["Mac"],
      macManaged: true,
      projectKey: { provider: "OPENROUTER_API_KEY" },
    },
    {
      ...base,
      id: "2f8fad5b-d9cb-469f-a165-70867728950e",
      name: "SIDE_KEY",
      label: "SIDE_KEY",
      connections: [],
      revision: { ...revision, deleted: true },
    },
  ];
  return withComputer(
    ({ store, stateDir }) =>
      Effect.gen(function* () {
        yield* chats();
        const vault = yield* ApiKeyVault.ApiKeyVault;
        const [kept, gone] = list;
        yield* vault.set(kept!.id, Redacted.make(value));

        // The key works here. No line about it waits for, or tells of, a second computer.
        const listed = yield* manage(store, { action: "list" });
        assert.deepEqual(
          listed.map(({ id, alone, devices, macManaged }) => ({ id, alone, devices, macManaged })),
          [{ id: kept!.id, alone: true, devices: undefined, macManaged: undefined }],
        );
        const commands = store.projectCommands!;
        const { access } = yield* commands.request(caller(lead), [kept!.name], true);
        const approval = yield* commands.approve(lead, access!);
        assert.isDefined((yield* commands.request(caller(lead), [kept!.name], true)).ticket);
        // An older approval covered the address only. Upgrading it and taking back the
        // upgrade both leave this computer's old revision alone.
        const direct = commands.request(caller(lead), [kept!.name], true, true);
        assert.isDefined((yield* direct).access);
        const upgrade = yield* commands.approveSaved(caller(lead).chat, kept!.id, undefined, true);
        assert.isDefined((yield* direct).ticket);
        assert.deepEqual(stored(stateDir).rows[0]?.revision, revision);
        yield* upgrade.undo;
        assert.isDefined((yield* direct).access);
        assert.isDefined((yield* commands.request(caller(lead), [kept!.name], true)).ticket);
        yield* manage(store, { action: "revoke-project", approvalId: approval });
        const refused = yield* store.propose!(
          kept!.id,
          {
            device: "Remote",
            kind: "command",
            tool: "probe",
            variable: kept!.name,
            target: "/usr/bin/env",
            delivery: "env",
          },
          ["true"],
        ).pipe(Effect.flip);
        assert.equal(refused.message, "This key is on this computer. Leave device out.");
        yield* manage(store, {
          action: "assign",
          id: kept!.id,
          previous: { provider: "OPENROUTER_API_KEY" },
          projectKey: null,
          replaceId: null,
        });
        assert.deepEqual(
          stored(stateDir).rows.map((row) => row.revision),
          list.map((row) => row.revision),
        );

        // A name deleted back then takes a new key.
        yield* manage(store, {
          action: "add-project",
          name: gone!.name,
          expiresAt: null,
          secret: Redacted.make("made-up-new-value"),
          projectKey: { provider: "OPENROUTER_API_KEY" },
          replaceId: null,
        });
        const added = (yield* manage(store, { action: "list" })).find((k) => k.name === gone!.name);
        assert.isDefined(added);
        assert.notEqual(added!.id, gone!.id);
        assert.isUndefined(stored(stateDir).rows.find((row) => row.id === added!.id)!.revision);
      }),
    {
      before: (stateDir) => {
        NodeFS.mkdirSync(stateDir, { recursive: true });
        NodeFS.writeFileSync(`${stateDir}/sshcode-api-keys.json`, JSON.stringify(list));
      },
    },
  );
});

it.live("Replace key keeps what the person allowed, in one row", () =>
  withComputer(({ store, stateDir, read }) =>
    Effect.gen(function* () {
      yield* chats();
      const name = "PARALLEL_API_KEY";
      const [key] = yield* settingsSave(store, name);
      const commands = store.projectCommands!;
      const { access } = yield* commands.request(caller(lead), [name], true);
      yield* commands.approve(lead, access!);

      const [replaced] = yield* settingsSave(store, name, key!.id, "made-up-second-value");
      assert.notEqual(replaced!.id, key!.id);
      const { rows } = stored(stateDir);
      assert.deepEqual(
        rows.map((row) => [row.id, row.revision, row.devices, row.projectPermissions?.length]),
        [[replaced!.id, undefined, undefined, 1]],
      );
      const { ticket } = yield* commands.request(caller(lead), [name], true);
      const { out } = yield* Effect.promise(() => launch(ticket!, printLength(name), read));
      assert.equal(out, `${"made-up-second-value".length} [REDACTED]`);
    }),
  ),
);

it.live("a shared chat gets no key, and revoking ends a chat's use at once", () => {
  let shared = false;
  return withComputer(({ store }) =>
    Effect.gen(function* () {
      yield* chats(() => shared);
      const name = "PARALLEL_API_KEY";
      yield* settingsSave(store, name);
      const commands = store.projectCommands!;
      const asked = yield* commands.request(caller(lead), [name], true);
      const approval = yield* commands.approve(lead, asked.access!);
      assert.isDefined((yield* commands.request(caller(lead), [name], true)).ticket);

      shared = true;
      assert.isTrue(yield* Effect.isFailure(commands.approve(lead, asked.access!)));
      assert.isTrue(
        yield* Effect.isFailure(
          store.allowSaved({
            id: asked.access!.keys[0]!.id,
            thread: { id: lead, title: "Fix tests" },
            name,
            fits: () => true,
          }),
        ),
      );
      shared = false;

      yield* manage(store, { action: "revoke-project", approvalId: approval });
      assert.isDefined((yield* commands.request(caller(lead), [name], true)).access);
    }),
  );
});

it.live("a server that is not the installed one keeps keys as before", () =>
  withComputer(
    ({ store }) =>
      Effect.sync(() => {
        assert.equal(store.projectCommands, undefined);
        assert.equal(store.peer, undefined);
        assert.equal(store.alone, undefined);
      }),
    { alone: false },
  ),
);

it("only the installed app or server of this account is the computer that approves keys", () => {
  const installed = {
    platform: "darwin" as NodeJS.Platform,
    stateDir: "/Users/alex/.sshcode/userdata",
    accountHome: "/Users/alex",
    devUrl: undefined,
    qaSandbox: undefined,
  };
  assert.isTrue(ApiKeyStore.installedComputer(installed));
  assert.isTrue(
    ApiKeyStore.installedComputer({
      ...installed,
      platform: "linux",
      stateDir: "/home/alex/.sshcode/userdata",
      accountHome: "/home/alex",
    }),
  );
  for (const [why, other] of [
    ["a development server", { devUrl: new URL("http://localhost:5733") }],
    ["a QA sandbox", { qaSandbox: "1" }],
    ["a test runner", { vitest: "true" }],
    ["a copy with its own folder", { stateDir: "/Users/alex/work/copy/.t3/userdata" }],
    ["the development folder of the same home", { stateDir: "/Users/alex/.sshcode/dev" }],
    ["HOME pointed elsewhere", { stateDir: "/tmp/elsewhere/.sshcode/userdata" }],
    ["an account without a home folder", { accountHome: undefined }],
    // Its key commands cannot run there: no launcher is installed and paths have another form.
    ["Windows", { platform: "win32" as NodeJS.Platform }],
  ] as const)
    assert.isFalse(ApiKeyStore.installedComputer({ ...installed, ...other }), why);
});

it("the launcher finds a program connected on this computer, on a Mac and on Linux", () => {
  const connection = pinConnection(
    {
      device: "Mac",
      kind: "command",
      tool: "probe",
      variable: "PARALLEL_API_KEY",
      target: "/usr/bin/env",
      delivery: "env",
    },
    ["true"],
    undefined,
    "/usr/bin/env",
  ) as ApiKeyConnection;
  const local: StoredKey = {
    id: "0f8fad5b-d9cb-469f-a165-70867728950e",
    name: "PARALLEL_API_KEY",
    label: "Parallel",
    scope: "all",
    threadId: null,
    createdAt: 1,
    expiresAt: null,
    connections: [connection],
  };
  const select = (rows: readonly StoredKey[], system: "Mac" | "Remote") =>
    selectToolBindings(
      rows,
      { kind: "command", tool: "probe" },
      ["/usr/bin/env", "true"],
      system,
      2,
      "/usr/bin/env",
    ).map((match) => match.id);
  // The launcher takes "Remote" for Linux. A key kept on this computer alone is this computer's.
  assert.deepEqual(select([local], "Mac"), [local.id]);
  assert.deepEqual(select([local], "Remote"), [local.id]);
  // A key two computers share runs only where its connection says.
  const sharedRow: StoredKey = {
    ...local,
    revision: { Mac: 1, Remote: 0, deleted: false, at: 1, by: "Mac" },
  };
  assert.deepEqual(select([sharedRow], "Mac"), [local.id]);
  assert.throws(() => select([sharedRow], "Remote"), /No command named probe is connected here/);
});
