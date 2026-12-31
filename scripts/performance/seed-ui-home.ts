// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off globalDateInEffect:off globalConsoleInEffect:off globalRandom:off globalTimers:off preferSchemaOverJson:off - Standalone script that fills a throwaway home for the window benchmark.
//
// Fills an empty folder with a made-up SSHCode home as large as a heavy user's: about 3,600 chat
// rows (most are subagents), one chat with 1,769 subagents and 5,700 turns, and 370 settled chats.
// Every row goes through the server's own event sink, so the real server opens it unchanged.
//
//   node scripts/performance/seed-ui-home.ts <empty-folder> [scale, default 1] [open chats, default 100] [--window-actions]
//   node scripts/performance/seed-ui-home.ts <empty-folder> --window-days  (small, supervised, accepts steers)
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as EventSink from "../../apps/server/src/orchestration-v2/EventSink.ts";
import * as EventStore from "../../apps/server/src/orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../../apps/server/src/orchestration-v2/ProjectionStore.ts";
import * as OrchestrationEventStore from "../../apps/server/src/persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../../apps/server/src/persistence/Sqlite.ts";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
} from "../../packages/contracts/src/index.ts";

// Small home with distinctive navigation labels for hide-names.ts.
const hideNames = process.argv.includes("--hide-names");
const windowDays = hideNames || process.argv.includes("--window-days");
const distant = process.argv.includes("--long-chat");
const windowActions = process.argv.includes("--window-actions");
const [target, scaleText = "1", openText = "100"] = process.argv
  .slice(2)
  .filter(
    (v) =>
      v !== "--hide-names" &&
      v !== "--window-actions" &&
      v !== "--window-days" &&
      v !== "--long-chat",
  );
if (!target) throw new Error("Usage: seed-ui-home.ts <empty-folder> [scale] [open chats]");
const directory = NodePath.resolve(target);
if (NodeFS.existsSync(directory) && NodeFS.readdirSync(directory).length > 0) {
  throw new Error(`${directory} is not empty.`);
}
const scale = windowDays ? 0.001 : Number(scaleText);
const count = (value: number) => Math.max(1, Math.round(value * scale));

const NOW = Date.now();
const HOUR = 3_600_000;
const at = (ms: number) => DateTime.makeUnsafe(ms);
const repositoryRoot = NodePath.resolve(import.meta.dirname, "../..");
const userdata = NodePath.join(directory, "base/userdata");
NodeFS.mkdirSync(userdata, { recursive: true });
NodeFS.mkdirSync(NodePath.join(directory, "home"), { recursive: true });

// Chats wear different agents' looks, as real ones do. Only the scripted local agent can run.
const LOOKS = [
  { instance: "acpRegistry_qa", driver: "acpRegistry", model: "qa-balanced" },
  { instance: "claudeAgent", driver: "claudeAgent", model: "claude-opus-5-6" },
  { instance: "codex", driver: "codex", model: "gpt-5.5" },
] as const;
type Look = (typeof LOOKS)[number];

const disabled = Object.fromEntries(
  ["codex", "claudeAgent", "cursor", "grok", "opencode", "antigravity", "pi", "muse"].map(
    (driver) => [driver, { driver, enabled: false, config: { enabled: false } }],
  ),
);
NodeFS.writeFileSync(
  NodePath.join(userdata, "settings.json"),
  JSON.stringify({
    enableProviderUpdateChecks: false,
    enableDeviceSupport: false,
    backgroundActivity: {
      profile: "custom",
      overrides: { automaticGitFetchInterval: 0, providerHealthRefreshInterval: 0 },
    },
    defaultModelSelection: { instanceId: "acpRegistry_qa", model: "qa-balanced" },
    ...(hideNames && {
      bots: {
        enabled: true,
        list: [
          {
            id: "test-bot",
            threadId: "chat-8",
            name: "Zuqbot",
            color: "blue",
            target: { instanceId: "acpRegistry_qa", model: "qa-balanced" },
            createdAt: "2026-06-01T00:00:00Z",
          },
        ],
      },
    }),
    providerInstances: {
      ...disabled,
      acpRegistry_qa: {
        driver: "acpRegistry",
        displayName: hideNames ? "Zuqaccount" : "QA Fixture",
        enabled: true,
        config: {
          source: "local",
          commandPath: process.execPath,
          commandArgs: windowActions
            ? [
                NodePath.join(repositoryRoot, "scripts/performance/streaming-acp-agent.mjs"),
                "qa-balanced",
                "qa-fast",
                "qa-large",
              ]
            : [
                NodePath.join(repositoryRoot, "apps/server/scripts/acp-mock-agent.ts"),
                ...(windowDays ? ["--qa-steering", NodePath.join(directory, "steers")] : []),
              ],
        },
      },
    },
  }),
);

const WORDS =
  "sidebar composer router usage export phone sync chat model picker search cache stream limit account timeline scroll theme settings release build test login token billing import image upload voice notes".split(
    " ",
  );
const VERBS = ["Fix", "Speed up", "Rework", "Check", "Add", "Clean up", "Explain", "Test"];
const pick = <T>(values: ReadonlyArray<T>, seed: number): T =>
  values[Math.abs(seed) % values.length]!;
const titleOf = (seed: number) =>
  `${pick(VERBS, seed * 7)} the ${pick(WORDS, seed * 13)} ${pick(WORDS, seed * 5 + 3)} ${seed}`;
const reply = (seed: number) =>
  [
    `The ${pick(WORDS, seed)} change is in, and the ${pick(WORDS, seed + 4)} tests pass.`,
    `- **${pick(WORDS, seed + 1)}** now reads \`src/${pick(WORDS, seed + 2)}.ts\` once instead of twice\n- the old path is gone, so there is one place to change\n- nothing else uses it`,
    seed % 4 === 0
      ? `\`\`\`ts\nexport const ${pick(WORDS, seed)}Limit = ${seed};\nexport function read(value: string) {\n  return value.trim().slice(0, ${pick(WORDS, seed)}Limit);\n}\n\`\`\``
      : `Next I would look at the ${pick(WORDS, seed + 9)} side, which still does this per row.`,
  ].join("\n\n");

const threadCreated = (input: {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly look: Look;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly settled?: boolean;
  readonly pinned?: boolean;
  readonly opened?: boolean;
  readonly parent?: { readonly id: ThreadId; readonly root: ThreadId };
}): OrchestrationV2DomainEvent => {
  const payload: OrchestrationV2AppThread = {
    id: input.id,
    projectId: input.projectId,
    title: hideNames ? `Zuqchat-${input.id}` : input.title,
    providerInstanceId: ProviderInstanceId.make(input.look.instance),
    modelSelection: {
      instanceId: ProviderInstanceId.make(input.look.instance),
      model: input.look.model,
    },
    runtimeMode: windowDays ? "approval-required" : "full-access",
    interactionMode: "default",
    branch: hideNames ? "zuqbranch" : null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: input.parent
      ? {
          parentThreadId: input.parent.id,
          relationshipToParent: "subagent",
          rootThreadId: input.parent.root,
        }
      : { parentThreadId: null, relationshipToParent: null, rootThreadId: input.id },
    forkedFrom: null,
    createdBy: input.parent ? "agent" : "user",
    creationSource: input.parent ? "mcp" : "web",
    createdAt: at(input.createdAt),
    updatedAt: at(input.updatedAt),
    archivedAt: null,
    settledOverride: input.settled ? "settled" : null,
    settledAt: input.settled ? at(input.updatedAt) : null,
    ...(input.pinned ? { pinnedAt: at(input.createdAt) } : {}),
    // Few subagents are ever opened, and the sidebar leaves out one that never was.
    lastVisitedAt: input.parent && !input.opened ? null : at(NOW),
    deletedAt: null,
  };
  return {
    id: EventId.make(`created:${input.id}`),
    type: "thread.created",
    threadId: input.id,
    occurredAt: payload.createdAt,
    payload,
  };
};

/** One finished turn: a request, some tool calls, the subagents it started and a reply. */
const turn = (input: {
  readonly threadId: ThreadId;
  readonly look: Look;
  readonly ordinal: number;
  readonly startedAt: number;
  readonly tools: number;
  readonly image?: string;
  readonly subagents?: ReadonlyArray<{ readonly id: ThreadId; readonly title: string }>;
}): ReadonlyArray<OrchestrationV2DomainEvent> => {
  const key = `${input.threadId}:${input.ordinal}`;
  const started = at(input.startedAt);
  const ended = at(input.startedAt + 90_000);
  const runId = RunId.make(`run:${key}`);
  const rootNodeId = NodeId.make(`node:${key}`);
  const driver = ProviderDriverKind.make(input.look.driver);
  const providerInstanceId = ProviderInstanceId.make(input.look.instance);
  const common = {
    threadId: input.threadId,
    runId,
    nodeId: rootNodeId,
    driver,
    providerInstanceId,
    occurredAt: started,
  };
  const run = {
    id: runId,
    threadId: input.threadId,
    ordinal: input.ordinal,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: input.look.model },
    providerThreadId: null,
    userMessageId: MessageId.make(`user:${key}`),
    rootNodeId,
    activeAttemptId: null,
    requestedAt: started,
    startedAt: started,
    checkpointId: null,
    contextHandoffId: null,
  };
  const events: OrchestrationV2DomainEvent[] = [
    {
      ...common,
      id: EventId.make(`run:${key}`),
      type: "run.created",
      payload: { ...run, status: "running", completedAt: null },
    },
  ];
  let ordinal = input.ordinal * 100;
  const base = (id: string, title: string | null) => ({
    id: TurnItemId.make(`item:${key}:${id}`),
    threadId: input.threadId,
    runId,
    nodeId: rootNodeId,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: (ordinal += 1),
    status: "completed" as const,
    title,
    startedAt: started,
    completedAt: ended,
    updatedAt: ended,
  });
  const item = (payload: OrchestrationV2TurnItem) =>
    events.push({
      ...common,
      id: EventId.make(`event:${payload.id}`),
      type: "turn-item.updated",
      payload,
    });
  const message = (role: "user" | "assistant", text: string) => {
    const messageId = MessageId.make(`${role}:${key}`);
    const createdBy = role === "user" ? ("user" as const) : ("agent" as const);
    events.push({
      ...common,
      id: EventId.make(`message:${role}:${key}`),
      type: "message.updated",
      payload: {
        id: messageId,
        threadId: input.threadId,
        runId,
        nodeId: rootNodeId,
        role,
        text,
        attachments: [],
        streaming: false,
        createdAt: role === "user" ? started : ended,
        updatedAt: role === "user" ? started : ended,
        createdBy,
        creationSource: role === "user" ? "web" : "provider",
      },
    });
    item(
      role === "user"
        ? {
            ...base("user", null),
            type: "user_message",
            createdBy,
            creationSource: "web",
            messageId,
            inputIntent: "turn_start",
            text,
            attachments: [],
          }
        : {
            ...base("reply", null),
            type: "assistant_message",
            messageId,
            text,
            streaming: false,
          },
    );
  };

  message("user", `${titleOf(input.ordinal)}, please. Keep it small and test it.`);
  for (let tool = 0; tool < input.tools; tool += 1) {
    const word = pick(WORDS, input.ordinal + tool);
    item(
      tool % 4 === 3
        ? {
            ...base(`tool-${tool}`, `Edit ${word}`),
            type: "file_change",
            fileName: `src/${word}.ts`,
            additions: 6,
            deletions: 2,
            diffStr: `--- a/src/${word}.ts\n+++ b/src/${word}.ts\n@@ -1,2 +1,2 @@\n-const ${word} = 1;\n+const ${word} = 2;\n`,
          }
        : {
            ...base(`tool-${tool}`, null),
            type: "command_execution",
            input: `rg -n "${word}" src/${word}.ts && node --test src/${word}.test.ts`,
            output: `${word}.ts:12: export const ${word}\n`.repeat(12),
            exitCode: 0,
          },
    );
  }
  for (const child of input.subagents ?? []) {
    const nodeId = NodeId.make(`subagent:${child.id}`);
    const shared = {
      origin: "app_owned" as const,
      driver,
      providerInstanceId,
      childThreadId: child.id,
      prompt: `${child.title}. Report back in five lines.`,
      result: reply(child.id.length + input.ordinal),
    };
    events.push(
      {
        ...common,
        id: EventId.make(`node:${nodeId}`),
        type: "node.updated",
        payload: {
          id: nodeId,
          threadId: input.threadId,
          runId,
          parentNodeId: rootNodeId,
          rootNodeId,
          kind: "subagent",
          status: "completed",
          countsForRun: false,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: started,
          completedAt: ended,
        },
      },
      {
        ...common,
        id: EventId.make(`event:${nodeId}`),
        type: "subagent.updated",
        payload: {
          ...shared,
          id: nodeId,
          threadId: input.threadId,
          runId,
          parentNodeId: rootNodeId,
          createdBy: "agent",
          providerThreadId: null,
          nativeTaskRef: null,
          title: child.title,
          model: input.look.model,
          // Already told to the parent, or the server hands every result over again when it starts.
          completionWake: "settled_only",
          completionDelivery: { state: "delivered", observedByRunId: runId },
          status: "completed",
          startedAt: started,
          completedAt: ended,
          updatedAt: ended,
        },
      },
    );
    item({
      ...base(`sub-${child.id}`, child.title),
      type: "subagent",
      subagentId: nodeId,
      ...shared,
    });
  }
  message(
    "assistant",
    reply(input.ordinal) + (input.image ? `\n\n![The new screen](${input.image})` : ""),
  );
  events.push({
    ...common,
    occurredAt: ended,
    id: EventId.make(`run-done:${key}`),
    type: "run.updated",
    payload: { ...run, status: "completed", completedAt: ended },
  });
  return events;
};

const projectIds = Array.from({ length: windowDays ? 2 : 12 }, (_, index) =>
  ProjectId.make(`project-${index}`),
);
const root = (id: string) =>
  NodePath.join(directory, "projects", id, hideNames ? `zuqfolder-${id}` : "");
const PICTURE = NodePath.join(root("project-0"), "screen.png");

const program = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  for (const [index, projectId] of projectIds.entries()) {
    const workspaceRoot = root(projectId);
    NodeFS.mkdirSync(NodePath.join(workspaceRoot, "src"), { recursive: true });
    for (const word of WORDS) {
      NodeFS.writeFileSync(
        NodePath.join(workspaceRoot, `src/${word}.ts`),
        `export const ${word} = ${index};\n`,
      );
    }
    const git = (...args: ReadonlyArray<string>) =>
      NodeChildProcess.execFileSync("git", ["-C", workspaceRoot, ...args]);
    git("init", "-q");
    if (hideNames) {
      git("symbolic-ref", "HEAD", "refs/heads/zuqbranch");
      NodeFS.writeFileSync(
        NodePath.join(workspaceRoot, "zuqfile.ts"),
        "export const answer = 1;\n",
      );
    }
    git("add", "-A");
    git(
      "-c",
      "user.name=bench",
      "-c",
      "user.email=bench@example.invalid",
      "commit",
      "-qm",
      "First",
    );
    if (hideNames) NodeFS.appendFileSync(NodePath.join(workspaceRoot, "zuqfile.ts"), "// change\n");
    // Something for the diff to show.
    NodeFS.appendFileSync(
      NodePath.join(workspaceRoot, "src/chat.ts"),
      Array.from({ length: 40 }, (_, line) => `export const line${line} = ${line};\n`).join(""),
    );
    if (windowDays)
      NodeFS.appendFileSync(NodePath.join(workspaceRoot, "src/model.ts"), "// second change\n");
    const createdAt = new Date(NOW - 90 * 24 * HOUR + index).toISOString();
    yield* sink.commitProjectCommand({
      commandId: CommandId.make(`create-${projectId}`),
      projectId,
      commandType: "project.create",
      acceptedAt: at(NOW),
      event: {
        eventId: EventId.make(`created-${projectId}`),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: createdAt,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: hideNames ? `Zuqproject${index}` : `Project ${pick(WORDS, index * 3)}`,
          workspaceRoot,
          defaultModelSelection: null,
          scripts: [],
          createdAt,
          updatedAt: createdAt,
        },
      },
    });
  }
  NodeFS.copyFileSync(
    NodePath.join(repositoryRoot, "apps/web/public/apple-touch-icon.png"),
    PICTURE,
  );

  // The big chat, its 1,769 subagents, and the subagents those started.
  const big = ThreadId.make("big-chat");
  // Keep the fast days small. A jump to the first message needs several history pages.
  const turns = windowDays && distant ? 900 : count(5_700);
  const children = count(1_769);
  const grandchildren = count(1_350);
  const bigStart = NOW - 60 * 24 * HOUR;
  const step = (NOW - 600_000 - bigStart) / turns;
  yield* sink.write({
    events: [
      threadCreated({
        id: big,
        projectId: projectIds[0]!,
        title: "The big chat",
        look: LOOKS[0],
        createdAt: bigStart,
        updatedAt: NOW - 500_000,
        pinned: true,
      }),
    ],
  });
  const child = (index: number, parent: ThreadId, prefix: string) => ({
    id: ThreadId.make(`${prefix}-${index}`),
    title: titleOf(index + 11),
    parent: { id: parent, root: big },
  });
  const direct = Array.from({ length: children }, (_, index) => child(index, big, "sub"));
  const nested = Array.from({ length: grandchildren }, (_, index) =>
    child(index, direct[index % direct.length]!.id, "nested"),
  );
  const all = [...direct, ...nested];
  for (let offset = 0; offset < all.length; offset += 100) {
    yield* sink.write({
      events: all.slice(offset, offset + 100).flatMap((entry, index) => {
        const createdAt = bigStart + (offset + index) * (step * 1.5);
        const look = pick(LOOKS, offset + index);
        return [
          threadCreated({
            ...entry,
            opened: (offset + index) % 10 === 0,
            projectId: projectIds[0]!,
            look,
            createdAt,
            updatedAt: createdAt + 90_000,
          }),
          ...turn({ threadId: entry.id, look, ordinal: 1, startedAt: createdAt, tools: 2 }),
        ];
      }),
    });
  }
  const bigTurn = (ordinal: number) =>
    turn({
      threadId: big,
      look: LOOKS[0],
      ordinal,
      startedAt: bigStart + ordinal * step,
      tools: windowActions && ordinal === turns ? 80 : 4 + (ordinal % 5),
      subagents: direct.slice(
        Math.floor(((ordinal - 1) * children) / turns),
        Math.floor((ordinal * children) / turns),
      ),
      ...(ordinal === turns || (windowActions && ordinal % 3 === 0) ? { image: PICTURE } : {}),
    });
  const TURNS_PER_COMMIT = 50;
  for (let first = 1; first <= turns; first += TURNS_PER_COMMIT) {
    const length = Math.min(TURNS_PER_COMMIT, turns - first + 1);
    yield* sink.write({
      events: Array.from({ length }, (_, index) => bigTurn(first + index)).flat(),
    });
    if ((first - 1) % 1_000 === 0) console.log(`big chat: ${first} of ${turns} turns`);
  }

  // Ordinary chats: the open ones from the last days, then the settled ones behind them.
  const open = windowDays ? 10 : count(Number(openText));
  const settled = count(370);
  for (let index = 0; index < open + settled; index += 1) {
    const isSettled = index >= open;
    const updatedAt = isSettled
      ? NOW - (72 + index) * HOUR
      : NOW - 700_000 - index * (40 / open) * HOUR;
    const id = ThreadId.make(`chat-${index}`);
    // The first ten run on the scripted agent, so the benchmark can stream in them.
    const look = windowDays && index === 7 ? LOOKS[2] : index < 10 ? LOOKS[0] : pick(LOOKS, index);
    // Edit from here needs a provider's real history. Leave 8 empty so all of it comes
    // from the fixture. Chat 7, with its driver disabled, only opens the side panel.
    const chatTurns = windowDays
      ? index === 8
        ? 0
        : 2
      : isSettled
        ? 2
        : index % 10 === 0
          ? 60
          : 8;
    yield* sink.write({
      events: [
        threadCreated({
          id,
          projectId: pick(projectIds, index),
          title: titleOf(index + 1),
          look,
          createdAt: updatedAt - chatTurns * 120_000,
          updatedAt,
          settled: isSettled,
        }),
        ...Array.from({ length: chatTurns }, (_, turnIndex) =>
          turn({
            threadId: id,
            look,
            ordinal: turnIndex + 1,
            startedAt: updatedAt - (chatTurns - turnIndex) * 120_000,
            tools: 3 + (turnIndex % 6),
          }),
        ).flat(),
      ],
    });
  }
  console.log(`${1 + all.length + open + settled} chats (${all.length} subagents) in ${directory}`);
});

const layer = EventSink.layer.pipe(
  Layer.provideMerge(EventStore.layerFromOrchestrationEventStore),
  Layer.provideMerge(ProjectionStore.layer),
  Layer.provideMerge(OrchestrationEventStore.layer),
  Layer.provideMerge(SqlitePersistence.layerFromPath(NodePath.join(userdata, "statev2.sqlite"))),
  Layer.provide(NodeServices.layer),
);
// The database's own helpers do not keep Node running, so without this it can quit between writes.
const stayAlive = setInterval(() => {}, 1_000);
await Effect.runPromise(program.pipe(Effect.provide(layer)));
clearInterval(stayAlive);
