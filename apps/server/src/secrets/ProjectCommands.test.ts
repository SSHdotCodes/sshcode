// @effect-diagnostics nodeBuiltinImport:off -- Private loopback fixtures, OS command boundary and temporary Git worktrees.
import { afterEach, beforeEach, expect } from "vite-plus/test";
import { it } from "@effect/vitest";
import * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";
import * as NodeTimersPromises from "node:timers/promises";
import * as Semaphore from "effect/Semaphore";
import * as Redacted from "effect/Redacted";
import * as Effect from "effect/Effect";
import * as Data from "effect/Data";
import * as Option from "effect/Option";
import { commandDenied } from "./ChatKeyScope.ts";
import { ThreadId, MODAL_ID, MODAL_SECRET } from "@t3tools/contracts";
import {
  registerThreadLinkAndLineageCheck,
  unregisterThreadLinkAndLineageCheck,
  chatPrivacyChanged,
  privateToolChat,
} from "../bots/botsRuntime.ts";
import { keyListIn, runProjectCommand } from "../cli/projectSecret.ts";
import { ApiKeyVault } from "./ApiKeyVault.ts";
import { makeToolGate } from "./ToolGate.ts";
import { makeProjectCommands, type ProjectCaller } from "./ProjectCommands.ts";
import { makeProjectKeyUsage } from "./ProjectKeyUsage.ts";
import { addSavedApproval } from "./ProjectAccess.ts";
import { repositoryAt } from "./ProjectWorkspace.ts";
import { exportKey, type StoredKey } from "./ApiKeyLedger.ts";

const thread = ThreadId.make("owner");
const id = ThreadId.make("another");
const origin = "https://api.openai.com";
let home: string;
let shared = false;
type Parent = {
  parentThreadId: string | null;
  relationshipToParent: string | null;
  parentEnvironmentId?: string;
};
const lineage = new Map<string, Parent>();
const privacy = {
  isLive: () => true,
  isLinked: () => shared,
  lineageOf: (t: string) => lineage.get(t),
};
const gates: ReturnType<typeof makeToolGate>[] = [];
const usages: ReturnType<typeof makeProjectKeyUsage>[] = [];
beforeEach(async () => {
  shared = false;
  lineage.clear();
  registerThreadLinkAndLineageCheck(privacy);
  home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "sshcode-test-command-"));
});
afterEach(async () => {
  for (const gate of gates) gate.close();
  gates.length = 0;
  // The gate records each request's usage in the background, into `home`. Let those writes land
  // first: one that creates a file while `rm` empties the directory fails it with ENOTEMPTY.
  await Promise.all(usages.map((usage) => usage.withUsage([])));
  usages.length = 0;
  unregisterThreadLinkAndLineageCheck(privacy);
  await NodeFSP.rm(home, { recursive: true, force: true });
});
const chat = (t = thread): ProjectCaller => ({
  thread: t,
  project: { id: "scratch", name: "Star Chart" },
  chat: { id: t, device: "Remote", title: "Fix tests" },
  current: async () => true,
  privateNow: () => privateToolChat(t),
});
const pairId = NodeCrypto.randomUUID();
function row(provider: string, name = provider, modal = false): StoredKey {
  return {
    id: NodeCrypto.randomUUID(),
    label: name,
    name,
    scope: "all",
    createdAt: 1,
    threadId: null,
    expiresAt: null,
    revision: { Mac: 1, Remote: 0, deleted: false, at: 1, by: "Mac" },
    projectKey: { provider, ...(modal ? { pairId } : {}) },
  };
}
class FixtureError extends Data.TaggedError("FixtureError")<{ message: string }> {}
const openai = "OPENAI_API_KEY";
const single = ["OPENAI_API_KEY"];
const defaults = [
  row(openai, "OPENAI_SAMPLE"),
  row(MODAL_ID, "MODAL_TOKEN_ID_SAVED", true),
  row(MODAL_SECRET, "MODAL_TOKEN_SECRET_SAVED", true),
];
const fake = () => NodeCrypto.randomBytes(32).toString("hex");
function fixture(
  initial: StoredKey[] = defaults,
  send?: Parameters<typeof makeToolGate>[0],
  machine: "Mac" | "Remote" = "Remote",
) {
  let rows: readonly StoredKey[] = initial;
  const credentials = new Map(rows.map((r) => [r.id, fake()]));
  const vault = ApiKeyVault.of({
    get: (id) =>
      Effect.sync(() => {
        const v = credentials.get(id);
        return v ? Redacted.make(v) : undefined;
      }),
    set: (id, value) =>
      Effect.sync(() => {
        credentials.set(id, Redacted.value(value));
      }),
    remove: (id) =>
      Effect.sync(() => {
        credentials.delete(id);
      }),
    openEnrollment: () => Effect.die("offline"),
  });
  const gate = makeToolGate(send ?? (async () => new Response("ok")));
  gates.push(gate);
  const usage = makeProjectKeyUsage(NodePath.join(home, "use.json"), "Remote");
  usages.push(usage);
  const persist = (next: readonly StoredKey[]) =>
    Effect.sync(() => {
      rows = next;
      gate.changed(rows);
    });
  const commands = makeProjectCommands({
    machine,
    gate,
    vault,
    run: Effect.runPromise,
    persist,
    sweep: Effect.sync(() => rows),
    usage,
    lock: Semaphore.makeUnsafe(1),
  });
  const request = (names: string[], caller = chat()) => commands.request(caller, names, true);
  const approve = (names: string[], caller = chat(), repo = false) =>
    Effect.gen(function* () {
      const { access } = yield* request(names, caller);
      if (!access)
        return yield* Effect.fail(new FixtureError({ message: "No approval requested" }));
      return yield* commands.approve(caller.thread, access, repo ? access.repo : undefined);
    });
  const read = async (id: string) => credentials.get(id);
  const errors: string[] = [];
  const run = async (
    ticket: string,
    command: string[],
    alone?: Parameters<typeof runProjectCommand>[2],
  ) => {
    let out = "",
      err = "";
    const code = await runProjectCommand(
      {
        ticket,
        command,
        stdout: (b) => {
          out += b.toString();
        },
        stderr: (b) => {
          err += b.toString();
        },
      },
      read,
      alone,
    );
    const clean = [...credentials.values(), ticket.split(":")[1]!].every(
      (s) => !out.includes(s) && !err.includes(s),
    );
    expect(clean).toBe(true);
    errors.push(err);
    return { code, out };
  };
  return {
    errors,
    commands,
    rows: () => rows,
    persist,
    credentials,
    gate,
    usage,
    request,
    approve,
    run,
  };
}

it.live("a key whose value the vault does not give gets no ticket that can only fail", () =>
  Effect.gen(function* () {
    const f = fixture();
    const names = [openai, MODAL_ID, MODAL_SECRET];
    yield* f.approve(names);
    for (const { id } of defaults) {
      const value = f.credentials.get(id)!;
      f.credentials.delete(id);
      expect((yield* f.request(names).pipe(Effect.flip)).reason).toBe("storage");
      // Checking readiness (as request_api_key does) must report the same storage error.
      expect((yield* f.commands.request(chat(thread), names, false).pipe(Effect.flip)).reason).toBe(
        "storage",
      );
      f.credentials.set(id, value);
    }
    expect((yield* f.request(names)).ticket).toBeTruthy();
  }),
);

it.live("commandDenied names the private chat requirement", () =>
  Effect.sync(() => {
    const failure = commandDenied();
    expect(failure.message).toContain("private chat");
    expect(failure.message).not.toContain("helper");
  }),
);

it.live(
  "approves a chat once, keeps child access local to its tree and resolves a paired Modal selection once",
  () =>
    Effect.gen(function* () {
      const f = fixture();
      const names = [openai, MODAL_ID, MODAL_SECRET];
      const ask = yield* f.request(names);
      expect(ask.access?.keys.map((k) => [k.title, k.once])).toEqual([
        ["OpenAI", false],
        ["Modal", false],
      ]);
      const grant = yield* f.approve(names);
      expect((yield* f.request(names, chat(id))).access).toBeDefined();
      expect((yield* f.request(names, { ...chat(id), ancestors: [thread] })).ticket).toBeTruthy();
      expect((yield* f.request(names, { ...chat(id), peerGrants: [grant] })).ticket).toBeTruthy();
      expect(yield* Effect.isFailure(f.request(names, { ...chat(id), peerGrants: [] }))).toBe(true);
      const { ticket } = yield* f.request(names);
      yield* f.commands.revoke(grant);
      yield* Effect.promise(() =>
        expect(f.run(ticket!, [process.execPath, "-e", "process.exit(2)"])).rejects.toThrow(),
      );
      expect((yield* f.request(names)).access).toBeDefined();
    }),
);
it.live("a lone Modal part never becomes an ordinary environment key", () =>
  Effect.gen(function* () {
    for (const name of [MODAL_ID, MODAL_SECRET]) {
      const f = fixture([chatKey(name)]);
      expect(yield* Effect.isFailure(f.request([name]))).toBe(true);
    }
  }),
);

it.live(
  "a key named like a setting of the shell, loader or network never becomes that variable",
  () =>
    Effect.gen(function* () {
      const settings = [
        "PATH LD_PRELOAD NODE_OPTIONS BASH_ENV PYTHONPATH GIT_SSH_COMMAND",
        // What a shell or a common tool runs, loads or prints by itself.
        "PS1 PS4 EDITOR VISUAL PAGER MANPAGER LESSOPEN LESSCLOSE GLIBC_TUNABLES OPENSSL_CONF",
        "OPENSSL_MODULES CLASSPATH FPATH INPUTRC USER LOGNAME HOSTNAME TZ TZDIR DISPLAY",
        "LC_ALL LC_MESSAGES OLDPWD _ TMP TEMP TEMPDIR HOSTALIASES",
        // What the launcher itself clears before it starts a command.
        "NO_PROXY FTP_PROXY SOCKS_PROXY MODAL_SERVER_URL MODAL_CONFIG_PATH MODAL_ACCESS_TOKEN",
        "MODAL_OIDC_TOKEN",
      ].flatMap((line) => line.split(" "));
      const became: string[] = [];
      for (const name of settings) {
        // Saved under that name, or asked for under it and answered with another saved key.
        const own = fixture([chatKey(name)]);
        if (!(yield* Effect.isFailure(own.request([name])))) became.push(name);
        const key: StoredKey = { ...row("unused", "SEARCH_TOKEN"), projectKey: undefined };
        const asked = fixture([key]);
        const approved = yield* Effect.try(() =>
          addSavedApproval(asked.rows(), chat().chat, key.id, "Remote", fake(), 5, name),
        ).pipe(Effect.option);
        if (Option.isSome(approved) && approved.value) {
          yield* asked.persist(approved.value);
          if (!(yield* Effect.isFailure(asked.request([name])))) became.push(name + " (asked)");
        }
      }
      expect(became).toEqual([]);
      // Names that only look alike stay usable.
      for (const name of [
        "NPM_TOKEN",
        "AWS_SECRET_ACCESS_KEY",
        "USER_TOKEN",
        "TZ_API_KEY",
        "LCD_KEY",
      ])
        expect((yield* fixture([chatKey(name)]).request([name])).direct).toEqual([name]);
    }),
);
it.live("a key under a setting's name says why, and the call it names then works", () =>
  Effect.gen(function* () {
    const refused = yield* Effect.flip(
      fixture([chatKey("NODE_AUTH_TOKEN")]).request(["NODE_AUTH_TOKEN"]),
    );
    expect(refused.message).toContain('request_api_key with {"name":"MY_NODE_AUTH_TOKEN"}');
    const next = fixture([chatKey("MY_NODE_AUTH_TOKEN")]);
    expect((yield* next.request(["MY_NODE_AUTH_TOKEN"])).direct).toEqual(["MY_NODE_AUTH_TOKEN"]);
    // A name with no key behind it keeps the usual words.
    expect((yield* Effect.flip(fixture([]).request(["PATH"]))).message).toContain(
      "missing, expired",
    );
  }),
);

it.live("a ticket read from argv hands out no command token without the vault user's proof", () =>
  Effect.gen(function* () {
    const f = fixture();
    yield* f.approve([openai]);
    const ticket = () => f.request([openai]).pipe(Effect.map((r) => r.ticket!));
    // Another OS user sees the ticket but cannot read this user's vault entry.
    const connect = (handle: string, proof?: string) =>
      Effect.promise(
        () =>
          new Promise<string>((resolve) => {
            const [port, token] = handle.split(":");
            const request = NodeHttp.request({
              hostname: "127.0.0.1",
              port: Number(port),
              method: "GET",
              path: "/connect",
              agent: false,
              headers: {
                authorization: `Bearer ${token}`,
                connection: "Upgrade",
                upgrade: "sshcode-mcp",
                "x-sshcode-cwd": Buffer.from(process.cwd()).toString("base64url"),
                "x-sshcode-nonce": fake(),
                ...(proof ? { "x-sshcode-proof": proof } : {}),
              },
            });
            request.once("error", () => resolve(""));
            request.once("response", () => resolve(""));
            request.once("upgrade", (_response, socket) => {
              let lease = "";
              socket.on("data", (bytes: Buffer) => {
                lease += bytes.toString();
              });
              socket.on("error", () => {});
              socket.once("close", () => resolve(lease));
            });
            request.end();
          }),
      );
    expect(yield* connect(yield* ticket())).toBe("");
    expect(yield* connect(yield* ticket(), fake())).toBe("");
    const forged = yield* ticket();
    yield* Effect.promise(() =>
      expect(
        runProjectCommand(
          { ticket: forged, command: [process.execPath, "-e", "process.exit(3)"] },
          async () => fake(),
        ),
      ).rejects.toThrow(),
    );
    // Without the vault entry the CLI never presents the ticket, so the owner's
    // own CLI can still use that same ticket and launches as before.
    const own = yield* ticket();
    yield* Effect.promise(() =>
      expect(
        runProjectCommand(
          { ticket: own, command: [process.execPath, "-e", "process.exit(3)"] },
          async () => undefined,
        ),
      ).rejects.toThrow(),
    );
    const { code } = yield* Effect.promise(() =>
      f.run(own, [process.execPath, "-e", "process.exit(process.env.OPENAI_API_KEY ? 5 : 6)"]),
    );
    expect(code).toBe(5);
  }),
);

it.live("one approval covers a key that is no default for the whole chat until it is revoked", () =>
  Effect.gen(function* () {
    const extra = { ...row(openai, "SECOND_OPENAI"), projectKey: null, provider: openai };
    const f = fixture([extra]);
    const { access } = yield* f.request(["SECOND_OPENAI"]);
    expect(access?.keys[0]).toMatchObject({ savedAs: "SECOND_OPENAI", once: false });
    const grant = yield* f.approve(["SECOND_OPENAI"]);
    for (const caller of [chat(), chat(), { ...chat(id), ancestors: [thread] }])
      expect((yield* f.request(["SECOND_OPENAI"], caller)).ticket).toBeTruthy();
    expect((yield* f.request(["SECOND_OPENAI"], chat(id))).access).toBeDefined();
    // It stays on this computer, so nothing about the shared entry changed.
    expect(f.rows()[0]?.revision).toEqual(extra.revision);
    expect(exportKey(f.rows()[0]!)?.projectPermissions).toBeUndefined();
    const { ticket } = yield* f.request(["SECOND_OPENAI"]);
    yield* f.commands.revoke(grant);
    yield* Effect.promise(() =>
      expect(f.run(ticket!, [process.execPath, "-e", "process.exit(2)"])).rejects.toThrow(),
    );
    expect((yield* f.request(["SECOND_OPENAI"])).access).toBeDefined();
  }),
);
it.live("a yes that said so lets a chat's commands get a key behind an address as itself", () =>
  Effect.gen(function* () {
    const name = "SECOND_OPENAI";
    const key: StoredKey = { ...row(openai, name), projectKey: null, provider: openai };
    // Saved on this chat's card with "This chat only".
    const own: StoredKey = { ...key, id: NodeCrypto.randomUUID(), name: "OWN_OPENAI" };
    const f = fixture([key, { ...own, scope: "chat", threadId: thread }]);
    /** What a command that reads the key from its environment gets: the names, or a question. */
    const itself = (caller = chat(), names = [name]) =>
      f.commands
        .request(caller, names, true, true)
        .pipe(Effect.map((got) => (got.ticket ? got.direct : "asks")));
    const marks = () =>
      f.rows().map((r) => r.projectPermissions?.map((p) => [p.chat.id, p.itself]));
    // Only a command on this computer makes the offer on its card, for a key that has an address.
    const covers = (kind: string, device: "Mac" | "Remote" = "Remote", id = key.id) =>
      f.commands.coversChat(thread, id, { kind, device });
    expect(yield* covers("command")).toBe(true);
    for (const kind of ["service", "job", "mcp", "harness", "api"])
      expect(yield* covers(kind)).toBe(false);
    expect(yield* covers("command", "Mac")).toBe(false);
    expect(yield* covers("command", "Remote", "no-such-key")).toBe(false);

    // An approval from a card with narrower words: the address, and nothing more.
    const asked = (yield* f.request([name])).access!;
    const narrow = yield* f.commands.approve(thread, asked);
    expect((yield* f.request([name])).ticket).toBeTruthy();
    expect(yield* itself()).toBe("asks");
    // A subagent's yes is its own: its lead gains nothing, and the lead's approval stays as it is.
    const child = { ...chat(id), ancestors: [thread] };
    yield* f.commands.approveSaved(child.chat, key.id, undefined, true);
    expect(yield* itself(child)).toEqual([name]);
    expect(yield* itself()).toBe("asks");
    expect(marks()[0]).toEqual([
      [thread, undefined],
      [id, true],
    ]);
    const { undo } = yield* f.commands.approveSaved(child.chat, key.id, undefined, true);
    yield* undo;
    expect(yield* itself(child)).toEqual([name]);
    yield* f.commands.revoke(f.rows()[0]!.projectPermissions![1]!.id);

    // The yes that says so marks the approval the chat has: no second one, so Revoke is one step.
    const marked = yield* f.commands.approveSaved(chat().chat, key.id, undefined, true);
    expect(f.rows()[0]?.projectPermissions).toEqual([
      {
        id: narrow,
        chat: chat().chat,
        at: expect.any(Number),
        provider: openai,
        endpoint: asked.keys[0]!.endpoint,
        itself: true,
      },
    ]);
    // Taking that yes back leaves what the chat had before.
    yield* marked.undo;
    expect(marks()[0]).toEqual([[thread, undefined]]);
    expect(yield* itself()).toBe("asks");
    yield* f.commands.approveSaved(chat().chat, key.id, undefined, true);

    const { ticket, direct } = yield* f.commands.request(chat(), [name], true, true);
    expect(direct).toEqual([name]);
    const digest = NodeCrypto.createHash("sha256").update(f.credentials.get(key.id)!).digest("hex");
    const code = `const e=process.env,{createHash}=require("node:crypto");
      const real=(v)=>createHash("sha256").update(v??"").digest("hex")==="${digest}";
      console.log(real(e.${name}),real(e.OPENAI_API_KEY));console.log(e.${name})`;
    const once = [process.execPath, "-e", code];
    // Under its own name only: SSHCode sets no provider variable to the key.
    expect(yield* Effect.promise(() => f.run(ticket!, once))).toEqual({
      code: 0,
      out: "true false\n[REDACTED]\n",
    });
    yield* Effect.promise(() => expect(f.run(ticket!, once)).rejects.toThrow());
    // The safe way stays first: without the word it is the provider's address.
    expect((yield* f.request([name])).direct).toEqual([]);

    // Its subagents too. Another chat is asked, and so is a chat on the other computer that
    // inherits this one's approvals: that one keeps the address.
    expect(yield* itself(child)).toEqual([name]);
    expect(yield* itself(chat(id))).toBe("asks");
    const elsewhere = fixture(f.rows() as StoredKey[], undefined, "Mac");
    const remote = {
      ...chat(id),
      chat: { ...chat(id).chat, device: "Mac" as const },
      peerGrants: [narrow],
    };
    expect((yield* elsewhere.commands.request(remote, [name], false)).ready).toBe(true);
    expect(
      (yield* elsewhere.commands.request(remote, [name], true, true).pipe(Effect.flip)).reason,
    ).toBe("owner_required");
    // A shared chat gets nothing.
    shared = true;
    chatPrivacyChanged();
    expect(yield* Effect.isFailure(itself())).toBe(true);
    shared = false;
    chatPrivacyChanged();

    // Revoke ends it, for the command that runs too.
    const flag = NodePath.join(home, "started");
    const running = f.run((yield* f.commands.request(chat(), [name], true, true)).ticket!, [
      process.execPath,
      "-e",
      `require("node:fs").writeFileSync(${JSON.stringify(flag)},"");setInterval(()=>{},1000)`,
    ]);
    yield* Effect.promise(async () => {
      while (!NodeFS.existsSync(flag)) await NodeTimersPromises.setTimeout(10);
    });
    yield* f.commands.revoke(narrow);
    expect((yield* Effect.promise(() => running)).code).not.toBe(0);
    expect(f.errors.at(-1)).toContain("its key was changed or revoked");
    expect(yield* itself()).toBe("asks");
    expect((yield* f.request([name])).access).toBeDefined();

    // "All chats in this repo" on this chat's card: the repo's other chats get the address, and
    // the key itself stays with the chat that asked.
    const repo = { root: "/work/app", name: "app" };
    const here = { ...chat(), repo };
    const forRepo = (yield* f.commands.request(here, [name], false)).access!;
    yield* f.commands.approve(thread, forRepo, repo, true);
    expect(yield* itself(here)).toEqual([name]);
    const neighbour = { ...chat(id), repo };
    expect((yield* f.commands.request(neighbour, [name], false)).ready).toBe(true);
    expect(yield* itself(neighbour)).toBe("asks");

    // The chat's own key reaches it through the address unasked. As itself it needs the yes too:
    // its card said "sent only to" the provider before.
    expect((yield* f.request([own.name])).ticket).toBeTruthy();
    expect(yield* itself(chat(), [own.name])).toBe("asks");
    yield* f.commands.approveSaved(chat().chat, own.id, undefined, true);
    expect(marks()[1]).toEqual([[thread, true]]);
    expect(yield* itself(chat(), [own.name])).toEqual([own.name]);
    // The chat's subagents get it as the chat does. A fork never had a chat's own key.
    expect(yield* itself(child, [own.name])).toEqual([own.name]);
    expect(yield* Effect.isFailure(itself(chat(id), [own.name]))).toBe(true);
  }),
);
it.live(
  "a key saved for this chat only also reaches the chat's own subagents, and nobody else",
  () =>
    Effect.gen(function* () {
      const address: StoredKey = { ...chatKey("OWN_OPENAI", openai) };
      const search = chatKey("PARALLEL_API_KEY");
      const f = fixture([address, search]);
      const child = ThreadId.make("child");
      const grandchild = ThreadId.make("grandchild");
      lineage.set(child, { parentThreadId: thread, relationshipToParent: "subagent" });
      lineage.set(grandchild, { parentThreadId: child, relationshipToParent: "subagent" });
      const sub = { ...chat(child), ancestors: [thread] };
      const subsub = { ...chat(grandchild), ancestors: [child, thread] };
      const names = [address.name, search.name];
      // Through the address, and the key without one as itself: no card, in the chat and below it.
      for (const caller of [chat(), sub, subsub]) {
        const got = yield* f.commands.request(caller, names, true);
        expect(got.ticket).toBeTruthy();
        expect(got.direct).toEqual([search.name]);
      }
      const digest = NodeCrypto.createHash("sha256")
        .update(f.credentials.get(search.id)!)
        .digest("hex");
      const { ticket } = yield* f.commands.request(subsub, [search.name], true);
      const code = `const {createHash}=require("node:crypto");
      process.exit(createHash("sha256").update(process.env.${search.name}??"").digest("hex")==="${digest}"?0:3)`;
      expect(
        (yield* Effect.promise(() => f.run(ticket!, [process.execPath, "-e", code]))).code,
      ).toBe(0);
      // Not a fork, a chat beside it, or one on the other computer whose lead is this chat.
      lineage.set(id, { parentThreadId: thread, relationshipToParent: "fork" });
      for (const other of [chat(id), { ...chat(id), peerGrants: [] }])
        for (const name of names)
          expect(yield* Effect.isFailure(f.commands.request(other, [name], true))).toBe(true);
      // The lead does not get what its subagent saved, and a subagent's own key of a name comes
      // before its lead's.
      const below: StoredKey = { ...chatKey("OWN_OPENAI", openai), threadId: child };
      const nearer: StoredKey = { ...chatKey("CHILD_TOKEN"), threadId: child };
      for (const key of [below, nearer]) f.credentials.set(key.id, fake());
      yield* f.persist([...f.rows(), below, nearer]);
      expect(yield* Effect.isFailure(f.commands.request(chat(), [nearer.name], true))).toBe(true);
      expect((yield* f.commands.request(subsub, [nearer.name], true)).direct).toEqual([
        nearer.name,
      ]);
      const found = (caller: ProjectCaller) =>
        f.commands
          .request(caller, [address.name], true, true)
          .pipe(Effect.map(({ access }) => access?.keys[0]?.id));
      expect(yield* found(subsub)).toBe(below.id);
      expect(yield* found(chat())).toBe(address.id);
      // Nor can a lead be given its subagent's key as itself.
      yield* f.commands.approveSaved(chat().chat, below.id, undefined, true);
      expect(f.rows().find((r) => r.id === below.id)?.projectPermissions).toBeUndefined();

      // As itself where the yes said so: the lead's yes covers its subagents, on a key with an address.
      const raw = (caller: ProjectCaller) =>
        f.commands
          .request(caller, [address.name], true, true)
          .pipe(Effect.map((got) => (got.ticket ? got.direct : "asks")));
      yield* f.persist(f.rows().filter((r) => r.id !== below.id && r.id !== nearer.id));
      expect(yield* raw(sub)).toBe("asks");
      yield* f.commands.approveSaved(chat().chat, address.id, undefined, true);
      expect(yield* raw(chat())).toEqual([address.name]);
      expect(yield* raw(subsub)).toEqual([address.name]);
      // A subagent's yes on its own card is its own: recorded on the lead's key, for the subagent.
      const mine = fixture([address]);
      const asked = (yield* mine.commands.request(sub, [address.name], true, true)).access!;
      yield* mine.commands.approve(child, asked, undefined, true);
      expect(mine.rows()[0]?.projectPermissions?.map((p) => [p.chat.id, p.itself])).toEqual([
        [child, true],
      ]);
      expect((yield* mine.commands.request(subsub, [address.name], true, true)).direct).toEqual([
        address.name,
      ]);
      expect(
        (yield* mine.commands.request(chat(), [address.name], true, true)).access,
      ).toBeDefined();

      // A running subagent's command ends when the chat's key goes, and when the lead is shared.
      const flag = NodePath.join(home, "sub-started");
      const loop = [
        process.execPath,
        "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(flag)},"");setInterval(()=>{},1000)`,
      ];
      const started = () =>
        Effect.promise(async () => {
          while (!NodeFS.existsSync(flag)) await NodeTimersPromises.setTimeout(5);
          NodeFS.rmSync(flag);
        });
      let running = f.run((yield* f.commands.request(subsub, [search.name], true)).ticket!, loop);
      yield* started();
      shared = true;
      chatPrivacyChanged();
      expect((yield* Effect.promise(() => running)).code).not.toBe(0);
      expect(yield* Effect.isFailure(f.commands.request(subsub, [search.name], true))).toBe(true);
      shared = false;
      chatPrivacyChanged();
      running = f.run((yield* f.commands.request(subsub, [search.name], true)).ticket!, loop);
      yield* started();
      yield* f.persist(f.rows().filter((r) => r.id !== search.id));
      expect((yield* Effect.promise(() => running)).code).not.toBe(0);
      expect(yield* Effect.isFailure(f.commands.request(subsub, [search.name], true))).toBe(true);
    }),
);

it.live("a card from before approvals covered the whole chat can still be answered", () =>
  Effect.gen(function* () {
    const f = fixture([{ ...row(openai), projectKey: null }]);
    const { access } = yield* f.request(single);
    const old = { ...access!, keys: access!.keys.map((key) => ({ ...key, once: true })) };
    yield* f.commands.approve(thread, old);
    expect((yield* f.request(single)).ticket).toBeTruthy();
  }),
);
it.live("saving an all-chat key from a chat's card approves it for that chat only", () =>
  Effect.gen(function* () {
    const saved = { ...row("unused", "SAVED_HERE"), projectKey: undefined, provider: openai };
    const unknown = { ...row("unused", "NO_PROVIDER"), projectKey: undefined };
    const f = fixture([saved, unknown]);
    yield* f.commands.approveSaved(chat().chat, saved.id);
    yield* f.commands.approveSaved(chat().chat, saved.id);
    expect(f.rows()[0]?.projectPermissions).toHaveLength(1);
    expect((yield* f.request(["SAVED_HERE"])).ticket).toBeTruthy();
    expect((yield* f.request(["SAVED_HERE"], chat(id))).access).toBeDefined();
    // Neither does one whose provider SSHCode does not know.
    yield* f.commands.approveSaved(chat().chat, unknown.id);
    expect((yield* f.request(["NO_PROVIDER"])).ticket).toBeTruthy();
    expect((yield* f.request(["NO_PROVIDER"], chat(id))).access).toBeDefined();
    // A shared chat never gets one.
    shared = true;
    expect(yield* Effect.isFailure(f.commands.approveSaved(chat(id).chat, saved.id))).toBe(true);
  }),
);
it.live("a key chosen for another name runs under that name, in that chat and its subagents", () =>
  Effect.gen(function* () {
    const key: StoredKey = {
      ...row(openai, "MY_GPT"),
      projectKey: undefined,
      provider: openai,
    };
    const f = fixture([key]);
    const asked = "PI_OPENAI_KEY";
    expect((yield* f.request([asked]).pipe(Effect.flip)).reason).toBe("unavailable");
    const grant = NodeCrypto.randomUUID();
    yield* f.persist(addSavedApproval(f.rows(), chat().chat, key.id, "Remote", grant, 1, asked)!);
    const { ticket } = yield* f.request([asked]);
    const { code, out } = yield* Effect.promise(() =>
      f.run(ticket!, [
        process.execPath,
        "-e",
        `const e=process.env;console.log(e.${asked}===e.OPENAI_API_KEY,!!e.OPENAI_BASE_URL)`,
      ]),
    );
    expect([code, out.trim()]).toEqual([0, "true true"]);
    // The saved name needs no second card, a fork is another chat, a subagent is this one.
    expect(yield* f.request(["MY_GPT"])).toHaveProperty("ticket");
    expect((yield* f.request([asked], chat(id)).pipe(Effect.flip)).reason).toBe("unavailable");
    expect(yield* f.request([asked], { ...chat(id), ancestors: [thread] })).toHaveProperty(
      "ticket",
    );
    // A key later saved as that very name wins over the choice.
    const own = { ...key, id: NodeCrypto.randomUUID(), name: asked };
    yield* f.persist([...f.rows(), own]);
    expect((yield* f.request([asked])).access?.keys[0]).toMatchObject({ id: own.id });
    yield* f.persist(f.rows().filter((saved) => saved !== own));
    // Revoking the approval takes the name away with it.
    yield* f.commands.revoke(grant);
    expect((yield* f.request([asked]).pipe(Effect.flip)).reason).toBe("unavailable");
  }),
);

it.live("the oldest approval makes room for a new chat", () =>
  Effect.gen(function* () {
    const f = fixture([row(openai)]);
    for (let n = 0; n <= 64; n++) yield* f.approve(single, chat(ThreadId.make("chat-" + n)));
    expect(f.rows()[0]?.projectPermissions).toHaveLength(64);
    expect((yield* f.request(single, chat(ThreadId.make("chat-0")))).access).toBeDefined();
    expect((yield* f.request(single, chat(ThreadId.make("chat-64")))).ticket).toBeTruthy();
  }),
);
it.live("a repo approval for a key kept on this computer leaves out the other root", () =>
  Effect.gen(function* () {
    const { revision: _, ...local } = row(openai, "OPENAI_SAMPLE");
    const f = fixture([local]);
    const repo = { name: "Repo", root: home };
    yield* f.approve(single, { ...chat(), repo: { ...repo, otherRoot: "/paired/Repo" } }, true);
    expect(f.rows()[0]?.projectPermissions?.[0]?.repo).toEqual(repo);
    expect((yield* f.request(single, { ...chat(id), repo })).ticket).toBeTruthy();
  }),
);
function chatKey(name: string, provider?: string): StoredKey {
  return {
    id: NodeCrypto.randomUUID(),
    label: name,
    name,
    scope: "chat",
    createdAt: 1,
    threadId: thread,
    expiresAt: null,
    ...(provider ? { provider } : {}),
  };
}
it.live("a custom-named chat key saved with its provider reaches only that provider", () =>
  Effect.gen(function* () {
    const name = "ASIDE_OPENROUTER_API_KEY";
    const aside = chatKey(name, "OPENROUTER_API_KEY");
    const sent: string[] = [];
    const f = fixture([aside], async (url, init) => {
      const value = f.credentials.get(aside.id)!;
      if (new Headers(init.headers).get("authorization") !== "Bearer " + value)
        throw new FixtureError({ message: "Unexpected credential" });
      sent.push(url.href);
      return new Response("ok");
    });
    expect((yield* Effect.flip(f.request([name], chat(id)))).reason).toBe("unavailable");
    // The owner saved it for this chat, so no card asks again, on the first command or later.
    expect((yield* f.request([name])).ticket).toBeTruthy();
    const { ticket } = yield* f.request([name]);
    // Scripts read the requested name; SDKs also get the provider's own variables.
    const code = `const e=process.env;fetch(e.OPENROUTER_BASE_URL+"/models",{headers:{authorization:"Bearer "+e.${name}}}).then(r=>process.exit(r.ok&&e.OPENROUTER_API_KEY===e.${name}?0:3),()=>process.exit(4))`;
    expect((yield* Effect.promise(() => f.run(ticket!, [process.execPath, "-e", code]))).code).toBe(
      0,
    );
    expect(sent).toEqual(["https://openrouter.ai/api/v1/models"]);
  }),
);
it.live("a key without a known provider reaches any command the chat runs, and only that", () =>
  Effect.gen(function* () {
    const name = "PARALLEL_API_KEY";
    const everywhere: StoredKey = { ...row("unused", "SEARCH_TOKEN"), projectKey: undefined };
    const f = fixture([...defaults, chatKey(name), everywhere]);
    const value = f.credentials.get(f.rows()[3]!.id)!;
    // Saved for this chat: no card. Saved for all chats: one card, which says it is no address.
    const { access } = yield* f.request([name, "SEARCH_TOKEN"]);
    expect(access?.keys).toEqual([
      {
        name: "SEARCH_TOKEN",
        variable: "SEARCH_TOKEN",
        savedAs: "SEARCH_TOKEN",
        id: everywhere.id,
        title: "Search",
        endpoint: null,
        once: false,
      },
    ]);
    const grant = yield* f.approve(["SEARCH_TOKEN"]);
    yield* f.approve(single);
    const { ticket, direct } = yield* f.request([name, "SEARCH_TOKEN", openai]);
    expect(direct).toEqual([name, "SEARCH_TOKEN"]);
    // The program and what it starts find the keys. OpenAI still gets a token and an address.
    const digest = NodeCrypto.createHash("sha256").update(value).digest("hex");
    const code = `
      const {execFileSync}=require("node:child_process"),{createHash}=require("node:crypto");
      const child=execFileSync(process.execPath,["-p","process.env.${name}"],{encoding:"utf8"}).trim();
      console.log(createHash("sha256").update(child).digest("hex")==="${digest}",
        /^[a-f0-9]{64}$/.test(process.env.OPENAI_API_KEY)&&!!process.env.OPENAI_BASE_URL,
        !!process.env.SEARCH_TOKEN);
      console.log(process.env.${name}, Buffer.from(process.env.${name}).toString("base64"));
      console.error(process.env.SEARCH_TOKEN);`;
    const { code: exit, out } = yield* Effect.promise(() =>
      f.run(ticket!, [process.execPath, "-e", code]),
    );
    expect([exit, out]).toEqual([0, "true true true\n[REDACTED] [REDACTED]\n"]);
    expect(f.errors.at(-1)).toBe("[REDACTED]\n");
    expect(process.env[name]).toBeUndefined();
    yield* Effect.promise(() =>
      expect(f.run(ticket!, [process.execPath, "-e", code])).rejects.toThrow(),
    );
    // Subagents of the chat like any allowed key; other chats and shared ones not.
    expect(
      (yield* f.request(["SEARCH_TOKEN"], { ...chat(id), ancestors: [thread] })).ticket,
    ).toBeTruthy();
    expect((yield* f.request(["SEARCH_TOKEN"], chat(id))).access).toBeDefined();
    expect((yield* Effect.flip(f.request([name], chat(id)))).reason).toBe("unavailable");
    const second = yield* f.request([name]);
    shared = true;
    chatPrivacyChanged();
    expect(yield* Effect.isFailure(f.request([name]))).toBe(true);
    yield* Effect.promise(() =>
      expect(f.run(second.ticket!, [process.execPath, "-e", code])).rejects.toThrow(),
    );
    shared = false;
    chatPrivacyChanged();
    // Launches are counted, as for any key a program gets itself.
    const usage = yield* Effect.promise(() => f.usage.withUsage(f.rows()));
    expect(usage.find((k) => k.name === name)?.projectUsage?.[0]).toMatchObject({
      launches: 1,
      requests: 0,
    });
    yield* f.commands.revoke(grant);
    expect((yield* f.request(["SEARCH_TOKEN"])).access).toBeDefined();
  }),
);
it.live("a key without a provider runs a virtual environment's own python, as typed", () =>
  Effect.gen(function* () {
    const f = fixture([chatKey("PARALLEL_API_KEY")]);
    const venv = NodePath.join(home, "probe env", ".venv");
    // Not /usr/bin/python3 itself: on a Mac that is a stub which runs under no other name.
    const [system, version] = NodeChildProcess.execFileSync(
      "/usr/bin/python3",
      [
        "-c",
        "import os,sys;print(os.path.realpath(sys.executable));print('python%d.%d' % sys.version_info[:2])",
      ],
      { encoding: "utf8" },
    )
      .trim()
      .split("\n") as [string, string];
    const packages = NodePath.join(venv, "lib", version, "site-packages");
    NodeFS.mkdirSync(packages, { recursive: true });
    NodeFS.mkdirSync(NodePath.join(venv, "bin"));
    NodeFS.symlinkSync(system, NodePath.join(venv, "bin", "python"));
    NodeFS.writeFileSync(NodePath.join(venv, "pyvenv.cfg"), `home = ${NodePath.dirname(system)}\n`);
    NodeFS.writeFileSync(NodePath.join(packages, "only_here.py"), "found = 'package'\n");
    const script = NodePath.join(home, "run_probe.py");
    NodeFS.writeFileSync(
      script,
      "import os, sys, only_here\n" +
        "print(only_here.found, len(os.environ['PARALLEL_API_KEY']), os.environ['HTTPS_PROXY'], os.getcwd(), sys.argv[1:])\n",
    );
    const before = process.env.HTTPS_PROXY;
    process.env.HTTPS_PROXY = "http://proxy.example.invalid";
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (before === undefined) delete process.env.HTTPS_PROXY;
        else process.env.HTTPS_PROXY = before;
      }),
    );
    // Any arguments, and a path as it is written from the agent's own folder.
    const python = NodePath.relative(process.cwd(), NodePath.join(venv, "bin", "python"));
    for (const args of [[], ["--tasks", "a b", "--effort", "xhigh"]]) {
      const { ticket } = yield* f.request(["PARALLEL_API_KEY"]);
      const { code, out } = yield* Effect.promise(() => f.run(ticket!, [python, script, ...args]));
      const list = `[${args.map((arg) => `'${arg}'`).join(", ")}]`;
      expect([code, out]).toEqual([
        0,
        `package 64 http://proxy.example.invalid ${process.cwd()} ${list}\n`,
      ]);
    }
  }),
);
it.live("revoking a key without a provider ends the command that holds it", () =>
  Effect.gen(function* () {
    const key: StoredKey = { ...row("unused", "SEARCH_TOKEN"), projectKey: undefined };
    const f = fixture([key]);
    const grant = yield* f.approve(["SEARCH_TOKEN"]);
    const { ticket } = yield* f.request(["SEARCH_TOKEN"]);
    const flag = NodePath.join(home, "started");
    const result = f.run(ticket!, [
      process.execPath,
      "-e",
      `require("node:fs").writeFileSync(${JSON.stringify(flag)},"");setInterval(()=>{},1000)`,
    ]);
    yield* Effect.promise(async () => {
      while (!NodeFS.existsSync(flag)) await NodeTimersPromises.setTimeout(10);
    });
    yield* f.commands.revoke(grant);
    expect((yield* Effect.promise(() => result)).code).not.toBe(0);
    expect(f.errors.at(-1)).toContain("its key was changed or revoked");
  }),
);
it.live("a recorded provider that contradicts the name says so and cannot be redirected", () =>
  Effect.gen(function* () {
    const proxied: StoredKey = {
      ...row("unused", "ROUTER_EXTRA_KEY"),
      projectKey: undefined,
      provider: "OPENROUTER_API_KEY",
      connections: [
        {
          device: "Remote",
          kind: "api",
          tool: "api",
          variable: "API_KEY",
          target: "https://elsewhere.example",
          delivery: "env",
        },
      ],
    };
    const f = fixture([
      chatKey("OPENAI_API_KEY", "OPENROUTER_API_KEY"),
      chatKey("OPENROUTER_API_KEY"),
      proxied,
    ]);
    // A record that contradicts the key's own name sends it nowhere.
    expect((yield* Effect.flip(f.request(["OPENAI_API_KEY"]))).reason).toBe("no_provider");
    // Only an owner-approved proxy may move a key off its provider's origin.
    expect((yield* f.request(["ROUTER_EXTRA_KEY"])).access?.keys[0]?.endpoint).toBe(
      "https://openrouter.ai",
    );
    // A standard name keeps resolving by its name alone.
    expect((yield* f.request(["OPENROUTER_API_KEY"])).ticket).toBeTruthy();
  }),
);
it.live(
  "recognizes the actual Git common directory, refuses a copied pointer and pins both approved roots",
  () =>
    Effect.gen(function* () {
      expect(yield* Effect.promise(() => repositoryAt(home))).toBeUndefined();
      const root = yield* Effect.promise(() => NodeFSP.realpath(home));
      const git = (...args: string[]) =>
        NodeChildProcess.execFileSync(
          "git",
          [
            "-C",
            root,
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            ...args,
          ],
          {
            stdio: "ignore",
            env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" },
          },
        );
      git("init", "-q");
      git("commit", "-q", "--allow-empty", "-m", "fixture");
      git("worktree", "add", "--detach", "child", "HEAD");
      yield* Effect.promise(() => NodeFSP.mkdir(NodePath.join(root, "child", "app")));
      const repo = yield* Effect.promise(() => repositoryAt(NodePath.join(root, "child", "app")));
      expect(repo?.root).toBe(root);
      yield* Effect.promise(() => NodeFSP.mkdir(NodePath.join(root, "copy")));
      yield* Effect.promise(() =>
        NodeFSP.copyFile(NodePath.join(root, "child", ".git"), NodePath.join(root, "copy", ".git")),
      );
      expect(
        yield* Effect.promise(() => repositoryAt(NodePath.join(root, "copy"))),
      ).toBeUndefined();
      const f = fixture();
      yield* f.approve(single, { ...chat(), repo: { ...repo!, otherRoot: "/paired/Repo" } }, true);
      expect((yield* f.request(single, { ...chat(id), repo: repo! })).ticket).toBeTruthy();
      expect(
        (yield* f.request(single, { ...chat(id), repo: { ...repo!, root: root + "-copy" } }))
          .access,
      ).toBeDefined();
      expect((yield* f.request(single)).access).toBeDefined();
    }),
);

it.live(
  "issues a fresh command token, still strips proxy calls and scrubs both child streams",
  () =>
    Effect.gen(function* () {
      let calls = 0;
      const f = fixture(defaults, async (url, init) => {
        const value = f.credentials.get(defaults[0]!.id)!;
        if (
          url.href !== origin + "/v1/models" ||
          new Headers(init.headers).get("authorization") !== "Bearer " + value
        )
          throw new FixtureError({ message: "Unexpected SDK fixture input" });
        calls++;
        return new Response(value);
      });
      yield* f.approve(single);
      const ticket = (yield* f.request(single)).ticket!;
      const code = String.raw`
   const e=process.env;
   (async()=>{
     const url=e.OPENAI_BASE_URL+"/models";
     for(const headers of [{"x-t3-relay-id":"test"},{via:"test"},{origin:"https://fake.invalid"},{"x-forwarded-for":"127.0.0.1"},{}]){
       const r=await fetch(url,{headers:{...headers,authorization:"Bearer "+e.OPENAI_API_KEY}});
       if(r.status!==(Object.keys(headers).length?403:200))process.exit(7);
       if(r.ok && (await r.text())!=="[REDACTED]")process.exit(6);
     }
     console.error(e.OPENAI_API_KEY);
     console.log(e.OPENAI_API_KEY);
   })().catch(()=>process.exit(4));`;
      expect(yield* Effect.promise(() => f.run(ticket, [process.execPath, "-e", code]))).toEqual({
        code: 0,
        out: "[REDACTED]\n",
      });
      expect(calls).toBe(1);
      yield* Effect.promise(() =>
        expect(f.run(ticket, [process.execPath, "-e", code])).rejects.toThrow(),
      );
      const second = yield* f.request(single);
      shared = true;
      chatPrivacyChanged();
      yield* Effect.promise(() =>
        expect(f.run(second.ticket!, [process.execPath, "-e", code])).rejects.toThrow(),
      );
    }),
);
it.live("closes an active launch and its open responses on revoke", () =>
  Effect.gen(function* () {
    const started = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const f = fixture(defaults, async (_, init) => {
      started.resolve();
      init.signal?.addEventListener("abort", () => closed.resolve(), { once: true });
      await closed.promise;
      return new Response("cancelled");
    });
    const grant = yield* f.approve(single);
    const { ticket } = yield* f.request(single);
    const result = f.run(ticket!, [
      process.execPath,
      "-e",
      "fetch(process.env.OPENAI_BASE_URL+'/models',{headers:{authorization:'Bearer '+process.env.OPENAI_API_KEY}}).then(()=>process.exit(4))",
    ]);
    yield* Effect.promise(() => started.promise);
    yield* f.commands.revoke(grant);
    yield* Effect.promise(() => closed.promise);
    expect((yield* Effect.promise(() => result)).code).not.toBe(0);
    // Killed from outside, the program itself has no words for it.
    expect(f.errors.at(-1)).toContain("its key was changed or revoked");
  }),
);

it.live("tells a program that is not there from a used ticket", () =>
  Effect.gen(function* () {
    const f = fixture();
    yield* f.approve(single);
    const { ticket } = yield* f.request(single);
    yield* Effect.promise(() =>
      expect(f.run(ticket!, [NodePath.join(home, "missing")])).rejects.toThrow(
        "The program could not be started.",
      ),
    );
  }),
);

it.live("tells a provider out of reach from a refused key", () =>
  Effect.gen(function* () {
    const f = fixture(defaults, async () => {
      throw Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("private detail"), { code: "ENOTFOUND" }),
      });
    });
    yield* f.approve(single);
    const { ticket } = yield* f.request(single);
    const { code, out } = yield* Effect.promise(() =>
      f.run(ticket!, [
        process.execPath,
        "-e",
        "fetch(process.env.OPENAI_BASE_URL+'/models',{headers:{authorization:'Bearer '+process.env.OPENAI_API_KEY}}).then(async r=>console.log(r.status,await r.text()))",
      ]),
    );
    expect(code).toBe(0);
    expect(out).toMatch(/^502 .*could not reach api\.openai\.com/u);
    expect(out).not.toContain("private detail");
  }),
);

const python = process.env.SSHCODE_TEST_SDK_PYTHON;
it.live.runIf(!!python)(
  "runs actual OpenAI, Modal, Gemini, Anthropic, OpenRouter, Mistral and HF clients against loopback fakes",
  () =>
    Effect.gen(function* () {
      const items = [
        ...defaults,
        ...[
          "GEMINI_API_KEY",
          "ANTHROPIC_API_KEY",
          "HF_TOKEN",
          "MISTRAL_API_KEY",
          "OPENROUTER_API_KEY",
        ].map((name) => row(name)),
      ];
      const local = NodeHttp2.createServer();
      let modal = false;
      const paths: string[] = [];
      const f = fixture(items, async (url, init) => {
        const headers = new Headers(init.headers);
        const provider = items.find(
          (r) =>
            r.projectKey?.provider ===
            (
              {
                "api.openai.com": openai,
                "api.anthropic.com": "ANTHROPIC_API_KEY",
                "generativelanguage.googleapis.com": "GEMINI_API_KEY",
                "huggingface.co": "HF_TOKEN",
                "api.mistral.ai": "MISTRAL_API_KEY",
                "openrouter.ai": "OPENROUTER_API_KEY",
              } as Record<string, string>
            )[url.hostname],
        );
        if (!provider || [...url.searchParams.keys()].includes("key"))
          throw new FixtureError({ message: "Unexpected SDK fixture input" });
        const value = f.credentials.get(provider.id)!;
        const auth =
          url.hostname === "generativelanguage.googleapis.com"
            ? "x-goog-api-key"
            : url.hostname === "api.anthropic.com"
              ? "x-api-key"
              : "authorization";
        if (headers.get(auth) !== (auth === "authorization" ? "Bearer " : "") + value)
          throw new FixtureError({ message: "Unexpected SDK fixture input" });
        if (
          url.hostname === "api.openai.com" &&
          !headers.get("x-client-request-id")?.startsWith("Star-Chart-")
        )
          throw new FixtureError({ message: "Unexpected SDK fixture input" });
        if (url.hostname === "openrouter.ai" && headers.get("x-title") !== "Star Chart")
          throw new FixtureError({ message: "Unexpected SDK fixture input" });
        paths.push(url.hostname + url.pathname);
        return Response.json({
          id: "fixture",
          object: "list",
          data: [],
          models: [],
          has_more: false,
          name: "test",
          type: "user",
          auth: { type: "access_token" },
          choices: [],
          usage: { cost: 0.125 },
        });
      });
      local.on("stream", (stream, h) => {
        modal =
          h[":path"] === "/modal.client.ModalClient/ClientHello" &&
          h["x-modal-token-id"] === f.credentials.get(defaults[1]!.id) &&
          h["x-modal-token-secret"] === f.credentials.get(defaults[2]!.id);
        stream.resume();
        stream.respond(
          { ":status": 200, "content-type": "application/grpc" },
          { waitForTrailers: true },
        );
        stream.once("wantTrailers", () =>
          stream.sendTrailers({ "grpc-status": modal ? "0" : "16" }),
        );
        stream.end(Buffer.alloc(5));
      });
      yield* Effect.promise(
        () => new Promise<void>((resolve) => local.listen(0, "127.0.0.1", resolve)),
      );
      try {
        const address = local.address();
        if (!address || typeof address === "string")
          throw new FixtureError({ message: "Unexpected SDK fixture input" });
        const names = items.map((i) => i.projectKey!.provider);
        yield* f.approve(names);
        const { ticket } = yield* f.request(names);
        const { code, out } = yield* Effect.promise(() =>
          f.run(ticket!, [
            python!,
            "-I",
            "-B",
            NodeURL.fileURLToPath(new URL("./projectSdk.fixture.py", import.meta.url)),
            home,
            String(address.port),
          ]),
        );
        if (code !== 0)
          throw new FixtureError({
            message: "Client check failed: " + out.replace(/[^a-zA-Z \n]/g, "").slice(0, 60),
          });
        expect(out.trim()).toBe("SDK checks passed");
        expect(modal).toBe(true);
        expect(paths).toEqual([
          "api.openai.com/v1/models",
          "api.openai.com/v1/models",
          "api.anthropic.com/v1/models",
          expect.stringMatching(/^generativelanguage\.googleapis\.com\/v1(?:beta)?\/models$/),
          "openrouter.ai/api/v1/chat/completions",
          "huggingface.co/api/whoami-v2",
          "api.mistral.ai/v1/models",
        ]);
        const usage = yield* Effect.promise(() => f.usage.withUsage(items));
        expect(
          usage.find((k) => k.projectKey?.provider === MODAL_SECRET)?.projectUsage?.[0],
        ).toMatchObject({ name: "Star Chart", launches: 1, requests: 0 });
        expect(usage[0]?.projectUsage?.[0]?.requests).toBe(2);
        expect(usage.at(-1)?.projectUsage?.[0]?.costUsd).toBe(0.125);
      } finally {
        local.close();
      }
    }),
  30000,
);

it.live(
  "a command that holds its key goes on when the server stops, and ends when the key list says no",
  () =>
    Effect.gen(function* () {
      const search: StoredKey = { ...row("unused", "SEARCH_TOKEN"), projectKey: undefined };
      const own = chatKey("PARALLEL_API_KEY");
      const name = "OPENAI_SAMPLE";
      const loop = (flag: string) => [
        process.execPath,
        "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(flag)},"");setInterval(()=>{},1000)`,
      ];
      let flags = 0;
      /** One server and one running command that holds the keys `names` (`itself`: an address key). */
      const start = (names: string[], itself = false, caller = chat()) =>
        Effect.gen(function* () {
          const f = fixture([...defaults, search, own]);
          const first = yield* f.commands.request(caller, names, true, itself);
          const approval = first.access
            ? yield* f.commands.approve(caller.thread, first.access, undefined, itself)
            : undefined;
          const { ticket } = yield* f.commands.request(caller, names, true, itself);
          const list = {
            reads: 0,
            broken: false,
            at: 1_000,
            rows: undefined as StoredKey[] | undefined,
            /** What the server that runs by then says about the chat; `none`: there is none. */
            chat: "private" as "private" | "ended" | "unknown" | "none",
            asked: [] as string[],
          };
          const flag = NodePath.join(home, `started-${flags++}`);
          let ended = false;
          const running = f
            .run(ticket!, loop(flag), {
              list: async () => {
                list.reads++;
                if (list.broken) throw new Error("half written");
                return list.rows ?? f.rows();
              },
              chat: async (chatId) => {
                list.asked.push(chatId);
                if (list.chat === "none") throw new Error("no server");
                return list.chat;
              },
              everyMs: 5,
              unreadableMs: 60_000,
              now: () => list.at,
            })
            .finally(() => {
              ended = true;
            });
          const until = (done: () => boolean) =>
            Effect.promise(async () => {
              while (!done()) await NodeTimersPromises.setTimeout(5);
            });
          yield* until(() => NodeFS.existsSync(flag));
          /** Looks into the list again, three times. */
          const looks = () => {
            const from = list.reads;
            return until(() => ended || list.reads >= from + 3);
          };
          const ends = Effect.gen(function* () {
            expect((yield* Effect.promise(() => running)).code).not.toBe(0);
            expect(f.errors.at(-1)).toContain("its key was changed or revoked");
          });
          return { f, approval, ticket: ticket!, list, looks, ends, running: () => !ended };
        });

      // The server stops: the command goes on, and the launcher looks in the key list by itself.
      const stopped = yield* start(["SEARCH_TOKEN"]);
      expect(stopped.list.reads).toBe(0);
      // The restart review counts it as one that goes on.
      expect(stopped.f.commands.endWithServer()).toEqual([]);
      stopped.f.gate.close();
      yield* stopped.looks();
      expect(stopped.running()).toBe(true);
      // A list that cannot be read, or is half written, is not a no.
      stopped.list.broken = true;
      yield* stopped.looks();
      stopped.list.at += 59_000;
      yield* stopped.looks();
      expect(stopped.running()).toBe(true);
      stopped.list.broken = false;
      yield* stopped.looks();
      // Minutes of that are, counted anew from the next time it cannot be read.
      stopped.list.broken = true;
      yield* stopped.looks();
      stopped.list.at += 59_000;
      yield* stopped.looks();
      expect(stopped.running()).toBe(true);
      stopped.list.at += 2_000;
      yield* stopped.ends;

      // A server that stops takes its index of linked chats away before it closes
      // the connection. That is no order to end: it no longer knows which chat is private.
      const stopping = yield* start(["SEARCH_TOKEN"]);
      unregisterThreadLinkAndLineageCheck(privacy);
      stopping.f.gate.close();
      registerThreadLinkAndLineageCheck(privacy);
      yield* stopping.looks();
      expect(stopping.running()).toBe(true);
      yield* stopping.f.commands.revoke(stopping.approval!);
      yield* stopping.ends;

      // The server that runs by then says when the chat is linked: no key list shows
      // that. No server, and one that cannot tell yet, are no answer.
      const later = yield* start(["SEARCH_TOKEN"]);
      expect(later.list.asked).toEqual([]);
      later.f.gate.close();
      for (const answer of ["none", "unknown", "private"] as const) {
        later.list.chat = answer;
        yield* later.looks();
        expect(later.running()).toBe(true);
      }
      expect(new Set(later.list.asked)).toEqual(new Set([thread]));
      later.list.chat = "ended";
      yield* later.ends;

      // Revoke after the stop, by the server that came back or another one on this folder.
      const revoked = yield* start(["SEARCH_TOKEN"]);
      revoked.f.gate.close();
      yield* revoked.looks();
      yield* revoked.f.commands.revoke(revoked.approval!);
      yield* revoked.ends;

      // Revoke while the server runs: it says so, and the command ends without one look.
      const told = yield* start(["SEARCH_TOKEN"]);
      yield* told.f.commands.revoke(told.approval!);
      yield* told.ends;
      expect(told.list.reads).toBe(0);
      expect(told.list.asked).toEqual([]);
      // So does a chat that is linked, which no key list shows.
      const linked = yield* start(["SEARCH_TOKEN"]);
      shared = true;
      chatPrivacyChanged();
      yield* linked.ends;
      expect(linked.list.reads).toBe(0);
      shared = false;
      chatPrivacyChanged();

      // What else ends it after the stop: the key removed, expired, or given another provider.
      for (const change of [
        (rows: StoredKey[]) => rows.filter((r) => r.id !== search.id),
        (rows: StoredKey[]) =>
          rows.map((r) =>
            r.id === search.id ? { ...r, revision: { ...r.revision!, deleted: true } } : r,
          ),
        (rows: StoredKey[]) =>
          rows.map((r) => (r.id === search.id ? { ...r, expiresAt: 1_500 } : r)),
        (rows: StoredKey[]) =>
          rows.map((r) => (r.id === search.id ? { ...r, projectKey: { provider: openai } } : r)),
        // Revoked and approved again: a new approval is not the one this command got.
        (rows: StoredKey[]) =>
          rows.map((r) => ({
            ...r,
            ...(r.projectPermissions
              ? { projectPermissions: r.projectPermissions.map((p) => ({ ...p, id: "another" })) }
              : {}),
          })),
      ]) {
        const gone = yield* start(["SEARCH_TOKEN"]);
        gone.f.gate.close();
        yield* gone.looks();
        expect(gone.running()).toBe(true);
        gone.list.at = 2_000;
        gone.list.rows = change([...gone.f.rows()]);
        yield* gone.ends;
      }

      // The chat's own key, and Modal's pair, go on alike; a chat's own key that is deleted ends it.
      const mine = yield* start([own.name]);
      mine.f.gate.close();
      yield* mine.looks();
      expect(mine.running()).toBe(true);
      mine.list.rows = mine.f.rows().filter((r) => r.id !== own.id);
      yield* mine.ends;
      const pair = yield* start([MODAL_ID, MODAL_SECRET]);
      pair.f.gate.close();
      yield* pair.looks();
      expect(pair.running()).toBe(true);
      yield* pair.f.commands.revoke(pair.approval!);
      yield* pair.ends;

      // A key with an address that the chat's commands get as itself: the mark is what holds it.
      const marked = yield* start([name], true);
      marked.f.gate.close();
      yield* marked.looks();
      expect(marked.running()).toBe(true);
      marked.list.rows = marked.f.rows().map((r) => ({
        ...r,
        ...(r.projectPermissions
          ? {
              projectPermissions: r.projectPermissions.map((p) => {
                const { itself: _, ...address } = p;
                return address;
              }),
            }
          : {}),
      }));
      yield* marked.ends;

      // Through the address there is nothing to go on with: the requests went through the server.
      const address = yield* start([name]);
      // The update dialogs say so: the review finds it by its ticket.
      expect(address.f.commands.endWithServer()).toEqual([{ thread, ticket: address.ticket }]);
      address.f.gate.close();
      yield* address.ends;
      expect(address.list.reads).toBe(0);
      // Nor with one key through the address beside one that the command holds.
      const both = yield* start([name, "SEARCH_TOKEN"]);
      both.f.gate.close();
      yield* both.ends;
      // What the other computer's lead was given is not in this list.
      const peer = fixture([...defaults, search]);
      const lead = (yield* peer.approve(["SEARCH_TOKEN"]))!;
      const remote = { ...chat(id), peerGrants: [lead] };
      const flag = NodePath.join(home, "started-peer");
      let reads = 0;
      const far = peer.run(
        (yield* peer.commands.request(remote, ["SEARCH_TOKEN"], true)).ticket!,
        loop(flag),
        { list: async () => (reads++, peer.rows()), everyMs: 5 },
      );
      yield* Effect.promise(async () => {
        while (!NodeFS.existsSync(flag)) await NodeTimersPromises.setTimeout(5);
      });
      expect(peer.commands.endWithServer().map((command) => command.thread)).toEqual([id]);
      peer.gate.close();
      expect((yield* Effect.promise(() => far)).code).not.toBe(0);
      expect(peer.commands.endWithServer()).toEqual([]);
      expect(reads).toBe(0);
    }),
  60000,
);

it.live(
  "the launcher reads only a key list that is its owner's alone, and skips a row it cannot read",
  () =>
    Effect.promise(async () => {
      const list = keyListIn(home);
      const names = async () => (await list()).map((key) => key.name);
      const file = NodePath.join(home, "sshcode-api-keys.json");
      const rows = [row(openai, "OPENAI_SAMPLE"), chatKey("PARALLEL_API_KEY")];
      const write = (text: string, at = file) => NodeFSP.writeFile(at, text, { mode: 0o600 });
      await expect(list()).rejects.toThrow();
      await write(JSON.stringify(rows));
      expect(await names()).toEqual(["OPENAI_SAMPLE", "PARALLEL_API_KEY"]);
      // A newer build wrote a word this launcher does not know into one key. The update that
      // brought it must not end the commands of every other key.
      await write(JSON.stringify([{ ...rows[0], scope: "team" }, rows[1]]));
      expect(await names()).toEqual(["PARALLEL_API_KEY"]);
      // Half written, or not a list: asked again.
      await write(JSON.stringify(rows).slice(0, 60));
      await expect(list()).rejects.toThrow();
      await write("{}");
      await expect(list()).rejects.toThrow();
      // A list that others can read or write, a link, and a file under a second name.
      await write(JSON.stringify(rows));
      await NodeFSP.chmod(file, 0o644);
      await expect(list()).rejects.toThrow();
      await NodeFSP.rm(file);
      const elsewhere = NodePath.join(home, "elsewhere.json");
      await write(JSON.stringify(rows), elsewhere);
      await NodeFSP.symlink(elsewhere, file);
      await expect(list()).rejects.toThrow();
      await NodeFSP.rm(file);
      await NodeFSP.link(elsewhere, file);
      await expect(list()).rejects.toThrow();
    }),
);
