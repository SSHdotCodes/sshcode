import { assert, it } from "@effect/vitest";
import {
  ContextTransferId,
  MessageId,
  NodeId,
  type OrchestratorMcpCapabilitiesResult,
  type OrchestratorMcpThreadReadInput,
  type OrchestratorMcpThreadReadResult,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import {
  agentCapabilities,
  agentThreadInterrupt,
  agentThreadList,
  agentThreadWait,
  PROVIDER_DISABLED,
  agentThreadRead,
  agentScheduledTask,
  agentTask,
  agentThreadSend,
  agentUsageLimits,
} from "./agentAnswers.ts";
import { compactDelegateTaskResult } from "./delegateTaskDetails.ts";
import type { UsageLimitsResult } from "./OrchestratorUsageLimits.ts";

const threadId = ThreadId.make("5b0e2d70-1111-4222-8333-944445555666");
const lead = ThreadId.make("9a1c44d2-1111-4222-8333-944445555666");
const runId = RunId.make(`run:thread:${threadId}:ordinal:12`);
const at = "2026-03-04T05:06:07.890Z";
const claude = ProviderInstanceId.make("claudeAgent");

type Item = OrchestratorMcpThreadReadResult["items"][number];
const itemId = (position: number) =>
  TurnItemId.make(`turn-item:provider:claudeAgent:native-item:toolu_${position}`);
const item = (position: number, extra: Partial<Item>): Item => ({
  position,
  visibility: "local",
  itemId: itemId(position),
  runId,
  type: "command_execution",
  status: "completed",
  text: "$ git status",
  updatedAt: at,
  ...extra,
});
const page = (items: ReadonlyArray<Item>): OrchestratorMcpThreadReadResult => ({
  thread: {
    threadId,
    projectId: ProjectId.make("project"),
    title: "Lead",
    createdBy: "user",
    creationSource: "web",
    status: "running",
    latestRunId: runId,
    activeRunId: runId,
    providerInstanceId: claude,
    model: "claude-opus-5-6",
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: "/work/lead",
    runCount: 12,
    itemCount: 340,
    pendingRequestCount: 0,
    archived: false,
    settled: false,
    snoozed: false,
    pinned: true,
    createdAt: at,
    updatedAt: at,
  },
  recentRuns: [],
  items,
  nextPosition: 9,
  hasMore: true,
  prevPosition: 1,
});
const read = (
  result: OrchestratorMcpThreadReadResult,
  input: Partial<OrchestratorMcpThreadReadInput> = {},
) => agentThreadRead(result, { threadId, ...input }, lead);

it("describes a chat once, without defaults", () => {
  const first = read(page([item(1, {})]));
  assert.deepEqual(first, {
    thread: {
      threadId,
      projectId: ProjectId.make("project"),
      title: "Lead",
      status: "running",
      providerInstanceId: claude,
      model: "claude-opus-5-6",
      worktreePath: "/work/lead",
      itemCount: 340,
      updatedAt: "2026-03-04T05:06Z",
    },
    items: [
      {
        position: 1,
        type: "command_execution",
        text: "$ git status",
        updatedAt: "2026-03-04T05:06Z",
      },
    ],
    nextPosition: 9,
    hasMore: true,
    prevPosition: 1,
  });
  for (const input of [{ beforePosition: 9 }, { afterPosition: 9 }])
    assert.deepEqual(read(page([]), input).thread, { status: "running" });
  // One named by another id says which chat that is.
  const byHandle = { afterPosition: 9, threadId: ThreadId.make("tHandle") };
  assert.deepEqual(read(page([]), byHandle).thread, { threadId, status: "running" });
});

it("gives an item's minute once for all that share it", () => {
  const times = ["05:06:07.890", "05:06:59.000", "05:07:00.001", "05:06:01.000"];
  const answer = read(
    page(times.map((time, index) => item(index, { updatedAt: `2026-03-04T${time}Z` }))),
  );
  assert.deepEqual(
    answer.items.map((row) => row.updatedAt),
    ["2026-03-04T05:06Z", undefined, "2026-03-04T05:07Z", "2026-03-04T05:06Z"],
  );
  for (const [prevPosition, expected] of [
    [null, undefined],
    [0, 0],
  ] as const)
    assert.equal(read({ ...page([]), prevPosition }).prevPosition, expected);
});

it("leaves out what a lead shares with its own subagent", () => {
  const { thread, ...rest } = page([]);
  const child = { createdBy: "agent", parentThreadId: lead } as const;
  const own = read({ ...rest, thread: { ...thread, ...child, relationshipToParent: "subagent" } });
  assert.deepEqual(own.thread, {
    threadId,
    title: "Lead",
    status: "running",
    providerInstanceId: claude,
    model: "claude-opus-5-6",
    worktreePath: "/work/lead",
    itemCount: 340,
    updatedAt: "2026-03-04T05:06Z",
  });
  const fork = { ...child, relationshipToParent: "fork" } as const;
  assert.include(read({ ...rest, thread: { ...thread, ...fork } }).thread, fork);
});

it("keeps every state of a chat that is not the default", () => {
  const { thread, ...rest } = page([]);
  const state = {
    createdBy: "agent",
    interactionMode: "plan",
    pendingRequestCount: 2,
    archived: true,
    settled: true,
    settledAt: at,
    snoozed: true,
    snoozedUntil: at,
  } as const;
  assert.include(read({ ...rest, thread: { ...thread, ...state } }).thread, state);
});

it("keeps what an agent needs to act on an item", () => {
  const [clipped, found, failed, mine, news, reply, inherited] = read(
    page([
      item(1, { textTruncated: true, nextTextOffset: 12 }),
      item(2, { snippet: "…status…" }),
      item(3, { status: "failed" }),
      item(4, { type: "user_message", createdBy: "user", creationSource: "mobile" }),
      item(5, { type: "user_message", createdBy: "agent", creationSource: "mcp" }),
      item(6, {
        type: "assistant_message",
        messageId: MessageId.make("message"),
        createdBy: "agent",
        creationSource: "provider",
      }),
      item(7, { visibility: "inherited", sourceThreadId: threadId }),
    ]),
  ).items;
  // The rest of a clipped item, and the item behind a search hit, are read by id.
  assert.include(clipped!, { itemId: itemId(1), nextTextOffset: 12 });
  assert.equal(found!.itemId, itemId(2));
  assert.equal(failed!.status, "failed");
  assert.equal(mine!.createdBy, "user");
  assert.notProperty(mine!, "creationSource");
  assert.include(news!, { createdBy: "agent", creationSource: "mcp" });
  for (const field of ["createdBy", "messageId", "runId", "itemId", "status"])
    assert.notProperty(reply!, field);
  assert.include(inherited!, { visibility: "inherited", sourceThreadId: threadId });
});

it("names a chat it sent to by the handle the agent uses", () => {
  const sent = {
    threadId,
    messageId: MessageId.make("message"),
    status: "running",
    delivery: "steered",
  } as const;
  assert.deepEqual(agentThreadSend({ ...sent, runId }), {
    runId,
    status: "running",
    delivery: "steered",
  });
  assert.deepEqual(agentThreadSend({ ...sent, taskId: NodeId.make("t1") }), {
    taskId: NodeId.make("t1"),
    status: "running",
    delivery: "steered",
  });
});

it("leaves task ids out of a report and keeps a later turn's different outcome", () => {
  const task = {
    taskId: NodeId.make("t1"),
    status: "completed",
    workState: "result_available",
    providerInstanceId: claude,
    summary: "Done.",
  } as const;
  const ids = {
    childThreadId: threadId,
    childRunId: runId,
    latestTerminalRunId: runId,
    resultContextTransferId: ContextTransferId.make("transfer"),
    latestTerminalResultContextTransferId: ContextTransferId.make("transfer-2"),
  };
  assert.deepEqual(
    compactDelegateTaskResult({ ...task, ...ids, latestTerminalStatus: "completed" }),
    task,
  );
  assert.equal(
    compactDelegateTaskResult({ ...task, ...ids, latestTerminalStatus: "failed" })
      .latestTerminalStatus,
    "failed",
  );
});

it("lists schedules without the usual, and names the chat a schedule runs in", () => {
  const task = {
    scheduledTaskId: ScheduledTaskId.make("scheduled-task:1"),
    title: "Nightly",
    enabled: true,
    projectId: ProjectId.make("project"),
    boundThreadId: lead,
    schedule: { type: "fixed_time", timeOfDay: "03:00" },
    nextRunAt: "2026-03-05T08:00:00.000Z",
    lastRunStatus: "never",
  } as const;
  const { scheduledTaskId, title, schedule } = task;
  const usual = { scheduledTaskId, title, schedule };
  assert.deepEqual(agentScheduledTask(task, lead), {
    ...usual,
    thisChat: true,
    nextRunAt: "2026-03-05T08:00Z",
  });
  // Off, over, failed, or in another chat: said each time.
  const other = { enabled: false, boundThreadId: threadId, lastRunStatus: "failed" } as const;
  assert.deepEqual(agentScheduledTask({ ...task, ...other, nextRunAt: null }, lead), {
    ...usual,
    ...other,
  });
  assert.deepEqual(agentScheduledTask({ ...task, boundThreadId: null, prompt: "Hi" }, lead), {
    ...usual,
    prompt: "Hi",
    nextRunAt: "2026-03-05T08:00Z",
  });
  const held = agentScheduledTask({ ...task, lastRunStatus: "held until the bot resumes" }, lead);
  assert.deepEqual(held, {
    ...usual,
    thisChat: true,
    nextRunAt: "2026-03-05T08:00Z",
    lastRunStatus: "held until the bot resumes",
  });
  // A scheduled message can be sent successfully even if the agent then fails.
  for (const [lastRunStatus, delivery] of [
    ["running", "sending"],
    ["succeeded", "sent"],
  ] as const) {
    assert.equal(agentScheduledTask({ ...task, lastRunStatus }, lead).lastRunStatus, delivery);
  }
});

it("keeps the exact next run even when it falls between whole minutes", () => {
  for (const runAt of ["2027-01-01T10:01:56Z", "2027-01-01T10:01:00.345Z"]) {
    const answer = agentScheduledTask(
      {
        scheduledTaskId: ScheduledTaskId.make("scheduled-task:once"),
        title: "Send later",
        enabled: true,
        projectId: ProjectId.make("project"),
        boundThreadId: lead,
        schedule: { type: "once", runAt },
        nextRunAt: runAt,
        lastRunStatus: "never",
      },
      lead,
    );
    assert.equal(answer.nextRunAt, runAt);
  }
});

it("says what a subagent does once", () => {
  const task = { taskId: NodeId.make("t1"), providerInstanceId: claude };
  for (const [status, workState] of [
    ["queued", "working"],
    ["held", "working"],
    ["starting", "working"],
    ["running", "working"],
    ["waiting", "working"],
    ["paused", "paused"],
    ["completed", "result_available"],
    ["failed", "result_available"],
    ["cancelled", "result_available"],
    ["interrupted", "result_available"],
  ] as const)
    assert.deepEqual(agentTask({ ...task, status, workState }), { ...task, status });
  for (const other of [
    { status: "running", workState: "waiting_for_children" },
    { status: "running", workState: "result_available" },
    { status: "completed", workState: "waiting_for_children" },
  ] as const)
    assert.deepEqual(agentTask({ ...task, ...other }), { ...task, ...other });
});

type Provider = UsageLimitsResult["providers"][number];
const account = (extra: Partial<Provider>): Provider => ({
  providerInstanceId: claude,
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Claude",
  checkedAt: at,
  stale: false,
  windows: [],
  ...extra,
});
const usage = (...providers: ReadonlyArray<Provider>) =>
  agentUsageLimits({ createdAt: at, providers, sources: [] });

it("reports limits in the figures an agent compares", () => {
  const window = {
    kind: "weekly",
    label: "Gemini · Weekly",
    modelIds: ["gemini-4-neon", "gemini-4-carbon"],
    usedPercent: 61.223649978637695,
    recentPercentPerHour: 2.6127829281607124,
    recentPace: "+2.6/h, runs out 03-05 22:12Z",
    limited: false,
    resetsAt: "2026-03-06T22:10:01.000Z",
    windowDurationMins: 10_080,
  } as const;
  const [provider] = usage(
    account({
      windows: [window],
      resetCredits: { availableCount: 0 },
      externalUsage: { label: "Usage", url: "https://example.com" },
      pace: { note: "Gemini · Weekly: 2.613 percentage points/h.", label: "Gemini · Weekly" },
    }),
  ).providers;
  assert.deepEqual(provider, {
    providerInstanceId: claude,
    windows: ["Gemini · Weekly 61.2% used, +2.6/h, runs out 03-05 22:12Z, resets 03-06 22:10Z"],
  });
});

it("never hides a limit, a stale reading or a problem", () => {
  const weekly = { kind: "weekly", label: "Weekly" } as const;
  const [edge, limited, stale, unavailable] = usage(
    account({ windows: [{ ...weekly, usedPercent: 99.97, limited: false }] }),
    account({ windows: [{ ...weekly, usedPercent: 40, limited: true, modelIds: [] }] }),
    account({
      displayName: "Work account",
      stale: true,
      resetCredits: { availableCount: 2, nextExpiresAt: at },
      windows: [{ ...weekly, usedPercent: 100, recentPercentPerHour: 1.234, restartedAt: at }],
      pace: { note: "Stale reading; pace is not current." },
    }),
    account({ unavailable: { reason: "unsupported" }, incident: "minor incident" }),
  ).providers;
  // Rounded, 99.97 would read as used up; the provider says it is not.
  assert.deepEqual(edge!.windows, ["Weekly 99.9% used, not limited"]);
  assert.deepEqual(limited!.windows, ["Weekly 40% used, limited, covers no models"]);
  assert.include(stale!, {
    stale: true,
    checkedAt: at,
    displayName: "Work account",
    resetCredits: "2, next expires 03-04 05:06Z",
  });
  assert.notProperty(stale!, "pace");
  assert.deepEqual(stale!.windows, ["Weekly 100% used, +1.2/h, counted since 03-04 05:06Z"]);
  assert.equal(unavailable!.incident, "minor incident");
});

it("lists accounts without limits by id", () => {
  const tower = ProviderInstanceId.make("tower_opencode");
  const answer = usage(
    account({ providerInstanceId: tower, unavailable: { reason: "unsupported" } }),
    account({}),
  );
  assert.deepEqual(answer.withoutLimits, [tower]);
  assert.lengthOf(answer.providers, 1);
});

it("names a model once, and says what its id does not", () => {
  const listing = (extra: Partial<OrchestratorMcpCapabilitiesResult>) =>
    agentCapabilities({
      parentThreadId: threadId,
      inheritedProviderInstanceId: claude,
      inheritedModel: "claude-opus-5-6",
      runtimeMode: "full-access",
      interactionMode: "default",
      providers: [
        {
          providerInstanceId: ProviderInstanceId.make("claudeAgent_2"),
          driverKind: ProviderDriverKind.make("claudeAgent"),
          models: [
            { id: "claude-opus-5-6", label: "Claude Opus 5.6", family: "claude:opus" },
            { id: "gpt-oss", label: "Open GPT", family: "openai:oss" },
            { id: "neon", family: "instance:claudeAgent_2" },
          ],
          displayName: "Claude 2",
          runtimeModes: ["approval-required", "full-access"],
        },
        {
          providerInstanceId: ProviderInstanceId.make("work"),
          driverKind: ProviderDriverKind.make("codex"),
          displayName: "Codex",
          models: [],
          runtimeModes: ["approval-required"],
        },
      ],
      ...extra,
    });
  const answer = listing({});
  assert.notProperty(answer, "interactionMode");
  assert.deepEqual(answer.providers, [
    {
      providerInstanceId: ProviderInstanceId.make("claudeAgent_2"),
      models: [
        { id: "claude-opus-5-6" },
        { id: "gpt-oss", label: "Open GPT", family: "openai:oss" },
        { id: "neon" },
      ],
    },
    {
      providerInstanceId: ProviderInstanceId.make("work"),
      driverKind: ProviderDriverKind.make("codex"),
      displayName: "Codex",
      models: [],
      runtimeModes: ["approval-required"],
    },
  ]);
  assert.equal(listing({ interactionMode: "plan" }).interactionMode, "plan");
});

it("lists the providers the user switched off by id alone", () => {
  const provider = (id: string, constraint?: string) => ({
    providerInstanceId: ProviderInstanceId.make(id),
    models: constraint === undefined ? [{ id: "m" }] : [],
    ...(constraint === undefined
      ? {}
      : { canRunChildTask: false as const, constraints: [constraint] }),
  });
  const on = provider("on");
  const signedOut = provider("out", "Sign in first.");
  const answer = agentCapabilities({
    parentThreadId: threadId,
    inheritedProviderInstanceId: claude,
    inheritedModel: "m",
    runtimeMode: "full-access",
    providers: [provider("a", PROVIDER_DISABLED), on, provider("b", PROVIDER_DISABLED), signedOut],
  });
  assert.deepEqual(answer.disabled, [ProviderInstanceId.make("a"), ProviderInstanceId.make("b")]);
  // One that can be fixed keeps its reason.
  assert.deepEqual(answer.providers, [on, signedOut]);
});

it("answers a wait with the outcome, and with the run only while one is left to wait for", () => {
  assert.deepEqual(agentThreadWait({ threadId, runId, status: "completed", timedOut: false }), {
    status: "completed",
  });
  assert.deepEqual(
    agentThreadWait({ threadId, runId, status: "running", timedOut: true, notice: "Longer." }),
    { status: "running", timedOut: true, runId, notice: "Longer." },
  );
  assert.deepEqual(agentThreadInterrupt({ threadId, runId, status: "no_active_run" }), {
    status: "no_active_run",
  });
});

it("lists chats without what most rows share", () => {
  const row = {
    threadId,
    title: "Fix the build",
    status: "running" as const,
    providerInstanceId: claude,
    model: "claude-opus-5-6",
  };
  const list = agentThreadList({
    threads: [
      {
        ...row,
        createdBy: "user",
        settled: false,
        snoozed: false,
        updatedAt: "2026-12-24T21:51:27.145Z",
      },
      { ...row, createdBy: "agent", settled: true, snoozed: true, updatedAt: "2026-12-24" },
    ],
    nextCursor: null,
    total: 2,
    projectId: ProjectId.make("project"),
    currentThreadId: threadId,
  });
  assert.deepEqual(list.threads, [
    { ...row, updatedAt: "2026-12-24T21:51Z" },
    { ...row, createdBy: "agent", settled: true, snoozed: true, updatedAt: "2026-12-24" },
  ]);
  assert.notProperty(list, "nextCursor");
  const taskId = NodeId.make("tHandle");
  const [own] = agentThreadList({
    threads: [
      {
        ...row,
        taskId,
        parentThreadId: threadId,
        relationshipToParent: "subagent",
        createdBy: "agent",
        settled: false,
        snoozed: false,
        updatedAt: "2026-12-24T21:51:27.145Z",
      },
    ],
    nextCursor: null,
    total: 1,
    projectId: ProjectId.make("project"),
    currentThreadId: threadId,
  }).threads;
  const { threadId: _long, ...rest } = row;
  assert.deepEqual(own, { ...rest, taskId, updatedAt: "2026-12-24T21:51Z" });
});
