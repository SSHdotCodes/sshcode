// @effect-diagnostics nodeBuiltinImport:off -- Private loopback fixtures, OS command boundary and temporary Git worktrees.
import { afterEach, beforeEach, expect } from "vite-plus/test";
import { it } from "@effect/vitest";
import * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";
import * as Semaphore from "effect/Semaphore";
import * as Redacted from "effect/Redacted";
import * as Effect from "effect/Effect";
import * as Data from "effect/Data";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { ThreadId, MODAL_ID, MODAL_SECRET } from "@t3tools/contracts";
import {
  registerThreadLinkAndLineageCheck,
  unregisterThreadLinkAndLineageCheck,
  chatPrivacyChanged,
  privateToolChat,
} from "../bots/botsRuntime.ts";
import { runProjectCommand } from "../cli/projectSecret.ts";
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
  const run = async (ticket: string, command: string[]) => {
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
      f.credentials.set(id, value);
    }
    expect((yield* f.request(names)).ticket).toBeTruthy();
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
    expect((yield* Effect.flip(f.commands.approveSaved(chat().chat, unknown.id))).reason).toBe(
      "no_provider",
    );
    expect(f.rows()[1]?.projectPermissions).toBeUndefined();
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
it.live("a key without a provider says so, and a recorded provider cannot be redirected", () =>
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
      chatKey("SIDE_ROUTER_KEY"),
      chatKey("OPENAI_API_KEY", "OPENROUTER_API_KEY"),
      chatKey("OPENROUTER_API_KEY"),
      proxied,
    ]);
    expect((yield* Effect.flip(f.request(["SIDE_ROUTER_KEY"]))).reason).toBe("no_provider");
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
