import {
  CommandId,
  EnvironmentId,
  OrchestrationV2DispatchCommandError,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  SECRET_REQUEST_TURN_ITEM_ID_PREFIX,
  ThreadId,
  type OrchestrationV2ThreadShell,
  type ThreadLinkRemoteShell,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  broadcastListRows,
  broadcastRecipientCount,
  broadcastRecipients,
  broadcastSentLine,
  broadcastSkippedLine,
  broadcastStanding,
  broadcastSummary,
  broadcastTeams,
  broadcastTeamWords,
  createBroadcast,
  createBroadcastDesk,
  isBroadcastTicked,
  nextBroadcastRows,
  NO_BROADCAST_CHOICES,
  tickEveryone,
  tickRecipient,
  tickSelected,
  tickTeam,
  type BroadcastNotice,
  type BroadcastRecipient,
  type BroadcastRequest,
  type BroadcastResult,
  type BroadcastRow,
} from "./broadcast.ts";
import type { StartThreadTurnInput } from "./operations/commands.ts";
import { EnvironmentRpcUnavailableError } from "./rpc/client.ts";
import { presentThreadShell, type EnvironmentThreadShell } from "./state/models.ts";
import { v2ThreadShell } from "./state/orchestrationV2TestFixtures.ts";
import type { AtomCommandResult } from "./state/runtime.ts";

const mac = EnvironmentId.make("mac");
const tower = EnvironmentId.make("tower");
const claude = ProviderInstanceId.make("claude");
const acp = ProviderInstanceId.make("acp");
const at = DateTime.makeUnsafe("2026-12-24T07:00:00.000Z");
const runId = RunId.make("run");

type Shell = Partial<OrchestrationV2ThreadShell>;

const running: Shell = {
  latestRunId: runId,
  activeRunId: runId,
  status: "running",
  activityRunStatus: "running",
};
const finished: Shell = { latestRunId: runId, status: "completed", activityRunStatus: null };
const waitingOnSubagents: Shell = {
  ...finished,
  pendingBackgroundTasks: [
    { taskId: "a", kind: "subagent" },
    { taskId: "b", kind: "subagent" },
  ],
};
const asks = (kind: "user_input" | "command"): Shell => ({
  pendingRuntimeRequest: { id: RuntimeRequestId.make("request"), kind, createdAt: at },
});

function chat(id: string, shell: Shell = running, environmentId = mac): EnvironmentThreadShell {
  return presentThreadShell(environmentId, {
    ...v2ThreadShell,
    id: ThreadId.make(id),
    title: id,
    providerInstanceId: claude,
    modelSelection: { instanceId: claude, model: "opus" },
    lineage: {
      rootThreadId: ThreadId.make(id),
      parentThreadId: null,
      relationshipToParent: null,
    },
    ...shell,
  });
}

function subagent(
  id: string,
  parent: string,
  shell: Shell = running,
  environmentId = mac,
  parentEnvironmentId?: EnvironmentId,
) {
  return chat(
    id,
    {
      creationSource: "mcp",
      forkedFrom: null,
      lineage: {
        rootThreadId: ThreadId.make(parent),
        parentThreadId: ThreadId.make(parent),
        relationshipToParent: "subagent",
        ...(parentEnvironmentId === undefined ? {} : { parentEnvironmentId }),
      },
      ...shell,
    },
    environmentId,
  );
}

const list = (
  threads: ReadonlyArray<EnvironmentThreadShell>,
  options: {
    lead?: EnvironmentThreadShell;
    chats?: ReadonlyArray<string>;
    canSend?: (environmentId: EnvironmentId) => boolean;
  } = {},
) =>
  broadcastRecipients({
    threads,
    lead:
      options.lead === undefined
        ? null
        : { environmentId: options.lead.environmentId, threadId: options.lead.id },
    chats: options.chats?.map((id) => ({ environmentId: mac, threadId: ThreadId.make(id) })),
    canSend: options.canSend ?? (() => true),
    driverOf: (_, instanceId) =>
      ProviderDriverKind.make(instanceId === claude ? "claudeAgent" : "acpRegistry"),
  });

const row = (recipient: BroadcastRecipient): BroadcastRow => ({ recipient, finished: false });
const only = (thread: EnvironmentThreadShell) => {
  const [recipient, ...rest] = list([thread]);
  expect(rest).toEqual([]);
  return recipient;
};

describe("who a broadcast lists and ticks", () => {
  it.each<[string, Shell, Partial<BroadcastRecipient>, boolean]>([
    ["running", running, { state: "working", stateLabel: "Working", delivery: "now" }, true],
    [
      "starting",
      { ...running, status: "starting", activityRunStatus: "starting" },
      { state: "working", delivery: "now" },
      true,
    ],
    [
      "running on an agent that decides itself",
      { ...running, providerInstanceId: acp },
      { state: "working", delivery: "this-turn" },
      true,
    ],
    [
      "waiting for subagents after its turn",
      waitingOnSubagents,
      { state: "waiting", stateLabel: "Waiting on 2 subagents", delivery: "new-turn" },
      true,
    ],
    [
      "waiting for a monitor",
      { ...finished, pendingBackgroundTasks: [{ taskId: "m", kind: "monitor" }] },
      { state: "waiting", stateLabel: "Waiting on a monitor", delivery: "new-turn" },
      true,
    ],
    [
      "waiting inside a turn that is still open",
      { ...running, turnWait: { subagents: 3 } },
      { state: "waiting", stateLabel: "Waiting on 3 subagents", delivery: "now" },
      true,
    ],
    [
      "asking for approval",
      { ...running, ...asks("command") },
      { state: "needs-you", stateLabel: "Needs your approval", delivery: "after-answer" },
      false,
    ],
    [
      "asking a question",
      { ...running, ...asks("user_input") },
      { state: "needs-you", stateLabel: "Needs your answer", delivery: "after-answer" },
      false,
    ],
    [
      "asking for a key",
      {
        ...running,
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make(`${SECRET_REQUEST_TURN_ITEM_ID_PREFIX}request`),
          kind: "user_input",
          createdAt: at,
        },
      },
      { state: "needs-you", stateLabel: "Needs a key", delivery: "after-answer" },
      false,
    ],
    [
      "asking after its turn ended",
      { ...finished, ...asks("user_input") },
      { state: "needs-you", delivery: "new-turn" },
      false,
    ],
  ])("lists a chat %s", (_, shell, expected, ticked) => {
    const recipient = only(chat("chat", shell));
    expect(recipient).toMatchObject(expected);
    expect(isBroadcastTicked(row(recipient!), NO_BROADCAST_CHOICES)).toBe(ticked);
  });

  const linked = (remote: Partial<ThreadLinkRemoteShell> = {}): Shell => ({
    ...running,
    threadLinks: [
      {
        id: CommandId.make("link"),
        anchorThreadId: ThreadId.make("chat"),
        memberIds: [ThreadId.make("chat")],
        remote: {
          role: "host",
          audience: "other",
          peerName: "Sam’s Mac",
          peerWorking: false,
          policy: { incoming: "deliver", folder: "off", showModel: false },
          state: "active",
          ...remote,
        },
      },
    ],
  });

  it.each<[string, Shell, string | null]>([
    ["linked with nobody", running, null],
    ["linked with someone else", linked(), "Sam’s Mac"],
    ["linked with the user’s own computer", linked({ audience: "own" }), null],
    ["whose link ended", linked({ state: "ended" }), null],
  ])("ticks a chat %s only when nobody else sees it", (_, shell, sharedWith) => {
    const [recipient] = list([chat("chat", shell)]);
    expect(recipient?.sharedWith).toBe(sharedWith);
    expect(isBroadcastTicked(row(recipient!), NO_BROADCAST_CHOICES)).toBe(sharedWith === null);
    expect(isBroadcastTicked(row(recipient!), tickEveryone(true))).toBe(true);
    expect(broadcastSummary([recipient!])).toBe(
      sharedWith === null ? "1 working: gets it now." : "1 working: gets it now. 1 is shared.",
    );
  });

  it.each<[string, Shell]>([
    ["idle", {}],
    ["finished", finished],
    ["idle until its schedule", { ...finished, nextScheduledRunAt: "2999-01-01T14:00:00.000Z" }],
    ["stopped", { ...finished, status: "interrupted" }],
    ["failed", { ...finished, status: "failed" }],
    ["out of usage", { ...finished, status: "failed", lastErrorClass: "usage_limit" }],
    [
      "with only a dev server left on",
      {
        ...finished,
        pendingBackgroundTasks: [{ taskId: "c", kind: "command" }],
      },
    ],
    ["archived", { ...running, archivedAt: at }],
    ["settled", { ...waitingOnSubagents, settledOverride: "settled" }],
    ["deleted", { ...running, deletedAt: at }],
  ])("leaves out a chat that is %s", (_, shell) => {
    expect(only(chat("chat", shell))).toBeUndefined();
  });

  it("leaves out subagents the provider runs itself and ones that finished", () => {
    const lead = chat("lead");
    expect(
      list([
        lead,
        subagent("native", "lead", { ...running, creationSource: "provider" }),
        subagent("done", "lead", finished),
        // Its question outlived it: nobody waits for the answer any more.
        subagent("asked", "lead", { ...finished, ...asks("user_input") }),
      ]).map((recipient) => recipient.title),
    ).toEqual(["lead"]);
  });

  it("ticks a subagent whose question its lead answers, and not one that asks the user", () => {
    const delegated: Shell = {
      ...running,
      ...asks("user_input"),
      forkedFrom: { type: "node" } as unknown as OrchestrationV2ThreadShell["forkedFrom"],
    };
    const [forLead] = list([subagent("child", "gone", delegated)]);
    expect(forLead).toMatchObject({
      state: "waiting",
      stateLabel: "Waiting for the lead’s answer",
    });
    const [forUser] = list([subagent("child", "gone", { ...running, ...asks("command") })]);
    expect(forUser).toMatchObject({ state: "needs-you" });
  });

  it("can still tell a lead something while its subagent needs the user", () => {
    const threads = [chat("lead"), subagent("child", "lead", { ...running, ...asks("command") })];
    expect(list(threads).map((recipient) => [recipient.title, recipient.state])).toEqual([
      ["lead", "working"],
      ["child", "needs-you"],
    ]);
  });

  it("covers both computers and keeps a remote subagent with its lead", () => {
    const threads = [
      subagent("remote", "lead", running, tower, mac),
      chat("other", running, tower),
      chat("lead"),
      subagent("near", "lead"),
    ];
    const teams = broadcastTeams(list(threads).map(row));
    expect(
      teams.map((team) => [
        team.lead?.recipient.title,
        team.subagents.map((member) => member.recipient.title),
      ]),
    ).toEqual(
      expect.arrayContaining([
        ["other", []],
        ["lead", ["remote", "near"]],
      ]),
    );
    expect(list(threads, { lead: chat("lead") }).map((recipient) => recipient.title)).toEqual([
      "remote",
      "near",
    ]);
  });

  it("leaves out a computer this client may only watch", () => {
    const threads = [chat("here"), chat("there", running, tower)];
    expect(
      list(threads, { canSend: (environmentId) => environmentId === mac }).map(
        (recipient) => recipient.title,
      ),
    ).toEqual(["here"]);
  });

  it("finds every level below a lead, also past an idle subagent the list leaves out", () => {
    const lead = chat("lead", waitingOnSubagents);
    const threads = [
      lead,
      chat("stranger"),
      subagent("child", "lead"),
      {
        ...subagent("grandchild", "child"),
        lineage: {
          rootThreadId: lead.id,
          parentThreadId: ThreadId.make("child"),
          relationshipToParent: "subagent" as const,
        },
      },
      {
        ...subagent("orphan", "idle"),
        lineage: {
          rootThreadId: lead.id,
          parentThreadId: ThreadId.make("idle"),
          relationshipToParent: "subagent" as const,
        },
      },
    ];
    expect(list(threads, { lead }).map((recipient) => recipient.title)).toEqual([
      "child",
      "grandchild",
      "orphan",
    ]);
  });

  it("names a lead that is not one to send to", () => {
    const [team] = broadcastTeams(list([chat("lead", finished), subagent("a", "lead")]).map(row));
    expect(team).toMatchObject({ leadTitle: "lead", lead: null });
  });

  it("puts the chat the user wrote in last first and lists 150 with every tick", () => {
    const threads = [
      chat("old", { ...running, latestUserAuthoredMessageAt: at }),
      ...Array.from({ length: 100 }, (_, index) => subagent(`old-${index}`, "old")),
      chat("new", {
        ...waitingOnSubagents,
        latestUserAuthoredMessageAt: DateTime.add(at, { hours: 1 }),
      }),
      ...Array.from({ length: 48 }, (_, index) => subagent(`new-${index}`, "new")),
      // A long history costs nothing in the list.
      ...Array.from({ length: 2_000 }, (_, index) => chat(`past-${index}`, finished)),
    ];
    const rows = nextBroadcastRows([], list(threads));
    expect(rows).toHaveLength(150);
    expect(rows.filter((entry) => isBroadcastTicked(entry, NO_BROADCAST_CHOICES))).toHaveLength(
      150,
    );
    expect(broadcastTeams(rows).map((team) => [team.leadTitle, team.subagents.length])).toEqual([
      ["new", 48],
      ["old", 100],
    ]);
    expect(broadcastSummary(rows.map((entry) => entry.recipient))).toBe(
      "149 working: get it now. 1 waiting: starts a new turn.",
    );
  });
});

describe("a message to selected chats", () => {
  const threads = [
    chat("busy"),
    chat("idle", finished),
    chat("settled", { ...finished, settledOverride: "settled" }),
    chat("asks", { ...running, ...asks("user_input") }),
    chat("archived", { ...finished, archivedAt: at }),
    chat("not selected"),
  ];

  it("lists them in their order, idle ones too, and nobody else", () => {
    const chats = ["settled", "busy", "archived", "idle", "asks", "unknown"];
    expect(
      list(threads, { chats }).map(({ title, stateLabel, delivery }) => [
        title,
        stateLabel,
        delivery,
      ]),
    ).toEqual([
      ["settled", "Idle", "new-turn"],
      ["busy", "Working", "now"],
      ["idle", "Idle", "new-turn"],
      ["asks", "Needs your answer", "after-answer"],
    ]);
  });

  it("starts with selected chats ticked, including one waiting for an answer", () => {
    const rows = list(threads, { chats: ["busy", "idle", "asks"] }).map(row);
    const choices = tickSelected(rows);
    expect(rows.map((each) => isBroadcastTicked(each, choices))).toEqual([true, true, true]);
  });

  it("unticks a selected chat when it learns that someone else sees it", () => {
    const recipients = list(threads, { chats: ["busy", "idle"] });
    const before = recipients.map(row);
    const choices = tickSelected(before);
    expect(before.map((each) => isBroadcastTicked(each, choices))).toEqual([true, true]);
    const after = nextBroadcastRows(
      before,
      recipients.map((recipient) =>
        recipient.title === "idle" ? { ...recipient, sharedWith: "Work" } : recipient,
      ),
    );
    expect(after.map((each) => isBroadcastTicked(each, choices))).toEqual([true, false]);
  });

  it("deduplicates selected chats", () => {
    expect(list(threads, { chats: ["busy", "busy"] }).map((r) => r.title)).toEqual(["busy"]);
  });

  it("says how many it wakes", () => {
    const recipients = list(threads, { chats: ["busy", "idle", "settled"] });
    expect(broadcastSummary(recipients)).toBe("1 working: gets it now. 2 idle: start a new turn.");
    const waiting = chat("waits", waitingOnSubagents);
    expect(
      broadcastSummary(list([...threads, waiting], { chats: ["waits", "idle", "settled"] })),
    ).toBe("1 waiting and 2 idle: start a new turn.");
  });

  it("wakes idle chats and leaves out one that was archived meanwhile", async () => {
    const live = new Map(threads.map((thread) => [thread.id, thread]));
    const told: Array<[string, string | undefined]> = [];
    const broadcast = createBroadcast({
      text: "Commit",
      targets: list(threads, { chats: ["busy", "idle", "settled"] }),
      wakesIdle: true,
      newId: () => "id",
      readThread: ({ threadId }) => live.get(threadId) ?? null,
      send: async ({ input }) => {
        told.push([input.threadId, input.dispatchMode]);
        return sent;
      },
    });
    live.set(ThreadId.make("settled"), chat("settled", { ...finished, archivedAt: at }));
    const result = await broadcast.run();
    expect(told).toEqual([
      ["busy", "steer"],
      ["idle", "auto"],
    ]);
    expect(result).toMatchObject({ sent: 2, finished: [{ title: "settled" }], failed: [] });
  });

  it("keeps its own unsent words and stays about the same chats when some failed", async () => {
    const refs = ["b", "a"].map((id) => ({ environmentId: mac, threadId: ThreadId.make(id) }));
    let request: BroadcastRequest | null = null;
    const notices: BroadcastNotice[] = [];
    const app = createBroadcastDesk({
      read: () => request,
      write: (next) => void (request = next),
      notify: (notice) => void notices.push(notice),
    });
    app.openForChats(refs);
    app.setDraft(null, "To these two", refs);
    expect(app.draft(null)).toBe("");
    expect(app.draft(null, [...refs].reverse())).toBe("To these two");
    const [target] = list(threads, { chats: ["idle"] });
    const result: BroadcastResult = {
      sent: 1,
      finished: [],
      failed: [{ target: target!, reason: "Tower is not connected." }],
    };
    await app.run({ text: "To these two", run: async () => result }, ({ title }) => title);
    expect(request).toMatchObject({ lead: null, chats: refs, run: { result } });
    expect(app.draft(null, refs)).toBe("");
  });
});

describe("the rows of an open dialog", () => {
  it("keeps everyone in place, marks who finished and adds who started", () => {
    const before = nextBroadcastRows(
      [],
      list([chat("lead"), subagent("a", "lead"), subagent("b", "lead"), chat("solo")]),
    );
    expect(
      nextBroadcastRows(
        before,
        list([chat("lead"), subagent("a", "lead"), subagent("b", "lead"), chat("solo")]),
      ),
    ).toBe(before);
    const after = nextBroadcastRows(
      before,
      list([
        chat("lead"),
        subagent("a", "lead", finished),
        subagent("b", "lead"),
        subagent("c", "lead"),
        chat("solo"),
      ]),
    );
    expect(after.map((entry) => [entry.recipient.title, entry.finished])).toEqual([
      ["lead", false],
      ["a", true],
      ["b", false],
      ["c", false],
      ["solo", false],
    ]);
    // Rows nothing happened to are not redrawn.
    expect(after[0]).toBe(before[0]);
    expect(isBroadcastTicked(after[1]!, tickEveryone(true))).toBe(false);
  });

  it("keeps a team unticked for subagents that start later", () => {
    const rows = nextBroadcastRows([], list([chat("lead"), subagent("a", "lead")]));
    const [team] = broadcastTeams(rows);
    const choices = tickTeam(
      tickRecipient(NO_BROADCAST_CHOICES, team!.subagents[0]!.recipient.key, true),
      team!,
      false,
    );
    const later = nextBroadcastRows(
      rows,
      list([chat("lead"), subagent("a", "lead"), subagent("b", "lead")]),
    );
    expect(later.map((entry) => isBroadcastTicked(entry, choices))).toEqual([true, false, false]);
    expect(later.map((entry) => isBroadcastTicked(entry, tickEveryone(false)))).toEqual([
      false,
      false,
      false,
    ]);
    const one = tickRecipient(tickEveryone(false), later[2]!.recipient.key, true);
    expect(later.map((entry) => isBroadcastTicked(entry, one))).toEqual([false, false, true]);
  });
});

describe("what an open dialog shows", () => {
  const rows = nextBroadcastRows(
    [],
    list([
      chat("lead"),
      subagent("a", "lead"),
      subagent("b", "lead"),
      subagent("c", "lead", { ...running, ...asks("user_input") }),
      chat("solo"),
    ]),
  );

  it("draws a lead, its team's row and, while that is open, its subagents", () => {
    const drawn = (oneTeam: boolean, open: boolean) =>
      broadcastListRows(rows, oneTeam, () => open).map((row) =>
        row.kind === "team" ? row.key.replace(/.*lead/, "team:lead") : row.row.recipient.title,
      );
    expect(drawn(false, false)).toEqual(["lead", "team:lead", "solo"]);
    expect(drawn(false, true)).toEqual(["lead", "team:lead", "a", "b", "c", "solo"]);
    expect(drawn(true, false)).toEqual(["a", "b", "c"]);
  });

  it("says what stands in a team's row", () => {
    const team = broadcastTeams(rows)[0]!;
    expect(broadcastTeamWords(team, NO_BROADCAST_CHOICES)).toMatchObject({
      name: "3 subagents",
      tickedLabel: "2 ticked",
      needsYouLabel: "1 needs you",
    });
    expect(broadcastTeamWords(team, tickEveryone(true)).tickedLabel).toBeNull();
  });

  it("offers to send once something is written and someone is ticked, and again after failures", () => {
    const at = (text: string, choices = NO_BROADCAST_CHOICES, result?: { sent: number }) =>
      broadcastStanding({
        rows,
        choices,
        oneTeam: false,
        text,
        run: result
          ? ({ broadcast: {}, result: { ...result, finished: [], failed: [{}, {}] } } as never)
          : null,
      });
    expect(at(" ")).toMatchObject({
      canSend: false,
      count: "4 of 5 chats and subagents",
      sendLabel: "Send to 4",
    });
    expect(at("Save").canSend).toBe(true);
    expect(at("Save", tickEveryone(false))).toMatchObject({
      canSend: false,
      summary: "Tick at least one.",
      sendLabel: "Send",
    });
    expect(at("", undefined, { sent: 3 })).toMatchObject({
      canSend: true,
      summary: "Sent to 3. 2 may not have it.",
      sendLabel: "Try again",
    });
  });

  it("says who has it and offers nothing more once everyone does", () => {
    expect(
      broadcastStanding({
        rows,
        choices: NO_BROADCAST_CHOICES,
        oneTeam: false,
        text: "Save",
        run: { broadcast: {}, result: { sent: 4, finished: [], failed: [] } } as never,
      }),
    ).toMatchObject({ sent: true, canSend: false, summary: "", sendLabel: "Sent to 4" });
  });
});

describe("a dialog that says itself that it was sent", () => {
  const titleOf = ({ title }: { readonly title: string }) => title;
  const desk = () => {
    let request: BroadcastRequest | null = null;
    const notices: BroadcastNotice[] = [];
    return {
      ...createBroadcastDesk({
        read: () => request,
        write: (next) => void (request = next),
        notify: (notice) => void notices.push(notice),
        dialogSaysSent: true,
      }),
      request: () => request,
      notices,
    };
  };
  const sends = (result: BroadcastResult) => ({ text: "Save", run: async () => result });

  it("stays open with the result, without a notice", async () => {
    const app = desk();
    const broadcast = sends({ sent: 8, finished: [], failed: [] });
    app.open(null);
    app.setDraft(null, "Save");
    await app.run(broadcast, titleOf);
    expect(app.request()?.run?.result?.sent).toBe(8);
    expect(app.draft(null)).toBe("");
    expect(app.notices).toEqual([]);
  });

  it("does not offer the same words again while they are on their way", async () => {
    const app = desk();
    let finish = (_: BroadcastResult) => {};
    const slow = {
      text: "Save",
      run: () => new Promise<BroadcastResult>((resolve) => void (finish = resolve)),
    };
    app.open(null);
    app.setDraft(null, " Save ");
    const running = app.run(slow, titleOf);
    app.close();
    app.open(null);
    expect(app.draft(null)).toBe("");
    // What is written meanwhile is another message, and stays.
    app.setDraft(null, "Then stop");
    finish({ sent: 8, finished: [], failed: [] });
    await running;
    expect(app.draft(null)).toBe("Then stop");
  });

  it("gives the words back when nobody got them", async () => {
    const app = desk();
    app.open(null);
    app.setDraft(null, "Save");
    await app.run(sends({ sent: 0, finished: [], failed: [] }), titleOf);
    expect(app.draft(null)).toBe("Save");
  });

  it("leaves it to a notice once closed, or when nobody got it", async () => {
    const app = desk();
    app.open(null);
    const running = app.run(sends({ sent: 8, finished: [], failed: [] }), titleOf);
    app.close();
    await running;
    app.open(null);
    await app.run(sends({ sent: 0, finished: [], failed: [] }), titleOf);
    expect(app.request()).toBeNull();
    expect(app.notices.map(({ title }) => title)).toEqual(["Sent to 8", "Nothing sent"]);
  });
});

describe("broadcastSummary", () => {
  it("says what happens to each kind, in the words of the rows", () => {
    expect(
      broadcastSummary(
        list([
          chat("a"),
          chat("b"),
          chat("c", { ...running, turnWait: {} }),
          chat("d", { ...running, providerInstanceId: acp }),
          chat("e", { ...running, ...asks("command") }),
          chat("f", waitingOnSubagents),
          chat("g", waitingOnSubagents),
        ]),
      ),
    ).toBe(
      "2 working and 1 waiting: get it now. " +
        "1 working: gets it after this turn, or sooner if its agent can take it. " +
        "1 needs you: reads it once you’ve answered. " +
        "2 waiting: start a new turn.",
    );
  });
});

type Command = { readonly environmentId: EnvironmentId; readonly input: StartThreadTurnInput };
type Answer = AtomCommandResult<unknown, unknown>;

const sent: Answer = AsyncResult.success({ sequence: 1 });
const failure = (error: unknown): Answer => AsyncResult.failure(Cause.fail(error));
const refused = failure(
  new OrchestrationV2DispatchCommandError({
    commandId: CommandId.make("any"),
    commandType: "message.dispatch",
    notAccepted: true,
    message: "This chat is still preparing its worktree.",
  }),
);
const noAnswer = failure(
  new EnvironmentRpcUnavailableError({ environmentId: tower, message: "Tower is not connected." }),
);

/** A server that knows commands by id, as the real one does, and counts what each chat got. */
function harness(threads: ReadonlyArray<EnvironmentThreadShell>) {
  const commands: Command[] = [];
  const got = new Map<string, number>();
  const accepted = new Set<string>();
  const live = new Map(threads.map((thread) => [thread.id, thread]));
  let answer = (_command: Command, accept: () => Answer): Answer | Promise<Answer> => accept();
  let made = 0;
  const create = () =>
    createBroadcast({
      text: "  Save your work  ",
      targets: list(threads),
      newId: () => `id${(made += 1)}`,
      readThread: ({ threadId }) => live.get(threadId) ?? null,
      send: async (command) => {
        commands.push(command);
        return answer(command, () => {
          const id = command.input.commandId!;
          if (!accepted.has(id)) {
            accepted.add(id);
            got.set(command.input.threadId, (got.get(command.input.threadId) ?? 0) + 1);
          }
          return sent;
        });
      },
    });
  return {
    broadcast: create(),
    /** The same words to the same chats, from a dialog opened anew. */
    create,
    commands,
    got,
    live,
    answerWith: (next: typeof answer) => {
      answer = next;
    },
    idsFor: (threadId: string) =>
      commands
        .filter((command) => command.input.threadId === threadId)
        .map((command) => [command.input.commandId, command.input.message.messageId]),
  };
}

describe("createBroadcast", () => {
  it("steers a working chat, starts a waiting one and says how many got it", async () => {
    const { broadcast, commands } = harness([chat("a"), chat("b", waitingOnSubagents)]);
    expect(await broadcast.run()).toEqual({ sent: 2, finished: [], failed: [] });
    expect(
      commands.map(({ environmentId, input }) => [
        environmentId,
        input.threadId,
        input.dispatchMode,
        input.message.text,
        broadcastRecipientCount(input.message.messageId),
      ]),
    ).toEqual([
      [mac, "a", "steer", "Save your work", 2],
      [mac, "b", "auto", "Save your work", 2],
    ]);
  });

  it("sends once per chat when it is started twice", async () => {
    const { broadcast, got } = harness([chat("a"), chat("b")]);
    const [first, second] = await Promise.all([broadcast.run(), broadcast.run()]);
    expect(second).toBe(first);
    await broadcast.run();
    expect([...got]).toEqual([
      ["a", 1],
      ["b", 1],
    ]);
  });

  it("tries only the failed ones again, under the same id when no answer came", async () => {
    const test = harness([chat("a"), chat("b", running, tower)]);
    // It arrived, but the answer was lost on the way back.
    test.answerWith((command, accept) => {
      const result = accept();
      return command.environmentId === tower ? noAnswer : result;
    });
    const first = await test.broadcast.run();
    expect(first.sent).toBe(1);
    expect(first.failed.map(({ target, reason }) => [target.title, reason])).toEqual([
      ["b", "Tower is not connected."],
    ]);
    test.answerWith((_, accept) => accept());
    expect(await test.broadcast.run()).toEqual({ sent: 2, finished: [], failed: [] });
    expect(test.idsFor("a")).toHaveLength(1);
    expect(test.idsFor("b")).toHaveLength(2);
    expect(new Set(test.idsFor("b").map(String)).size).toBe(1);
    expect([...test.got.values()]).toEqual([1, 1]);
  });

  it("reaches nobody twice when the words come back and are sent from a dialog opened anew", async () => {
    const test = harness([chat("a"), chat("b")]);
    let request: BroadcastRequest | null = null;
    const app = createBroadcastDesk({
      read: () => request,
      write: (next) => void (request = next),
      notify: () => {},
    });
    const sendAnew = () => {
      app.open(null);
      return app.run(test.create(), ({ title }) => title);
    };
    // Everything arrived, and every answer was lost on the way back.
    test.answerWith((_, accept) => {
      accept();
      return noAnswer;
    });
    await sendAnew();
    app.close();
    expect(app.draft(null)).toBe("Save your work");
    test.answerWith((_, accept) => accept());
    await sendAnew();
    expect([...test.got.values()]).toEqual([1, 1]);

    // Words typed again later are a message of their own.
    test.answerWith((_, accept) => {
      accept();
      return noAnswer;
    });
    await sendAnew();
    app.setDraft(null, "Save");
    app.setDraft(null, "Save your work");
    test.answerWith((_, accept) => accept());
    await sendAnew();
    expect([...test.got.values()]).toEqual([3, 3]);
  });

  it("takes a new command id only after the server refused the old one", async () => {
    const test = harness([chat("a")]);
    test.answerWith(() => refused);
    expect((await test.broadcast.run()).failed[0]?.reason).toBe(
      "This chat is still preparing its worktree.",
    );
    test.answerWith((_, accept) => accept());
    expect((await test.broadcast.run()).sent).toBe(1);
    const [first, second] = test.idsFor("a");
    expect(second![0]).not.toBe(first![0]);
    expect(second![1]).toBe(first![1]);
    expect(test.got.get("a")).toBe(1);
  });

  it("does not claim a message was lost when only its answer was", async () => {
    const test = harness([chat("a")]);
    test.answerWith((_, accept) => {
      accept();
      return AsyncResult.failure(Cause.interrupt());
    });
    expect((await test.broadcast.run()).failed[0]?.reason).toBe(
      "No answer. Trying again won't send it twice.",
    );
    expect(test.got.get("a")).toBe(1);
  });

  it("gets through when a lost answer turns out to have been a refusal", async () => {
    const test = harness([chat("a")]);
    test.answerWith(() => noAnswer);
    await test.broadcast.run();
    const firstId = test.idsFor("a")[0]?.[0];
    test.answerWith((command, accept) =>
      command.input.commandId === firstId ? refused : accept(),
    );
    expect((await test.broadcast.run()).sent).toBe(1);
    expect(test.idsFor("a")).toHaveLength(3);
    expect(test.got.get("a")).toBe(1);
  });

  it("skips a chat that finished while checking the answer to the first try", async () => {
    const test = harness([chat("a")]);
    test.answerWith(() => noAnswer);
    await test.broadcast.run();
    const firstId = test.idsFor("a")[0]?.[0];
    test.answerWith((command, accept) => {
      if (command.input.commandId !== firstId) return accept();
      test.live.set(ThreadId.make("a"), chat("a", finished));
      return refused;
    });
    const result = await test.broadcast.run();
    expect(result).toMatchObject({ sent: 0, failed: [] });
    expect(result.finished.map((target) => target.title)).toEqual(["a"]);
    expect(test.got.size).toBe(0);
  });

  it("skips and names a chat that finished meanwhile instead of waking it", async () => {
    const threads = [chat("a"), chat("b"), chat("c")];
    const test = harness(threads);
    test.live.set(ThreadId.make("b"), chat("b", finished));
    test.live.delete(ThreadId.make("c"));
    const result = await test.broadcast.run();
    expect(result.sent).toBe(1);
    expect(result.finished.map((target) => target.title)).toEqual(["b", "c"]);
    expect([...test.got]).toEqual([["a", 1]]);
  });

  it("does not wake a chat that finished between a failure and trying again", async () => {
    const test = harness([chat("a")]);
    test.answerWith(() => noAnswer);
    await test.broadcast.run();
    test.live.set(ThreadId.make("a"), chat("a", finished));
    test.answerWith((_, accept) => accept());
    const result = await test.broadcast.run();
    expect(result).toMatchObject({ sent: 0, failed: [] });
    expect(result.finished).toHaveLength(1);
    expect(test.commands).toHaveLength(1);
  });

  it("reaches 150 chats once each, a few at a time", async () => {
    const test = harness(Array.from({ length: 150 }, (_, index) => chat(`chat-${index}`)));
    let atOnce = 0;
    let most = 0;
    test.answerWith(async (_, accept) => {
      most = Math.max(most, ++atOnce);
      await Promise.resolve();
      atOnce -= 1;
      return accept();
    });
    expect((await test.broadcast.run()).sent).toBe(150);
    expect(test.got.size).toBe(150);
    expect(new Set(test.got.values())).toEqual(new Set([1]));
    expect(new Set(test.commands.map((command) => command.input.message.messageId)).size).toBe(150);
    expect(most).toBe(8);
  });

  it("reaches everyone on one computer while another does not answer", async () => {
    const chats = (name: string, environmentId: EnvironmentId) =>
      Array.from({ length: 10 }, (_, index) => chat(`${name}-${index}`, running, environmentId));
    const test = harness([...chats("asleep", tower), ...chats("awake", mac)]);
    // It wakes up once everyone on the other one has the message.
    const wakesUp = Promise.withResolvers<void>();
    let awake = 0;
    test.answerWith(async (command, accept) => {
      if (command.environmentId === tower) await wakesUp.promise;
      else if (++awake === 10) wakesUp.resolve();
      return accept();
    });
    expect((await test.broadcast.run()).sent).toBe(20);
    expect(new Set(test.got.values())).toEqual(new Set([1]));
  });
});

describe("the words around a broadcast", () => {
  it("reads the count from a broadcast's own messages only", () => {
    expect(broadcastRecipientCount("broadcast:17:id:3")).toBe(17);
    expect(broadcastRecipientCount("8c5f-broadcast:17:id")).toBeNull();
    expect(broadcastRecipientCount("broadcast:none:id")).toBeNull();
    expect(broadcastSentLine("broadcast:17:id:3")).toBe("Sent to 17 chats");
    expect(broadcastSentLine("broadcast:1:id:0")).toBeNull();
  });

  it("names a few skipped chats and counts the rest", () => {
    expect(broadcastSkippedLine([])).toBeNull();
    expect(broadcastSkippedLine(["A"])).toBe("Skipped “A”: it had finished.");
    expect(broadcastSkippedLine(["A", "B"])).toBe("Skipped “A” and “B”: they had finished.");
    expect(broadcastSkippedLine(["A", "B", "C", "D", "E"])).toBe(
      "Skipped “A”, “B”, “C” and 2 more: they had finished.",
    );
  });
});
