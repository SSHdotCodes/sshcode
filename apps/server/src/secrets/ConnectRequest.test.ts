import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type ApiKeyConnection,
  CommandId,
  EnvironmentId,
  type SecretRequestAnswerInput,
  ThreadId,
} from "@t3tools/contracts";
import { McpSchema, McpServer } from "effect/ai";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import {
  registerThreadLinkAndLineageCheck,
  unregisterThreadLinkAndLineageCheck,
} from "../bots/botsRuntime.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import * as ServerConfig from "../config.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as MonitorMcpService from "../mcp/MonitorMcpService.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as ThreadMetadataMcpService from "../mcp/ThreadMetadataMcpService.ts";
import * as Handlers from "../mcp/toolkits/orchestrator/handlers.ts";
import { OrchestratorToolkit } from "../mcp/toolkits/orchestrator/tools.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import {
  ask,
  bootServer,
  type CrashPoint,
  createProject,
  createThread,
  faultProjectId,
  type FaultServer,
  makeFaultFolder,
  userMessage,
} from "../orchestration-v2/testkit/FaultHarness.ts";
import * as ApiKeyStore from "./ApiKeyStore.ts";
import * as ApiKeyVault from "./ApiKeyVault.ts";
import { makeChatKeyScope } from "./ChatKeyScope.ts";
import { completeConnection, connectCard, proposeFor, replacesConnect } from "./ConnectRequest.ts";
import { cardText, sameSecretCard, secretCardId, type SecretCard } from "./SecretCards.ts";
import * as SecretRequests from "./SecretRequests.ts";

const NAME = "PARALLEL_API_KEY";
const VALUE = "fixture-private-only";
const chat = ThreadId.make("thread:asks");
const other = ThreadId.make("thread:asks-too");

/** A whole server with a real key store, and two chats whose agents work. */
const startComputer = Effect.gen(function* () {
  const parents = new Map<string, ThreadId>();
  const index = {
    isLive: () => true,
    isLinked: () => false,
    lineageOf: (id: string) => {
      const parentThreadId = parents.get(id);
      return parentThreadId ? { parentThreadId, relationshipToParent: "subagent" } : undefined;
    },
  };
  yield* Effect.acquireRelease(
    Effect.sync(() => registerThreadLinkAndLineageCheck(index)),
    () => Effect.sync(() => unregisterThreadLinkAndLineageCheck(index)),
  );
  const fs = yield* FileSystem.FileSystem;
  const folder = yield* makeFaultFolder;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "sshcode-connect-" });
  const vault = yield* Layer.build(ApiKeyVault.layerMemory);
  const layerOutside = Layer.merge(
    Layer.succeedContext(vault),
    ServerConfig.layerTest(home, home),
  ).pipe(Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)));
  const boot = (from?: CrashPoint) =>
    Effect.gen(function* () {
      let services:
        | Context.Context<SecretRequests.SecretRequests | ApiKeyStore.ApiKeyStore>
        | undefined;
      const server = yield* bootServer({
        folder,
        from,
        jobs: {
          work: [{ gate: "work" }, { say: "Worked." }],
          // A delegation is known by its job, so each lead has one of its own.
          lead: [{ delegate: "work" }, { gate: "lead" }, { say: "Led." }],
          "lead-too": [{ delegate: "work" }, { gate: "lead" }, { say: "Led." }],
        },
        extend: (context) =>
          Layer.build(
            SecretRequests.layer.pipe(
              Layer.provideMerge(ApiKeyStore.layerForDevice("Remote")),
              Layer.provide(ServerSecretStore.layer),
              Layer.provide(layerOutside),
              Layer.provide(Layer.succeedContext(context)),
            ),
          ).pipe(
            Effect.map((built) => {
              services = built;
            }),
            Effect.orDie,
          ),
      });
      const requests = Context.get(services!, SecretRequests.SecretRequests);
      const keys = Context.get(services!, ApiKeyStore.ApiKeyStore);
      const cards = (threadId: ThreadId) =>
        server.projections.getThreadRecords(threadId, ["turnItems"]).pipe(
          Effect.map(({ turnItems }) =>
            turnItems.flatMap((item) => (item.type === "secret_request" ? [item] : [])),
          ),
          Effect.orDie,
        );
      return {
        server,
        requests,
        keys,
        cards,
        statuses: (threadId: ThreadId) =>
          Effect.map(cards(threadId), (all) => all.map((card) => card.secretStatus)),
        /** What the agent of a chat was told about its cards. */
        heard: (threadId: ThreadId) =>
          server.projections.getThreadRecords(threadId, ["messages"]).pipe(
            Effect.map(({ messages }) =>
              messages.flatMap((message) =>
                message.id.startsWith("message:secret-request-answer:") ? [message.text] : [],
              ),
            ),
            Effect.orDie,
          ),
        proposals: requests
          .manageApiKeys({ action: "list" })
          .pipe(Effect.map((rows) => rows.flatMap((row) => row.proposals ?? []))),
        answer: (
          card: SecretCard,
          answer: SecretRequestAnswerInput["answer"],
          ownerAccess = true,
        ) => requests.answer({ threadId: card.threadId, turnItemId: card.id, answer }, ownerAccess),
      };
    });
  const computer = yield* boot();
  yield* createProject(computer.server);
  for (const threadId of [chat, other]) yield* startWork(computer.server, threadId);
  const key = yield* computer.keys.save({
    name: NAME,
    label: "Parallel",
    scope: "all",
    threadId: chat,
    expiresAt: null,
    value: Redacted.make(VALUE),
  });
  const shell = yield* fs.realPath("/bin/sh");
  return {
    computer,
    parents,
    key,
    vault: Context.get(vault, ApiKeyVault.ApiKeyVault),
    shell,
    /** Ends the server as a crash does and starts it again on the same disk. */
    reboot: ({ server }: Pick<typeof computer, "server">) =>
      Effect.flatMap(server.kill, (point) => boot(point)),
  };
});

/** A chat whose agent is working, as it is while one of its tools asks for something. */
const startWork = Effect.fn(function* (server: FaultServer, threadId: ThreadId, job = "work") {
  for (const command of [createThread(threadId), userMessage(threadId, ask(job))]) {
    assert.isTrue(Exit.isSuccess(yield* server.send(command)));
    yield* server.settle(5);
  }
});

/** Link a chat after it asks, then let the test unlink it again. */
const linkChat = Effect.fn(function* (server: FaultServer, threadId: ThreadId) {
  const peerThreadId = ThreadId.make("thread:linked");
  yield* server.dispatch(createThread(peerThreadId));
  const sink = Context.get(server.context, EventSinkV2);
  yield* sink.commandThreadLink({
    action: "link",
    commandId: CommandId.make("link"),
    threadId,
    peerThreadId,
    workspaceThreadId: threadId,
  });
  const linkId = (yield* server.threads.getThreadShell(threadId))!.threadLink!.id;
  return sink.commandThreadLink({
    action: "unlink",
    commandId: CommandId.make("unlink"),
    threadId,
    linkId,
  });
});

type Computer = Effect.Success<typeof startComputer>["computer"];
type Connect = Parameters<typeof completeConnection>[0];

/** What `prepare_api_key` does with a connection nobody allowed yet. */
const askFor = Effect.fn(function* (
  { server, keys, cards, requests }: Computer,
  keyId: string,
  connect: Connect,
  args: readonly string[] = [],
  threadId = chat,
  /** False for a card from before one could cover a chat's other commands. */
  current = true,
) {
  const key = (yield* keys.list()).find((row) => row.id === keyId)!;
  const connection = yield* proposeFor(
    keys.propose!,
    requests.connectRequests(threadId, keyId),
    key,
    { given: connect, proposal: completeConnection(connect, args, key.name, "Remote"), args },
  );
  const forChat = current && (yield* keys.projectCommands!.coversChat(threadId, keyId, connection));
  const card = connectCard(
    key,
    { connection, args, ...(forChat ? { forChat } : {}) },
    yield* Clock.currentTimeMillis,
  );
  const { runs } = yield* server.projections.getThreadRecords(threadId, ["runs"]);
  const run = runs.at(-1)!;
  const id = secretCardId(threadId, `ask-${(yield* cards(threadId)).length}`, true);
  yield* server.threads.dispatch({
    type: "secret_request.record",
    commandId: CommandId.make(`ask:${id}`),
    threadId,
    runId: run.id,
    nodeId: run.rootNodeId!,
    turnItemId: id,
    ...card,
    secretStatus: "pending",
  });
  return {
    connection,
    card: (yield* cards(threadId)).find((item) => item.id === id)!,
  };
});

const provideOutside = Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer));

/** The subagent a lead's chat started. */
const subagentOf = Effect.fn(function* (server: FaultServer, lead: ThreadId) {
  const rows = yield* server.sql<{
    thread_id: string;
  }>`SELECT thread_id FROM orchestration_v2_projection_threads`.pipe(Effect.orDie);
  for (const { thread_id } of rows) {
    const shell = yield* server.threads.getThreadShell(ThreadId.make(thread_id)).pipe(Effect.orDie);
    if (shell?.lineage.parentThreadId === lead) return shell.id;
  }
  return yield* Effect.die(`${lead} has no subagent`);
});

/** A chat as the key tools see it: its real lead chain, and whether it is private now. */
const keyScopeOf = ({ server, keys }: Computer) =>
  makeChatKeyScope(
    server.threads,
    {
      getById: () =>
        Effect.succeed(
          Option.some({ id: faultProjectId, title: "Sample", workspaceRoot: server.workspace }),
        ),
    } as never,
    keys.projectCommands,
    () => Effect.succeed("clear"),
  );

/**
 * What a command of this chat gets when it asks for the key in its environment, as
 * `prepare_api_key` does for a program: the names it comes under, or that the owner is asked.
 */
const inEnvironment = (computer: Computer, threadId: ThreadId, name: string) =>
  keyScopeOf(computer)
    .caller({ thread: { threadId } } as never)
    .pipe(
      Effect.flatMap((caller) =>
        computer.keys.projectCommands!.request(caller, [name], true, true),
      ),
      Effect.map(({ ticket, direct }) => (ticket ? direct : undefined) ?? "asks"),
      Effect.orElseSucceed(() => "asks" as const),
    );

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

/**
 * The key tools as a chat's agent calls them: the real `prepare_api_key` and `request_api_key`
 * on this whole server. A card they ask for is recorded in the chat, where the owner answers it.
 */
const agentOf = Effect.fn(function* (computer: Computer) {
  const { server, keys, requests, cards } = computer;
  const layer = McpHttpServer.toolkitRegistration(OrchestratorToolkit, Handlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(ThreadManagement.ThreadManagementService, server.threads),
        Layer.mock(ThreadMetadataMcpService.ThreadMetadataMcpService)({}),
        Layer.mock(MonitorMcpService.MonitorMcpService)({}),
        Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({
          keyCaller: keyScopeOf(computer).caller,
          connectRequests: ({ thread }, keyId) =>
            requests.connectRequests(thread!.threadId, keyId).pipe(Effect.orDie),
          requestSecret: ({ thread }, { label, reason, placeholder, apiKey }) =>
            Effect.gen(function* () {
              const threadId = thread!.threadId;
              const { runs } = yield* server.projections.getThreadRecords(threadId, ["runs"]);
              const run = runs.at(-1)!;
              const id = secretCardId(threadId, `ask-${(yield* cards(threadId)).length}`, true);
              yield* server.threads.dispatch({
                type: "secret_request.record",
                commandId: CommandId.make(`ask:${id}`),
                threadId,
                runId: run.id,
                nodeId: run.rootNodeId!,
                turnItemId: id,
                label,
                reason,
                ...(placeholder === undefined ? {} : { placeholder }),
                ...(apiKey === undefined ? {} : { apiKey }),
                secretStatus: "pending",
              });
              return { status: "asked" as const, clientRequestId: id as never, note: "Asked." };
            }).pipe(Effect.orDie),
        }),
        Layer.succeed(ApiKeyStore.ApiKeyStore, keys),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(McpServer.McpServer.layer, NodeHttpServer.layerTest)),
  );
  const context = yield* Layer.build(layer);
  const mcp = Context.get(context, McpServer.McpServer);
  /** What the tool answers: its fields, or `error` with the words the agent reads. */
  return (
    threadId: ThreadId,
    tool: "prepare_api_key" | "request_api_key" | "list_api_keys",
    args: object = {},
  ) =>
    Effect.gen(function* () {
      const shell = yield* server.threads.getThreadShell(threadId).pipe(Effect.orDie);
      const result = yield* mcp.callTool({ name: tool, arguments: { ...args } }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("environment:evening"),
          requestNamespace: "evening",
          issuedAt: 0,
          capabilities: new Set(["orchestration" as const]),
          client: undefined,
          thread: {
            threadId,
            providerInstanceId: shell!.providerInstanceId,
            providerSessionId: "evening",
          },
        }),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
        Effect.provide(context),
      );
      const answer = (result.structuredContent ?? {}) as {
        readonly status?: string;
        readonly command?: string;
        readonly error?: string;
        readonly keys?: ReadonlyArray<{ readonly name: string }>;
      };
      return result.isError ? { ...answer, error: JSON.stringify(result.content) } : answer;
    });
});

const SDK_LINE =
  / secret project --ticket '[0-9a-f:]+' -- <command> \[args\.\.\.\] {2}# Run once on this computer\. SDK variables are set for this command\.$/;
/** The line for a program that reads the key from its environment, in the words agents know. */
const itselfLine = (name: string, program: string) =>
  new RegExp(
    ` secret project --ticket '[0-9a-f:]+' -- ${program.replaceAll(".", "\\.")} {2}# Works with any command in this chat, on this computer, once per call\\. It gets ${name}\\.$`,
  );

/** The owner's evening after one yes: every command of the chat that follows, and the cards. */
const evening = Effect.fn(function* (
  started: Effect.Success<typeof startComputer>,
  name: string,
  chats: readonly [lead: ThreadId, child: ThreadId],
) {
  const { shell, reboot } = started;
  let computer = started.computer;
  let agent = yield* agentOf(computer);
  const [lead, child] = chats;
  const env = yield* (yield* FileSystem.FileSystem).realPath("/usr/bin/env");
  const run = (threadId: ThreadId, target: string, args: readonly string[]) =>
    Effect.gen(function* () {
      const answer = yield* agent(threadId, "prepare_api_key", { name, connect: { target, args } });
      assert.match(
        answer.command ?? JSON.stringify(answer),
        itselfLine(name, [target, ...args].join(" ")),
      );
    });
  // An SDK command: the provider's address, as ever.
  const sdk = yield* agent(lead, "prepare_api_key", { name });
  assert.match(sdk.command ?? JSON.stringify(sdk), SDK_LINE);
  // A program that reads the variable, the same with other arguments, a second program.
  yield* run(lead, shell, ["/w/run.py", "--step", "1"]);
  yield* run(lead, shell, ["/w/run.py", "--step", "2"]);
  yield* run(lead, env, ["python3", "/w/train.py"]);
  yield* run(child, shell, ["/w/run.py", "--step", "3"]);
  // A restart.
  computer = yield* reboot(computer);
  yield* computer.server.settle(5);
  agent = yield* agentOf(computer);
  yield* run(lead, shell, ["/w/run.py", "--step", "4"]);
  yield* run(child, env, ["python3", "/w/train.py"]);
  // A durable job: `monitor_start` gets this line as the job's command.
  yield* run(lead, shell, ["/w/nightly.sh"]);
  let count = 0;
  for (const threadId of [chat, other, ...chats]) count += (yield* computer.cards(threadId)).length;
  // None of it connected a program for good.
  const row = (yield* computer.keys.list(lead)).find((item) => item.name === name);
  assert.isUndefined(row?.connections);
  return { computer, agent, cards: count, approvals: row?.projectPermissions ?? [] };
});

it.effect("an evening with a key allowed in the chat: one card in all", () =>
  Effect.gen(function* () {
    const started = yield* startComputer;
    const { computer, shell } = started;
    const name = "OPENAI_WORK_KEY";
    yield* computer.keys.save({
      name,
      provider: "OPENAI_API_KEY",
      label: "OpenAI",
      scope: "all",
      threadId: chat,
      expiresAt: null,
      value: Redacted.make(VALUE),
    });
    const lead = ThreadId.make("thread:lead");
    yield* startWork(computer.server, lead, "lead");
    const child = yield* subagentOf(computer.server, lead);
    // The agent asks for the key: the chat's access card, which says what Allow covers.
    const first = yield* (yield* agentOf(computer))(lead, "prepare_api_key", { name });
    assert.equal(first.status, "asked");
    const [card] = yield* computer.cards(lead);
    assert.isTrue(card?.apiKey?.itself);
    assert.isString(card?.apiKey?.access?.keys[0]?.endpoint);
    yield* computer.answer(card!, { type: "approve-project", scope: "chat", itself: true });
    yield* computer.server.settle(5);

    const after = yield* evening(started, name, [lead, child]);
    assert.equal(after.cards, 1);
    assert.deepEqual(
      after.approvals.map((p) => [p.chat.id, p.itself]),
      [[lead, true]],
    );

    // Still a question of its own, one card each: another chat, a service, an address.
    const program = { target: shell, args: ["/w/run.py", "--step", "1"] };
    for (const [threadId, connect] of [
      [other, program],
      [lead, { ...program, kind: "service" }],
      [lead, { target: "https://api.openai.com/v1/responses" }],
    ] as const) {
      const asked = yield* after.agent(threadId, "prepare_api_key", { name, connect });
      assert.equal(asked.status, "asked", JSON.stringify(asked));
    }
    assert.deepEqual(yield* after.computer.statuses(other), ["pending"]);
    assert.deepEqual(yield* after.computer.statuses(lead), ["saved", "pending", "pending"]);
    for (const threadId of [other, lead, child])
      assert.notInclude(
        JSON.stringify([
          yield* after.computer.cards(threadId),
          yield* after.computer.heard(threadId),
        ]),
        VALUE,
      );
  }).pipe(Effect.scoped, provideOutside),
);

it.effect("allowing a lead's key answers its subagent's outstanding access and command cards", () =>
  Effect.gen(function* () {
    const { computer, parents, shell, reboot } = yield* startComputer;
    const name = "OPENAI_WORK_KEY";
    yield* computer.keys.save({
      name,
      provider: "OPENAI_API_KEY",
      label: "OpenAI",
      scope: "all",
      threadId: chat,
      expiresAt: null,
      value: Redacted.make(VALUE),
    });
    const lead = ThreadId.make("thread:lead");
    yield* startWork(computer.server, lead, "lead");
    const child = yield* subagentOf(computer.server, lead);
    parents.set(child, lead);
    const agent = yield* agentOf(computer);
    for (const thread of [lead, child, other]) {
      assert.equal((yield* agent(thread, "prepare_api_key", { name })).status, "asked");
    }
    const program = { name, connect: { target: shell, args: ["/w/check.py"] } };
    assert.equal((yield* agent(child, "prepare_api_key", program)).status, "asked");
    const [card] = yield* computer.cards(lead);
    yield* computer.answer(card!, { type: "approve-project", scope: "chat", itself: true });
    yield* computer.server.settle(5);
    // Preparing again already works. The agent waiting for the answer must hear that too.
    assert.match(
      (yield* agent(child, "prepare_api_key", program)).command ?? "",
      itselfLine(name, `${shell} /w/check.py`),
    );
    assert.deepEqual(yield* computer.statuses(child), ["saved", "saved"]);
    assert.deepEqual(yield* computer.statuses(other), ["pending"]);
    const heard = yield* computer.heard(child);
    assert.lengthOf(heard, 2);
    const after = yield* reboot(computer);
    yield* after.server.settle(5);
    assert.deepEqual(yield* after.heard(child), heard);
    assert.deepEqual(yield* after.statuses(other), ["pending"]);
  }).pipe(Effect.scoped, provideOutside),
);

it.effect(
  "a repo approval answers another chat's access request but not its separate program",
  () =>
    Effect.gen(function* () {
      const { computer, shell } = yield* startComputer;
      const fs = yield* FileSystem.FileSystem;
      const git = `${computer.server.workspace}/.git`;
      yield* fs.makeDirectory(`${git}/objects`, { recursive: true });
      yield* fs.makeDirectory(`${git}/refs`);
      yield* fs.writeFileString(`${git}/HEAD`, "ref: refs/heads/example\n");
      const agent = yield* agentOf(computer);
      const name = "OPENAI_WORK_KEY";
      yield* computer.keys.save({
        name,
        provider: "OPENAI_API_KEY",
        label: "OpenAI",
        scope: "all",
        threadId: chat,
        expiresAt: null,
        value: Redacted.make(VALUE),
      });
      for (const thread of [chat, other])
        assert.equal((yield* agent(thread, "prepare_api_key", { name })).status, "asked");
      const command = { name, connect: { target: shell, args: ["/w/check.py"] } };
      assert.equal((yield* agent(other, "prepare_api_key", command)).status, "asked");
      const [card] = yield* computer.cards(chat);
      yield* computer.answer(card!, { type: "approve-project", scope: "repo", itself: true });
      yield* computer.server.settle(5);
      assert.match((yield* agent(other, "prepare_api_key", { name })).command ?? "", SDK_LINE);
      assert.deepEqual(yield* computer.statuses(other), ["saved", "pending"]);
      assert.equal(yield* inEnvironment(computer, other, name), "asks");
    }).pipe(Effect.scoped, provideOutside),
);

it.effect.each(["allow", "settle"] as const)(
  "a chat key replaces a pending request for the shared key of that name (%s)",
  (how) =>
    Effect.gen(function* () {
      const { computer, key } = yield* startComputer;
      const agent = yield* agentOf(computer);
      for (const thread of [chat, other])
        assert.equal((yield* agent(thread, "prepare_api_key", { name: NAME })).status, "asked");
      const [old] = yield* computer.cards(chat);
      assert.equal(old!.apiKey!.access!.keys[0]!.id, key.id);
      const own = yield* computer.keys.save({
        name: NAME,
        label: "Own",
        scope: "chat",
        threadId: chat,
        expiresAt: null,
        value: Redacted.make("local-fixture"),
      });
      if (how === "allow") {
        yield* computer.answer(old!, { type: "approve-project", scope: "chat", itself: true });
      } else {
        yield* computer.requests.manageApiKeys({ action: "update", id: key.id, expiresAt: null });
      }
      yield* computer.server.settle(5);
      assert.deepEqual(yield* computer.statuses(chat), ["cancelled"]);
      assert.include((yield* computer.heard(chat))[0], "Call prepare_api_key again");
      assert.deepEqual(yield* computer.statuses(other), ["pending"]);
      assert.isString((yield* agent(chat, "prepare_api_key", { name: NAME })).command);
      assert.isTrue((yield* computer.keys.list()).every((row) => !row.projectPermissions?.length));
      yield* computer.keys.remove(own.id);
      assert.equal((yield* agent(chat, "prepare_api_key", { name: NAME })).status, "asked");
    }).pipe(Effect.scoped, provideOutside),
);

it.effect("a synced repo approval answers only the requests it covers, once", () =>
  Effect.gen(function* () {
    const { computer, key, shell } = yield* startComputer;
    const fs = yield* FileSystem.FileSystem;
    const git = `${computer.server.workspace}/.git`;
    yield* fs.makeDirectory(`${git}/objects`, { recursive: true });
    yield* fs.makeDirectory(`${git}/refs`);
    yield* fs.writeFileString(`${git}/HEAD`, "ref: refs/heads/example\n");
    const name = "OPENAI_API_KEY";
    yield* computer.keys.manage({
      id: key.id,
      action: "assign",
      previous: null,
      projectKey: { provider: name },
      replaceId: null,
    });
    const agent = yield* agentOf(computer);
    for (const thread of [chat, other])
      assert.equal((yield* agent(thread, "prepare_api_key", { name })).status, "asked");
    const program = { name, connect: { target: shell, args: ["/w/check.py"] } };
    assert.equal((yield* agent(chat, "prepare_api_key", program)).status, "asked");
    yield* linkChat(computer.server, other).pipe(Effect.asVoid);

    const home = yield* fs.makeTempDirectoryScoped();
    const mac = Context.get(
      yield* Layer.build(
        ApiKeyStore.layerForDevice("Mac").pipe(
          Layer.provide(Layer.fresh(ApiKeyVault.layerMemory)),
          Layer.provide(ServerConfig.layerTest(home, home)),
        ),
      ),
      ApiKeyStore.ApiKeyStore,
    );
    const peer = computer.keys.peer!;
    yield* mac.peer!.receive(yield* peer.snapshot);
    const access = (yield* computer.cards(chat))[0]!.apiKey!.access!;
    const repo = { name: "example", root: "/other/example", otherRoot: access.repo!.root };
    yield* mac.projectCommands!.approve(
      chat,
      {
        ...access,
        chat: { ...access.chat, device: "Mac" },
        repo,
      },
      repo,
      true,
    );
    const packet = yield* mac.peer!.snapshot;
    yield* peer.receive(packet);
    yield* peer.receive(packet);
    yield* computer.server.settle(5);
    assert.match((yield* agent(chat, "prepare_api_key", { name })).command ?? "", SDK_LINE);
    assert.deepEqual(yield* computer.statuses(chat), ["saved", "pending"]);
    assert.deepEqual(yield* computer.statuses(other), ["pending"]);
    assert.lengthOf(yield* computer.heard(chat), 1);
  }).pipe(Effect.scoped, provideOutside),
);

it.effect("a program's card for the chat's own key stays while only the address is allowed", () =>
  Effect.gen(function* () {
    const { computer, shell } = yield* startComputer;
    const agent = yield* agentOf(computer);
    const name = "SIDE_KEY";
    yield* computer.keys.save({
      name,
      provider: "OPENAI_API_KEY",
      label: "OpenAI",
      scope: "chat",
      threadId: chat,
      expiresAt: null,
      value: Redacted.make(VALUE),
    });
    const program = { name, connect: { target: shell, args: ["/w/check.py"] } };
    assert.equal((yield* agent(chat, "prepare_api_key", program)).status, "asked");
    // An older app answers: it only promised the provider's address.
    yield* computer.answer((yield* computer.cards(chat))[0]!, {
      type: "approve-project",
      scope: "chat",
    });
    yield* computer.server.settle(5);
    assert.equal((yield* agent(chat, "prepare_api_key", program)).status, "asked");
    // The owner answers something else, in another chat.
    const input = { name: "ELSE_KEY", label: "Else", reason: "Run the sample." };
    assert.equal((yield* agent(other, "request_api_key", input)).status, "asked");
    yield* computer.answer((yield* computer.cards(other))[0]!, {
      type: "save",
      secret: VALUE,
      scope: "chat",
    });
    yield* computer.server.settle(5);
    assert.equal(yield* inEnvironment(computer, chat, name), "asks");
    assert.deepEqual(yield* computer.statuses(chat), ["saved", "pending"]);
  }).pipe(Effect.scoped, provideOutside),
);

it.effect("a repo approval answers a chat of the repo that asked before the key was saved", () =>
  Effect.gen(function* () {
    const { computer } = yield* startComputer;
    const fs = yield* FileSystem.FileSystem;
    const git = `${computer.server.workspace}/.git`;
    yield* fs.makeDirectory(`${git}/objects`, { recursive: true });
    yield* fs.makeDirectory(`${git}/refs`);
    yield* fs.writeFileString(`${git}/HEAD`, "ref: refs/heads/example\n");
    const agent = yield* agentOf(computer);
    const name = "SIDE_KEY";
    const input = { name, provider: "OPENAI_API_KEY", label: "OpenAI", reason: "Run it." };
    assert.equal((yield* agent(other, "request_api_key", input)).status, "asked");
    yield* computer.keys.save({
      name,
      provider: "OPENAI_API_KEY",
      label: "OpenAI",
      scope: "all",
      threadId: chat,
      expiresAt: null,
      value: Redacted.make(VALUE),
    });
    assert.equal((yield* agent(chat, "prepare_api_key", { name })).status, "asked");
    const [card] = yield* computer.cards(chat);
    yield* computer.answer(card!, { type: "approve-project", scope: "repo", itself: true });
    yield* computer.server.settle(5);
    assert.equal((yield* agent(other, "request_api_key", input)).status, "api_key_saved");
    assert.deepEqual(yield* computer.statuses(other), ["saved"]);
    assert.lengthOf(yield* computer.heard(other), 1);
  }).pipe(Effect.scoped, provideOutside),
);

it.effect("allowing a key's address in a chat also answers its earlier request for the key", () =>
  Effect.gen(function* () {
    const { computer } = yield* startComputer;
    const agent = yield* agentOf(computer);
    const name = "OPENAI_API_KEY";
    yield* computer.keys.save({
      name,
      provider: name,
      label: "OpenAI",
      scope: "all",
      threadId: chat,
      expiresAt: null,
      value: Redacted.make(VALUE),
    });
    const address = { name, connect: { target: "https://api.openai.com/v1" } };
    for (const thread of [chat, other])
      assert.equal((yield* agent(thread, "prepare_api_key", { name })).status, "asked");
    assert.equal((yield* agent(chat, "prepare_api_key", address)).status, "asked");
    yield* computer.answer((yield* computer.cards(chat))[1]!, { type: "connect" });
    yield* computer.server.settle(5);
    assert.match((yield* agent(chat, "prepare_api_key", { name })).command ?? "", SDK_LINE);
    assert.deepEqual(yield* computer.statuses(chat), ["saved", "saved"]);
    assert.deepEqual(yield* computer.statuses(other), ["pending"]);
  }).pipe(Effect.scoped, provideOutside),
);

it.effect("an approval without its value after a restart cannot answer a waiting card", () =>
  Effect.gen(function* () {
    const { computer, reboot, vault, key } = yield* startComputer;
    const agent = yield* agentOf(computer);
    assert.equal((yield* agent(chat, "prepare_api_key", { name: NAME })).status, "asked");
    const [card] = yield* computer.cards(chat);
    // The server ended between recording the decision and telling the agent. Only the ledger survived.
    yield* computer.keys.projectCommands!.approve(chat, card!.apiKey!.access!);
    yield* vault.remove(key.id);
    const after = yield* reboot(computer);
    yield* after.server.settle(5);
    assert.deepEqual(yield* after.statuses(chat), ["pending"]);
    assert.deepEqual(yield* after.heard(chat), []);
    yield* vault.set(key.id, Redacted.make(VALUE));
    const restored = yield* reboot(after);
    yield* restored.server.settle(5);
    assert.deepEqual(yield* restored.statuses(chat), ["saved"]);
    assert.lengthOf(yield* restored.heard(chat), 1);
  }).pipe(Effect.scoped, provideOutside),
);

it.effect("a key pasted in the lead answers a subagent that asked before the key existed", () =>
  Effect.gen(function* () {
    const { computer, parents, reboot } = yield* startComputer;
    const lead = ThreadId.make("thread:lead");
    yield* startWork(computer.server, lead, "lead");
    const child = yield* subagentOf(computer.server, lead);
    parents.set(child, lead);
    const agent = yield* agentOf(computer);
    const input = {
      name: "SIDE_KEY",
      provider: "OPENAI_API_KEY",
      label: "OpenAI key",
      reason: "Run the sample.",
    };
    for (const thread of [lead, child, other])
      assert.equal((yield* agent(thread, "request_api_key", input)).status, "asked");
    assert.equal(
      (yield* agent(child, "request_api_key", { ...input, provider: "OPENROUTER_API_KEY" })).status,
      "asked",
    );
    const [card] = yield* computer.cards(lead);
    yield* computer.answer(card!, { type: "save", secret: VALUE, scope: "all", itself: true });
    yield* computer.server.settle(5);
    assert.equal((yield* agent(child, "request_api_key", input)).status, "api_key_saved");
    assert.deepEqual(yield* computer.statuses(child), ["saved", "pending"]);
    assert.deepEqual(yield* computer.statuses(other), ["pending"]);
    const after = yield* reboot(computer);
    yield* after.server.settle(5);
    assert.lengthOf(yield* after.heard(child), 1);
    assert.deepEqual(yield* after.statuses(other), ["pending"]);
  }).pipe(Effect.scoped, provideOutside),
);

it.effect("an evening with a key pasted on the chat's card: no card after the paste", () =>
  Effect.gen(function* () {
    const started = yield* startComputer;
    const lead = ThreadId.make("thread:lead");
    yield* startWork(started.computer.server, lead, "lead");
    const child = yield* subagentOf(started.computer.server, lead);
    let computer = started.computer;
    for (const [scope, name] of [
      ["chat", "OPENAI_SIDE_KEY"],
      ["all", "OPENAI_TEAM_KEY"],
    ] as const) {
      const agent = yield* agentOf(computer);
      const asked = yield* agent(lead, "request_api_key", {
        name,
        provider: "OPENAI_API_KEY",
        label: "OpenAI key",
        reason: "Runs the evening's evals.",
      });
      assert.equal(asked.status, "asked", JSON.stringify(asked));
      const before = (yield* computer.cards(lead)).length;
      const card = (yield* computer.cards(lead)).at(-1)!;
      assert.isTrue(card.apiKey?.itself);
      yield* computer.answer(card, { type: "save", secret: VALUE, scope, itself: true });
      yield* computer.server.settle(5);
      // "This chat only" is the chat and its own subagents.
      const after = yield* evening({ ...started, computer }, name, [lead, child]);
      computer = after.computer;
      assert.equal((yield* computer.cards(lead)).length, before);
      assert.deepEqual(
        after.approvals.map((p) => [p.chat.id, p.itself]),
        [[lead, true]],
      );
      const listed = (threadId: ThreadId) =>
        after
          .agent(threadId, "list_api_keys")
          .pipe(Effect.map(({ keys }) => keys?.some((key) => key.name === name)));
      assert.isTrue(yield* listed(child));
      assert.match(
        (yield* after.agent(child, "prepare_api_key", { name })).command ?? "",
        SDK_LINE,
      );
      // A chat beside it finds a key for all chats, and never this chat's own.
      assert.equal(yield* listed(other), scope === "all");
      if (scope === "chat")
        assert.include(
          (yield* after.agent(other, "prepare_api_key", { name })).error ?? "",
          "request_api_key",
        );
    }
    assert.deepEqual(yield* computer.statuses(lead), ["saved", "saved"]);
    assert.deepEqual(yield* computer.statuses(child), []);
    assert.notInclude(
      JSON.stringify([yield* computer.cards(lead), yield* computer.heard(lead)]),
      VALUE,
    );
  }).pipe(Effect.scoped, provideOutside),
);

it.effect(
  "a yes from before, or from an app that did not say it, is asked once more on a program's card",
  () =>
    Effect.gen(function* () {
      const started = yield* startComputer;
      const { computer, shell } = started;
      const name = "OPENAI_WORK_KEY";
      const key = yield* computer.keys.save({
        name,
        provider: "OPENAI_API_KEY",
        label: "OpenAI",
        scope: "all",
        threadId: chat,
        expiresAt: null,
        value: Redacted.make(VALUE),
      });
      const agent = yield* agentOf(computer);
      const approvals = Effect.gen(function* () {
        const row = (yield* computer.keys.list()).find((item) => item.id === key.id);
        return (row?.projectPermissions ?? []).map((p) => [p.chat.id, p.itself]);
      });
      const run = (step: string) =>
        agent(chat, "prepare_api_key", {
          name,
          connect: { target: shell, args: ["/w/run.py", "--step", step] },
        });
      // An access card from before this change, still open: whatever answers it, it promised
      // the address only.
      const caller = yield* keyScopeOf(computer).caller({ thread: { threadId: other } } as never);
      const { access: narrow } = yield* computer.keys.projectCommands!.request(
        caller,
        [name],
        false,
      );
      const { runs } = yield* computer.server.projections.getThreadRecords(other, ["runs"]);
      const old = secretCardId(other, "from-before", true);
      yield* computer.server.threads.dispatch({
        type: "secret_request.record",
        commandId: CommandId.make(`ask:${old}`),
        threadId: other,
        runId: runs.at(-1)!.id,
        nodeId: runs.at(-1)!.rootNodeId!,
        turnItemId: old,
        label: "Key access · OpenAI",
        reason: "Use saved keys in commands.",
        apiKey: { name, access: narrow! },
        secretStatus: "pending",
      });
      const [stale] = yield* computer.cards(other);
      yield* computer.answer(stale!, { type: "approve-project", scope: "chat", itself: true });
      assert.deepEqual(yield* approvals, [[other, undefined]]);
      yield* computer.requests.manageApiKeys({
        action: "revoke-project",
        approvalId: (yield* computer.keys.list()).find((r) => r.id === key.id)!
          .projectPermissions![0]!.id,
      });

      // The access card answered by an app from before: it showed the address only.
      yield* agent(chat, "prepare_api_key", { name });
      const [access] = yield* computer.cards(chat);
      assert.isTrue(access?.apiKey?.itself);
      yield* computer.answer(access!, { type: "approve-project", scope: "chat" });
      yield* computer.server.settle(5);
      assert.deepEqual(yield* approvals, [[chat, undefined]]);
      assert.match((yield* agent(chat, "prepare_api_key", { name })).command ?? "", SDK_LINE);

      // The program asks on its own card, which says that commands of the chat get the key.
      assert.equal((yield* run("1")).status, "asked");
      const one = (yield* computer.cards(chat)).at(-1)!;
      assert.isTrue(one.apiKey?.connect?.forChat);
      // That app again: the program gets the key, the chat's other commands still ask.
      yield* computer.answer(one, { type: "connect" });
      yield* computer.server.settle(5);
      assert.deepEqual(yield* approvals, [[chat, undefined]]);
      assert.equal((yield* run("2")).status, "asked");
      // An app that showed the sentence: the chat's approval gets the mark, and stays one.
      const two = (yield* computer.cards(chat)).at(-1)!;
      yield* computer.answer(two, { type: "connect", itself: true });
      yield* computer.server.settle(5);
      assert.deepEqual(yield* approvals, [[chat, true]]);
      assert.match(
        (yield* run("3")).command ?? "",
        itselfLine(name, `${shell} /w/run.py --step 3`),
      );
      assert.lengthOf(yield* computer.cards(chat), 3);

      // Disconnecting a program ends that program's key, not the chat's.
      for (const connection of (yield* computer.keys.list())[1]?.connections ?? [])
        yield* computer.requests.manageApiKeys({ action: "disconnect", id: key.id, connection });
      assert.isUndefined((yield* computer.keys.list()).find((r) => r.id === key.id)?.connections);
      assert.deepEqual(yield* inEnvironment(computer, chat, name), [name]);
      // Revoke under Key approvals ends the chat's.
      const [approval] = (yield* computer.keys.list()).find(
        (r) => r.id === key.id,
      )!.projectPermissions!;
      yield* computer.requests.manageApiKeys({
        action: "revoke-project",
        approvalId: approval!.id,
      });
      assert.equal(yield* inEnvironment(computer, chat, name), "asks");
      assert.equal((yield* agent(chat, "prepare_api_key", { name })).status, "asked");

      // A key pasted with "This chat only" in an app from before: its card said "sent only to"
      // the provider. A program was refused outright; now it asks once, on the chat's access card.
      const own = "OPENAI_SIDE_KEY";
      yield* agent(other, "request_api_key", {
        name: own,
        provider: "OPENAI_API_KEY",
        label: "OpenAI key",
        reason: "Runs the evals.",
      });
      yield* computer.answer((yield* computer.cards(other)).at(-1)!, {
        type: "save",
        secret: VALUE,
        scope: "chat",
      });
      yield* computer.server.settle(5);
      const program = { name: own, connect: { target: shell, args: ["/w/run.py"] } };
      assert.match((yield* agent(other, "prepare_api_key", { name: own })).command ?? "", SDK_LINE);
      assert.equal((yield* agent(other, "prepare_api_key", program)).status, "asked");
      const again = (yield* computer.cards(other)).at(-1)!;
      assert.isTrue(again.apiKey?.itself);
      assert.deepEqual(
        again.apiKey?.access?.keys.map((k) => k.name),
        [own],
      );
      yield* computer.answer(again, { type: "approve-project", scope: "chat", itself: true });
      yield* computer.server.settle(5);
      assert.match(
        (yield* agent(other, "prepare_api_key", program)).command ?? "",
        itselfLine(own, `${shell} /w/run.py`),
      );
      assert.lengthOf(yield* computer.cards(other), 3);
    }).pipe(Effect.scoped, provideOutside),
);

it.effect("a program's card marks the chat that asked through either door, and nobody else", () =>
  Effect.gen(function* () {
    const started = yield* startComputer;
    const { shell, reboot } = started;
    let computer = started.computer;
    const restart = Effect.gen(function* () {
      computer = yield* reboot(computer);
      yield* computer.server.settle(5);
    });
    const name = "OPENAI_WORK_KEY";
    const key = yield* computer.keys.save({
      name,
      provider: "OPENAI_API_KEY",
      label: "OpenAI",
      scope: "all",
      threadId: chat,
      expiresAt: null,
      value: Redacted.make(VALUE),
    });
    const [lead, second] = [ThreadId.make("thread:lead"), ThreadId.make("thread:lead-too")];
    yield* startWork(computer.server, lead, "lead");
    yield* startWork(computer.server, second, "lead-too");
    const child = yield* subagentOf(computer.server, lead);
    const own = yield* subagentOf(computer.server, second);
    /** The chats whose commands get the key itself without a question. */
    const covered = Effect.gen(function* () {
      const chats: ThreadId[] = [];
      for (const threadId of [chat, other, lead, child, second, own])
        if ((yield* inEnvironment(computer, threadId, name)) !== "asks") chats.push(threadId);
      return chats;
    });
    const approvals = Effect.gen(function* () {
      const row = (yield* computer.keys.list()).find((item) => item.id === key.id);
      return (row?.projectPermissions ?? []).map((p) => [p.chat.id, p.itself]);
    });

    const args = ["/w/run.py", "--step", "1"];
    const first = yield* askFor(computer, key.id, { target: shell }, args, lead);
    assert.isTrue(first.card.apiKey?.connect?.forChat);
    assert.deepEqual(yield* computer.proposals, [
      { connection: first.connection, args, forChat: true, threadId: lead },
    ]);
    yield* askFor(computer, key.id, { target: shell }, args, other);
    assert.deepEqual(yield* covered, []);

    // The chat's card. The same request in another chat ends with it and brings that chat nothing.
    yield* restart;
    yield* computer.answer(first.card, { type: "connect", itself: true });
    yield* computer.server.settle(5);
    yield* restart;
    assert.deepEqual(yield* computer.statuses(other), ["saved"]);
    assert.deepEqual(yield* covered, [lead, child]);
    assert.deepEqual(yield* approvals, [[lead, true]]);
    // The agent hears what it heard before.
    const heard = yield* computer.heard(lead);
    assert.lengthOf(heard, 1);
    assert.match(heard[0]!, /^Allowed: run\.py may use your OpenAI key\. Run: \S+ secret exec /);

    // Settings, for a subagent that asked in its own chat: its lead gains nothing. Settings that
    // did not show the sentence connects the program and marks nothing.
    const train = yield* askFor(computer, key.id, { target: shell }, ["/w2/train.py"], own);
    const quiet = yield* askFor(computer, key.id, { target: shell }, ["/w2/quiet.py"], second);
    yield* restart;
    for (const [{ connection }, forChat] of [
      [train, true],
      [quiet, undefined],
    ] as const)
      yield* computer.requests.manageApiKeys({
        action: "connect",
        id: key.id,
        connection,
        ...(forChat ? { forChat } : {}),
      });
    yield* computer.server.settle(5);
    yield* restart;
    assert.deepEqual(yield* computer.statuses(second), ["saved"]);
    assert.deepEqual(yield* covered, [lead, child, own]);

    // Still a question of its own: a service, a card from before this change, and "Not now".
    const service = yield* askFor(computer, key.id, { target: shell, kind: "service" }, [], other);
    assert.isUndefined(service.card.apiKey?.connect?.forChat);
    const before = yield* askFor(computer, key.id, { target: shell }, ["/w/old.py"], other, false);
    for (const { card } of [service, before])
      yield* computer.answer(card, { type: "connect", itself: true });
    const refused = yield* askFor(computer, key.id, { target: shell }, ["/w/no.py"]);
    yield* computer.answer(refused.card, { type: "decline" });
    yield* computer.server.settle(5);
    assert.deepEqual(yield* computer.statuses(other), ["saved", "saved", "saved"]);
    assert.deepEqual(yield* computer.statuses(chat), ["declined"]);
    assert.notMatch((yield* computer.heard(chat)).join(), /argument|again/);
    assert.deepEqual(yield* covered, [lead, child, own]);
    assert.deepEqual(yield* approvals, [
      [lead, true],
      [own, true],
    ]);

    // Linking the lead also closes access for its subagent.
    const unlink = yield* linkChat(computer.server, second);
    assert.deepEqual(yield* covered, [lead, child]);
    yield* unlink;
    assert.deepEqual(yield* covered, [lead, child, own]);
    // A new value from the same provider brings no question back.
    yield* computer.keys.save({
      name,
      provider: "OPENAI_API_KEY",
      label: "OpenAI",
      scope: "all",
      threadId: null,
      expectedId: key.id,
      expiresAt: null,
      value: Redacted.make("fixture-private-two"),
    });
    yield* restart;
    assert.deepEqual(yield* covered, [lead, child, own]);
    const rotated = (yield* computer.keys.list()).find((item) => item.name === name)!;
    assert.deepEqual(
      rotated.projectPermissions?.map((p) => [p.chat.id, p.itself]),
      [
        [lead, true],
        [own, true],
      ],
    );
    // Another address for the key ends every approval of it, as it always did. The chat that
    // asked to send there keeps the address.
    const address = yield* askFor(
      computer,
      rotated.id,
      { target: "https://api.openai.com/v1/responses" },
      [],
      lead,
    );
    yield* computer.answer(address.card, { type: "connect", itself: true });
    yield* computer.server.settle(5);
    assert.deepEqual(
      (yield* computer.keys.list())
        .find((item) => item.name === name)
        ?.projectPermissions?.map((p) => [p.chat.id, p.itself]),
      [[lead, undefined]],
    );
    assert.deepEqual(yield* covered, []);
    yield* computer.keys.remove(rotated.id);
    assert.deepEqual(yield* covered, []);
    for (const threadId of [chat, other, lead, child, second, own])
      assert.notInclude(
        JSON.stringify([yield* computer.cards(threadId), yield* computer.heard(threadId)]),
        VALUE,
      );
  }).pipe(Effect.scoped, provideOutside),
);

it.effect("a request survives a restart, and Allow gives the key to exactly what it shows", () =>
  Effect.gen(function* () {
    const { computer, key, shell, reboot } = yield* startComputer;
    const args = ["/srv/run probe.py", "--n", "3"];
    const { card, connection } = yield* askFor(computer, key.id, { target: shell }, args);
    assert.equal(card.label, "Let run probe.py use your Parallel key?");
    assert.deepEqual(yield* computer.proposals, [{ connection, args, threadId: chat }]);

    const after = yield* reboot(computer);
    yield* after.server.settle(5);
    assert.deepEqual(yield* after.statuses(chat), ["pending"]);
    assert.deepEqual(yield* after.proposals, [{ connection, args, threadId: chat }]);

    // A connection that is not the owner's changes nothing, and neither does a pasted value.
    const refused = yield* after.answer(card, { type: "connect" }, false).pipe(Effect.flip);
    assert.equal(refused.reason, "settings_write_required");
    for (const answer of [
      { type: "save", secret: "pasted by an older app" },
      { type: "use-saved", keyId: key.id },
      { type: "approve-project", scope: "chat" },
    ] as const)
      assert.equal(
        (yield* after.answer(card, answer).pipe(Effect.flip)).reason,
        "settings_write_required",
      );
    assert.deepEqual(yield* after.statuses(chat), ["pending"]);
    assert.isUndefined((yield* after.keys.list())[0]?.connections);

    yield* after.answer(card, { type: "connect" });
    yield* after.server.settle(5);
    assert.deepEqual(yield* after.statuses(chat), ["saved"]);
    assert.deepEqual((yield* after.keys.list())[0]?.connections, [connection]);
    assert.deepEqual(yield* after.proposals, []);
    const heard = yield* after.heard(chat);
    assert.lengthOf(heard, 1);
    assert.include(heard[0], "Allowed: run probe.py may use your Parallel key. Run: ");
    assert.include(
      heard[0],
      `secret exec --kind command --tool run-probe.py -- ${shell} '/srv/run probe.py' --n 3`,
    );
    assert.equal(
      (yield* after.answer(card, { type: "connect" }).pipe(Effect.flip)).reason,
      "already_answered",
    );
    assert.notInclude(JSON.stringify([yield* after.cards(chat), heard]), VALUE);
  }).pipe(Effect.scoped, provideOutside),
);

it.effect("Settings and the card are one decision, whichever comes first", () =>
  Effect.gen(function* () {
    const { computer, key, shell } = yield* startComputer;
    const { requests, statuses, heard, proposals, answer, server } = computer;
    const link = yield* Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = `${yield* fs.realPath(yield* fs.makeTempDirectoryScoped())}/python`;
      yield* fs.symlink(shell, path);
      return path;
    });

    // "Not now" on the card, then Dismiss in Settings.
    const first = yield* askFor(computer, key.id, { target: shell }, ["one"]);
    yield* answer(first.card, { type: "decline" });
    const second = yield* askFor(computer, key.id, { target: shell }, ["two"]);
    yield* requests.manageApiKeys({
      action: "dismiss",
      id: key.id,
      connection: second.connection,
    });
    assert.deepEqual(yield* statuses(chat), ["declined", "declined"]);

    // Connect in Settings of an app that does not know where a link leads and leaves it out.
    const third = yield* askFor(computer, key.id, { target: link }, ["three"]);
    assert.equal(third.connection.resolved, shell);
    const { resolved: _, ...fromOlderApp } = third.connection;
    const [row] = yield* requests.manageApiKeys({
      action: "connect",
      id: key.id,
      connection: fromOlderApp,
    });
    assert.deepEqual(row?.connections, [third.connection]);
    assert.isUndefined(row?.proposals);
    assert.deepEqual(yield* statuses(chat), ["declined", "declined", "saved"]);
    assert.deepEqual(yield* proposals, []);

    yield* server.settle(5);
    const [one, two, three] = yield* heard(chat);
    const program = shell.slice(shell.lastIndexOf("/") + 1);
    assert.equal(one, `The user answered "Not now" to "Let ${program} use your Parallel key?"`);
    assert.equal(two, one);
    assert.include(three, ` -- ${link} three`);
  }).pipe(Effect.scoped, provideOutside),
);

it.effect("Allow in Settings answers the request it shows, never another one", () =>
  Effect.gen(function* () {
    const { computer, key, shell } = yield* startComputer;
    const { requests, statuses, keys, server } = computer;
    const connected = () => Effect.map(keys.list(), (rows) => rows[0]?.connections ?? []);
    const shown = yield* askFor(computer, key.id, { target: shell }, ["/w/run.py", "--old"]);
    const second = yield* askFor(computer, key.id, { target: shell, tool: "second" }, ["two"]);
    const elsewhere = yield* askFor(computer, key.id, { target: shell }, ["/w2/run.py"], other);
    // The chat changes its command while Settings still shows the first one.
    const newer = yield* askFor(computer, key.id, { target: shell }, ["/w/run.py", "--new"]);
    assert.isTrue(replacesConnect(newer.card.apiKey, shown.card.apiKey));
    yield* server.threads.dispatch({
      type: "secret_request.record",
      commandId: CommandId.make(`secret-request:${shown.card.id}:replaced`),
      threadId: chat,
      runId: shown.card.runId!,
      nodeId: shown.card.nodeId!,
      turnItemId: shown.card.id,
      label: shown.card.label,
      reason: shown.card.reason,
      apiKey: shown.card.apiKey!,
      secretStatus: "cancelled",
    });
    const press = (action: "connect" | "dismiss", connection: ApiKeyConnection) =>
      requests.manageApiKeys({ action, id: key.id, connection });

    // What the owner read is what gets the key. The newer command still waits for its own answer.
    yield* press("connect", shown.connection);
    assert.deepEqual(yield* connected(), [shown.connection]);
    assert.deepEqual(yield* statuses(chat), ["cancelled", "pending", "pending"]);
    assert.deepEqual(yield* statuses(other), ["pending"]);

    yield* press("dismiss", second.connection);
    assert.deepEqual(yield* statuses(chat), ["cancelled", "declined", "pending"]);
    yield* press("connect", elsewhere.connection);
    assert.deepEqual(yield* statuses(other), ["saved"]);
    assert.deepEqual(yield* statuses(chat), ["cancelled", "declined", "pending"]);
    assert.sameDeepMembers([...(yield* connected())], [shown.connection, elsewhere.connection]);
  }).pipe(Effect.scoped, provideOutside),
);

it.effect(
  "one Allow answers every chat that asks for the same program, an address only its own",
  () =>
    Effect.gen(function* () {
      const { computer, key, shell } = yield* startComputer;
      const { requests, statuses, answer, keys } = computer;
      const { card } = yield* askFor(computer, key.id, { target: shell }, ["same"]);
      yield* askFor(computer, key.id, { target: shell }, ["same"], other);
      assert.lengthOf(yield* computer.proposals, 1);
      yield* answer(card, { type: "connect" });
      assert.deepEqual([yield* statuses(chat), yield* statuses(other)], [["saved"], ["saved"]]);

      const target = "https://api.example.invalid/v1";
      const address = yield* askFor(computer, key.id, { target });
      assert.equal(
        address.card.label,
        "Let this chat send your Parallel key to api.example.invalid?",
      );
      assert.equal(address.card.reason, `${target}, from Remote`);
      yield* askFor(computer, key.id, { target }, [], other);
      yield* answer(address.card, { type: "connect" });
      assert.equal((yield* statuses(chat)).at(-1), "saved");
      assert.equal((yield* statuses(other)).at(-1), "pending");
      const allowedChats = () =>
        Effect.map(keys.list(), (rows) =>
          rows[0]!.projectPermissions?.map((permission) => permission.chat.id),
        );
      assert.deepEqual(yield* allowedChats(), [chat]);
      // Settings shows the other chat's request until the owner decides it there.
      const [left] = yield* computer.proposals;
      assert.equal(left?.threadId, other);
      yield* requests.manageApiKeys({
        action: "connect",
        id: key.id,
        connection: left!.connection,
      });
      assert.equal((yield* statuses(other)).at(-1), "saved");
      assert.sameMembers([...(yield* allowedChats())!], [chat, other]);
    }).pipe(Effect.scoped, provideOutside),
);

it.effect(
  "a restart after allowing an address finishes only the card covered by that approval",
  () =>
    Effect.gen(function* () {
      const { computer, key, reboot } = yield* startComputer;
      const target = "https://api.example.invalid/v1";
      const { connection } = yield* askFor(computer, key.id, { target });
      yield* askFor(computer, key.id, { target }, [], other);
      // The owner answered in one chat. Its approval made it to disk just before the server ended.
      yield* computer.keys.allowConnection({
        id: key.id,
        connection,
        thread: { id: chat, title: "Chat" },
      });
      const after = yield* reboot(computer);
      yield* after.server.settle(5);
      const agent = yield* agentOf(after);
      assert.match((yield* agent(chat, "prepare_api_key", { name: NAME })).command ?? "", SDK_LINE);
      assert.deepEqual(yield* after.statuses(other), ["pending"]);
      assert.deepEqual(yield* after.statuses(chat), ["saved"]);
      assert.lengthOf(yield* after.heard(chat), 1);
      assert.deepEqual(yield* after.heard(other), []);
      const again = yield* reboot(after);
      yield* again.server.settle(5);
      assert.lengthOf(yield* again.heard(chat), 1);
      assert.deepEqual(yield* again.statuses(other), ["pending"]);
    }).pipe(Effect.scoped, provideOutside),
);

it.effect("chats that run a script of the same name each keep their key", () =>
  Effect.gen(function* () {
    const { computer, key, shell } = yield* startComputer;
    const { statuses, heard, answer, keys, server } = computer;
    const third = ThreadId.make("thread:asks-third");
    yield* startWork(server, third);
    // Two worktrees: the same file name, another file. Both cards are open before either answer.
    const one = yield* askFor(computer, key.id, { target: shell }, ["/wt1/run_probe.py"]);
    const two = yield* askFor(computer, key.id, { target: shell }, ["/wt2/run_probe.py"], other);
    assert.deepEqual(
      [one.connection.tool, two.connection.tool],
      ["run_probe.py", "run_probe.py-2"],
    );
    yield* answer(one.card, { type: "connect" });
    yield* answer(two.card, { type: "connect" });
    yield* server.settle(5);
    const connected = () => Effect.map(keys.list(), (rows) => rows[0]?.connections ?? []);
    assert.sameDeepMembers([...(yield* connected())], [one.connection, two.connection]);
    assert.include((yield* heard(chat))[0], `--tool run_probe.py -- ${shell} /wt1/run_probe.py`);
    assert.include((yield* heard(other))[0], `--tool run_probe.py-2 -- ${shell} /wt2/run_probe.py`);

    // A third worktree, asked for while both are connected, and the first one's command again.
    const three = yield* askFor(computer, key.id, { target: shell }, ["/wt3/run_probe.py"], third);
    assert.equal(three.connection.tool, "run_probe.py-3");
    assert.notInclude(three.card.reason, "Replaces");
    const same = yield* askFor(computer, key.id, { target: shell }, ["/wt2/run_probe.py"], third);
    assert.deepEqual(same.connection, two.connection);

    // The chat that changes its own command replaces it, and its card says so.
    const changed = yield* askFor(computer, key.id, { target: shell }, ["/wt1/run_probe.py", "-v"]);
    assert.equal(changed.connection.tool, "run_probe.py");
    assert.include(changed.card.reason, "Replaces the command you allowed before.");
    yield* answer(changed.card, { type: "connect" });
    assert.sameDeepMembers([...(yield* connected())], [changed.connection, two.connection]);
    assert.deepEqual(yield* statuses(other), ["saved"]);

    // A name the agent chose itself is taken as given.
    const named = yield* askFor(
      computer,
      key.id,
      { target: shell, tool: "run_probe.py-2" },
      ["/wt4/run_probe.py"],
      third,
    );
    assert.equal(named.connection.tool, "run_probe.py-2");
    assert.include(named.card.reason, "Replaces the command you allowed before.");
  }).pipe(Effect.scoped, provideOutside),
);

it.effect("a chat linked since it asked is answered by nobody, and is never told the command", () =>
  Effect.gen(function* () {
    const { computer, key, shell } = yield* startComputer;
    const { requests, statuses, heard, answer, keys, server } = computer;
    const linked = yield* askFor(computer, key.id, { target: shell }, ["same"], other);
    yield* linkChat(server, other).pipe(Effect.asVoid);
    const refuse = (connection: ApiKeyConnection) =>
      requests.manageApiKeys({ action: "connect", id: key.id, connection }).pipe(Effect.flip);
    // Nobody else asks for it: Settings says why nothing happened, and the card stays.
    assert.include((yield* refuse(linked.connection)).message, "Its request stays open.");
    assert.equal(
      (yield* answer(linked.card, { type: "connect" }, false).pipe(Effect.flip)).reason,
      "settings_write_required",
    );
    assert.isUndefined((yield* keys.list())[0]?.connections);

    // The owner's own chat asks for the same program: Allow in Settings answers that one.
    yield* askFor(computer, key.id, { target: shell }, ["same"]);
    yield* requests.manageApiKeys({ action: "connect", id: key.id, connection: linked.connection });
    yield* server.settle(5);
    assert.deepEqual((yield* keys.list())[0]?.connections, [linked.connection]);
    assert.include((yield* heard(chat))[0], ` -- ${shell} same`);
    // The program has the key now, so the linked chat's card closes too. Its agent hears that
    // much, once, and not the command.
    assert.deepEqual([yield* statuses(chat), yield* statuses(other)], [["saved"], ["saved"]]);
    yield* TestClock.adjust("1 hour");
    yield* server.settle(5);
    const program = shell.slice(shell.lastIndexOf("/") + 1);
    assert.deepEqual(yield* heard(other), [
      `Allowed: ${program} may use your Parallel key. Call prepare_api_key again for the command.`,
    ]);
  }).pipe(Effect.scoped, provideOutside),
);

it.effect("a request ends after a day without waking the agent", () =>
  Effect.gen(function* () {
    const { computer, key, shell } = yield* startComputer;
    const late = yield* askFor(computer, key.id, { target: shell }, ["late"]);
    yield* askFor(computer, key.id, { target: shell }, ["later"], other);
    // Allowed after its day, just as the hourly check closes it: either may come first.
    yield* TestClock.setTime((yield* Clock.currentTimeMillis) + 86_400_000);
    assert.deepEqual(yield* computer.proposals, []);
    const error = yield* computer.answer(late.card, { type: "connect" }).pipe(Effect.flip);
    assert.include(["proposal_ended", "already_answered"], error.reason);
    assert.deepEqual(yield* computer.statuses(chat), ["cancelled"]);
    yield* TestClock.adjust("1 hour");
    yield* computer.server.settle(5);
    assert.deepEqual(yield* computer.statuses(other), ["cancelled"]);
    assert.isUndefined((yield* computer.keys.list())[0]?.connections);
    assert.deepEqual([yield* computer.heard(chat), yield* computer.heard(other)], [[], []]);
  }).pipe(Effect.scoped, provideOutside),
);

it.effect("what happened to a key meanwhile closes its requests and tells the agent", () =>
  Effect.gen(function* () {
    const { computer, key, shell, reboot } = yield* startComputer;
    const { requests, statuses } = computer;
    yield* askFor(computer, key.id, { target: shell }, ["one"]);
    yield* requests.manageApiKeys({
      action: "save",
      name: NAME,
      replaceId: key.id,
      secret: Redacted.make(VALUE),
    });
    assert.deepEqual(yield* statuses(chat), ["cancelled"]);
    const [rotated] = yield* computer.keys.list();
    const { connection } = yield* askFor(computer, rotated!.id, { target: shell }, ["two"]);

    // The server ended after the key was connected and before the card said so.
    yield* computer.keys.allowConnection({
      id: rotated!.id,
      connection,
      thread: { id: chat, title: "Chat" },
    });
    const after = yield* reboot(computer);
    yield* after.server.settle(5);
    assert.deepEqual(yield* after.statuses(chat), ["cancelled", "saved"]);
    const [changed, allowed] = yield* after.heard(chat);
    assert.include(changed, "was changed or removed before the user answered");
    assert.include(allowed, "Run: ");

    // Two requests of one chat for a key that goes: the agent hears it once.
    yield* askFor(after, rotated!.id, { target: shell }, ["three"]);
    yield* askFor(after, rotated!.id, { target: shell, tool: "four" }, ["four"]);
    yield* after.requests.manageApiKeys({ action: "delete", id: rotated!.id });
    yield* after.server.settle(5);
    assert.deepEqual((yield* after.statuses(chat)).slice(-2), ["cancelled", "cancelled"]);
    assert.lengthOf(yield* after.heard(chat), 3);
  }).pipe(Effect.scoped, provideOutside),
);

it("fills in what follows from the target, and never what a key may do", () => {
  const complete = (target: string, args: string[] = [], given: Partial<ApiKeyConnection> = {}) =>
    completeConnection({ ...given, target }, args, NAME, "Mac");
  assert.deepEqual(complete("/w/.venv/bin/python", ["/w/run_probe.py", "a"]), {
    target: "/w/.venv/bin/python",
    device: "Mac",
    kind: "command",
    tool: "run_probe.py",
    variable: NAME,
    delivery: "env",
  });
  // An option before the script can run something else, so the program is what gets named.
  assert.equal(complete("/usr/bin/python3", ["-c", "x.py"]).tool, "python3");
  assert.equal(complete("/opt/-odd name").tool, "odd-name");
  assert.deepEqual(complete("https://api.example.invalid", [], { tool: "x", delivery: "file" }), {
    target: "https://api.example.invalid",
    device: "Mac",
    kind: "api",
    tool: "api",
    variable: "API_KEY",
    delivery: "env",
  });
  assert.equal(complete("/bin/tool", [], { kind: "service", device: "Remote" }).device, "Remote");
});

it("the question shows what a file name hides, and what a link leads to", () => {
  const key = {
    id: "key",
    name: NAME,
    label: "Parallel",
    scope: "all" as const,
    threadId: null,
    createdAt: 0,
    expiresAt: null,
  };
  /** The card as the chat shows it. */
  const asked = (target: string, args: string[], resolved?: string) => {
    const connection = {
      ...completeConnection({ target }, args, NAME, "Remote"),
      ...(resolved === undefined ? {} : { resolved }),
      argsDigest: "0".repeat(64),
    };
    const { label, reason } = connectCard(key, { connection, args }, 0);
    return [cardText(label, 160), cardText(reason, 500)];
  };
  // Another file than run_probe.py, though a card would print both alike.
  assert.deepEqual(asked("/usr/bin/python3", ["/w/run_\u200bprobe.py"]), [
    "Let run_\\u{200b}probe.py use your Parallel key?",
    "python3 run_\\u{200b}probe.py, on Remote",
  ]);
  assert.deepEqual(asked("/usr/bin/python3", ["/w/run_\u202eyp.eborp"]), [
    "Let run_\\u{202e}yp.eborp use your Parallel key?",
    "python3 run_\\u{202e}yp.eborp, on Remote",
  ]);
  assert.deepEqual(asked("/w/bin/too\u00a0l", ["a"]), [
    "Let too\\u{a0}l use your Parallel key?",
    "too\\u{a0}l with 1 argument, on Remote",
  ]);
  assert.deepEqual(asked("/usr/bin/python3", ["/w/my probe.py"]), [
    "Let my probe.py use your Parallel key?",
    "python3 my probe.py, on Remote",
  ]);
  // A link named like an interpreter that leads to another program: that one gets the key.
  assert.deepEqual(asked("/w/bin/python", ["/w/run_probe.py"], "/usr/bin/env"), [
    "Let python use your Parallel key?",
    "python with 1 argument, on Remote",
  ]);
  assert.deepEqual(asked("/w/.venv/bin/python", ["/w/run_probe.py"], "/usr/bin/python3.13"), [
    "Let run_probe.py use your Parallel key?",
    "python run_probe.py, on Remote",
  ]);
});

it("one chat has one card per program and variable", () => {
  const key = {
    id: "key",
    name: NAME,
    label: "Parallel",
    scope: "all" as const,
    threadId: null,
    createdAt: 0,
    expiresAt: null,
  };
  const card = (args: string[], given: Partial<ApiKeyConnection> = {}, now = 0) =>
    connectCard(
      key,
      {
        connection: {
          ...completeConnection({ target: "/bin/tool", ...given }, args, NAME, "Remote"),
          argsDigest: args.join().padEnd(64, "0"),
        },
        args,
      },
      now,
    );
  const asked = card(["a"]);
  assert.equal(asked.reason, "tool with 1 argument, on Remote");
  // What the owner allowed under the same name before ends, and the card says so.
  const again = { ...key, connections: [asked.apiKey.connect.connection] };
  assert.equal(
    connectCard(again, card(["b"]).apiKey.connect, 0).reason,
    "tool with 1 argument, on Remote. Replaces the command you allowed before.",
  );
  assert.isTrue(sameSecretCard(asked, card(["a"], {}, 5)));
  assert.isFalse(sameSecretCard(asked, card(["b"])));
  assert.isFalse(sameSecretCard(asked, { label: asked.label, apiKey: { name: NAME } }));
  assert.isFalse(sameSecretCard({ label: asked.label, apiKey: { name: NAME } }, asked));
  assert.isTrue(replacesConnect(card(["b"]).apiKey, asked.apiKey));
  assert.isFalse(replacesConnect(card(["b"], { variable: "OTHER_KEY" }).apiKey, asked.apiKey));
  assert.isFalse(replacesConnect({ name: NAME }, { name: NAME }));
});
