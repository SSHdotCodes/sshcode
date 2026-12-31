import {
  CommandId,
  EnvironmentId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  SCHEDULE_PAUSED_CHAT_DELETED,
  ScheduledTaskId,
  ThreadId,
  type NeedsYouItem,
  type OutsideAgentSignIn,
  type ScheduledTask,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  buildNeedsYouRows,
  needsYouButtons,
  needsYouDetailText,
  failureWords,
  needsYouEnvironmentRows,
  needsYouKindLabel,
  needsYouLinkCommand,
  needsYouOpensFromRow,
  needsYouPictures,
  needsYouPlanThreadIds,
  needsYouRefreshKey,
  needsYouResetLabel,
  needsYouContinuation,
  withoutResolved,
  type NeedsYouEnvironment,
} from "./needsYou.ts";
import { selectHappeningNow } from "./newChatDashboard.ts";
import { overviewDigestByEnvironment } from "./overviewDigest.ts";
import { overviewAttention } from "./overviewWork.ts";
import { chatNeedsYou } from "./state/chatOrder.ts";
import { presentThreadShell, type EnvironmentThreadShell } from "./state/models.ts";
import { v2ThreadShell } from "./state/orchestrationV2TestFixtures.ts";

const mac = EnvironmentId.make("mac");
const tower = EnvironmentId.make("tower");
const now = Date.parse("2026-11-28T12:00:00.000Z");
const iso = (minutesAgo: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(now - minutesAgo * 60_000));
const at = (minutesAgo: number) => DateTime.makeUnsafe(now - minutesAgo * 60_000);

const shell = (
  id: string,
  overrides: Partial<EnvironmentThreadShell> = {},
  environmentId = mac,
): EnvironmentThreadShell => ({
  ...presentThreadShell(environmentId, {
    ...v2ThreadShell,
    id: ThreadId.make(id),
    title: `Chat ${id}`,
    lineage: { rootThreadId: ThreadId.make(id), parentThreadId: null, relationshipToParent: null },
  }),
  ...overrides,
});

const subagent = (id: string, parent: string, overrides: Partial<EnvironmentThreadShell> = {}) =>
  shell(id, {
    lineage: {
      rootThreadId: ThreadId.make(parent),
      parentThreadId: ThreadId.make(parent),
      relationshipToParent: "subagent",
    },
    ...overrides,
  });

const failed = (completedMinutesAgo: number, errorClass: string | null = "provider_error") => ({
  latestRun: {
    runId: RunId.make("run-1"),
    status: "failed" as const,
    requestedAt: iso(completedMinutesAgo + 1),
    startedAt: iso(completedMinutesAgo + 1),
    completedAt: iso(completedMinutesAgo),
    assistantMessageId: null,
  },
  runtime: {
    status: "failed" as const,
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: "boom\nstack",
    lastErrorClass: errorClass as never,
    updatedAt: iso(completedMinutesAgo),
  },
  lastVisitedAt: null,
});

const item = (
  overrides: Partial<NeedsYouItem> & Pick<NeedsYouItem, "kind" | "id">,
): NeedsYouItem => ({
  threadId: ThreadId.make("a"),
  at: at(10),
  ...overrides,
});

const env = (overrides: Partial<NeedsYouEnvironment>): NeedsYouEnvironment => ({
  environmentId: mac,
  shells: [],
  items: [],
  providers: [],
  scheduledTasks: [],
  outsideAgentSignIns: [],
  ...overrides,
});

const question = (options: number, multiSelect = false): NeedsYouItem =>
  item({
    kind: "question",
    id: `request:q${options}`,
    requestId: RuntimeRequestId.make(`q${options}`),
    responseCapability: "message",
    text: "Which one?",
    questions: [
      {
        id: "pick",
        question: "Which one?",
        multiSelect,
        options: Array.from({ length: options }, (_, index) => ({
          label: index === 1 ? `Option ${index} (Recommended)` : `Option ${index}`,
          description: "",
        })),
      },
    ],
  });

describe("needs you rows", () => {
  it("shows one actionable link pause on surfaces that support Link controls", () => {
    const threadLink = {
      id: CommandId.make("pair"),
      anchorThreadId: ThreadId.make("a"),
      memberIds: [ThreadId.make("a"), ThreadId.make("b")],
      pausedAt: iso(1),
    };
    const shells = [shell("b", { threadLink }), shell("a", { threadLink })];
    const rows = buildNeedsYouRows([env({ shells, includePausedLinks: true })], now);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "link-paused",
      title: "“Chat a” and “Chat b” are only talking",
      text: "Paused after 30 messages with no work in between.",
      actions: [
        { type: "continue-link", label: "Continue" },
        { type: "unlink", label: "Unlink" },
      ],
    });
    expect(buildNeedsYouRows([env({ shells })], now)).toEqual([]);
  });

  it("names a chat without a title as the chat list does", () => {
    const threadLink = {
      id: CommandId.make("pair"),
      anchorThreadId: ThreadId.make("a"),
      memberIds: [ThreadId.make("a"), ThreadId.make("b")],
      pausedAt: iso(1),
    };
    const untitled = { title: "New thread" };
    const shells = [shell("a", { ...untitled, threadLink }), shell("b", { threadLink })];
    const items = [item({ kind: "approval", id: "ask", threadId: ThreadId.make("c") })];
    shells.push(subagent("c", "a", untitled));
    const rows = buildNeedsYouRows([env({ shells, items, includePausedLinks: true })], now);
    expect(rows.map(({ title, leadTitle }) => ({ title, leadTitle }))).toEqual(
      expect.arrayContaining([
        { title: "“New chat” and “Chat b” are only talking", leadTitle: null },
        { title: "New chat", leadTitle: "New chat" },
      ]),
    );
  });

  it("shows a paused second link of a chat with two links", () => {
    const first = {
      id: CommandId.make("first"),
      anchorThreadId: ThreadId.make("a"),
      memberIds: [ThreadId.make("a"), ThreadId.make("b")],
    };
    const second = {
      id: CommandId.make("second"),
      anchorThreadId: ThreadId.make("a"),
      memberIds: [ThreadId.make("a"), ThreadId.make("c")],
      pausedAt: iso(1),
    };
    const shells = [
      shell("a", { threadLink: first, threadLinks: [first, second] }),
      shell("b", { threadLink: first, threadLinks: [first] }),
      shell("c", { threadLink: second, threadLinks: [second] }),
    ];
    const rows = buildNeedsYouRows([env({ shells, includePausedLinks: true })], now);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "link-paused",
      title: "“Chat a” and “Chat c” are only talking",
      actions: [
        { type: "continue-link", linkId: "second" },
        { type: "unlink", linkId: "second" },
      ],
    });
  });

  it("orders by kind, then oldest first, across environments", () => {
    const rows = buildNeedsYouRows(
      [
        env({
          shells: [shell("a", { interactionMode: "plan" }), shell("b", failed(30))],
          items: [
            item({ kind: "plan", id: "plan:1", at: at(50), text: "Plan" }),
            item({ kind: "approval", id: "request:new", at: at(5), responseCapability: "live" }),
          ],
        }),
        env({
          environmentId: tower,
          shells: [shell("a", {}, tower)],
          items: [
            item({ kind: "approval", id: "request:old", at: at(40), responseCapability: "live" }),
            item({ kind: "secret", id: "secret:1", at: at(90), text: "Stripe key" }),
          ],
        }),
      ],
      now,
    );
    expect(rows.map((row) => `${row.environmentId}:${row.kind}`)).toEqual([
      "tower:approval",
      "mac:approval",
      "tower:secret",
      "mac:plan",
      "mac:failed",
    ]);
  });

  it("ignores kinds a newer server adds and rows whose chat is gone, archived or snoozed", () => {
    const snoozed = shell("snoozed", {
      snoozedUntil: DateTime.formatIso(DateTime.makeUnsafe(now + 60 * 60_000)),
      hasActionableProposedPlan: true,
      runtime: {
        status: "failed",
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: null,
        lastError: "boom",
        updatedAt: iso(1),
      },
    });
    const woke = shell("woke", {
      snoozedUntil: DateTime.formatIso(DateTime.makeUnsafe(now - 60_000)),
      hasActionableProposedPlan: true,
    });
    const rows = needsYouEnvironmentRows(
      env({
        shells: [shell("a"), shell("archived", { archivedAt: iso(1) }), snoozed, woke],
        items: [
          item({ kind: "future-kind", id: "x:1" }),
          item({ kind: "approval", id: "request:archived", threadId: ThreadId.make("archived") }),
          item({ kind: "approval", id: "request:snoozed", threadId: ThreadId.make("snoozed") }),
          item({ kind: "approval", id: "request:missing", threadId: ThreadId.make("missing") }),
          item({ kind: "approval", id: "request:ok", responseCapability: "live" }),
        ],
      }),
      now,
    );
    expect(rows.map((row) => row.key)).toEqual(["mac:request:ok", "mac:plan-shell:woke"]);
  });

  it("never cuts an emoji in a long question in half", () => {
    const text = `${"a".repeat(238)}🚀 which one?`;
    const [row] = needsYouEnvironmentRows(
      env({ shells: [shell("a")], items: [item({ kind: "question", id: "q", text })] }),
      now,
    );
    expect(row!.text).toBe(`${"a".repeat(238)}…`);
  });

  it("keeps the end of a long question that is answered in its row", () => {
    const text = `${"The soil is heavy. ".repeat(20)}\nShould I add sand first?`;
    const [row] = needsYouEnvironmentRows(
      env({ shells: [shell("a")], items: [{ ...question(2), text }] }),
      now,
    );
    expect(row!.text).toBe(text);
  });

  it("offers Approve and Deny only for a live approval, as the provider allows", () => {
    const [live, allowOnly, gone] = needsYouEnvironmentRows(
      env({
        shells: [shell("a")],
        items: [
          item({ kind: "approval", id: "r1", responseCapability: "live", text: "rm -rf build" }),
          item({
            kind: "approval",
            id: "r2",
            responseCapability: "live",
            approvalOptions: [{ decision: "accept", label: "Allow" }],
          }),
          item({ kind: "approval", id: "r3", responseCapability: "not_resumable" }),
        ],
      }),
      now,
    );
    expect(live?.text).toBe("rm -rf build");
    expect(live?.actions.map((action) => action.label)).toEqual(["Approve", "Decline", "Open"]);
    expect(allowOnly?.actions.map((action) => action.label)).toEqual(["Approve", "Open"]);
    expect(gone?.actions.map((action) => action.label)).toEqual(["Open"]);
  });

  it("shows a question's options only for one single-select question of at most four", () => {
    const actions = (value: NeedsYouItem) =>
      needsYouEnvironmentRows(env({ shells: [shell("a")], items: [value] }), now)[0]!.actions.map(
        (action) => action.label,
      );
    // The recommended option comes first, without its mark.
    expect(actions(question(3))).toEqual(["Option 1", "Option 0", "Option 2", "Open"]);
    expect(actions(question(5))).toEqual(["Open"]);
    expect(actions(question(2, true))).toEqual(["Open"]);
    const recommended = needsYouEnvironmentRows(
      env({ shells: [shell("a")], items: [question(2)] }),
      now,
    )[0]!.actions[0];
    expect(recommended).toMatchObject({
      type: "answer",
      recommended: true,
      answer: "Option 1 (Recommended)",
    });
  });

  it("shows a question card's pictures small instead of answering blind", () => {
    const picture = (name: string) => ({
      attachmentId: `a-${name}`,
      name: `${name}.png`,
      mimeType: "image/png",
    });
    const card = (options: number, withReference: boolean) => {
      const base = question(options);
      const [only] = base.questions!;
      return {
        ...base,
        questions: [
          {
            ...only!,
            ...(withReference ? { image: picture("context") } : {}),
            options: only!.options.map((option, index) => ({
              ...option,
              image: picture(`option-${index}`),
            })),
          },
        ],
      };
    };
    const row = (value: NeedsYouItem) =>
      needsYouEnvironmentRows(env({ shells: [shell("a")], items: [value] }), now)[0]!;

    // Two options answer in place, each with its picture on its button.
    const inPlace = row(card(2, true));
    expect(
      needsYouButtons(inPlace).map((action) =>
        action.type === "answer" ? [action.label, action.image?.name] : [],
      ),
    ).toEqual([
      ["Option 1", "option-1.png"],
      ["Option 0", "option-0.png"],
    ]);
    expect(needsYouPictures(inPlace)).toMatchObject({
      reference: { name: "context.png" },
      options: [],
      more: 0,
    });
    expect(needsYouPictures(inPlace)?.gallery.map((image) => image.name)).toEqual([
      "context.png",
      "option-0.png",
      "option-1.png",
    ]);

    // Six options cannot answer in place: the first four pictures, then "+2" opens the chat.
    const many = needsYouPictures(row(card(6, false)));
    expect(many?.reference).toBeNull();
    expect(many?.options.map((image) => image.name)).toEqual([
      "option-0.png",
      "option-1.png",
      "option-2.png",
      "option-3.png",
    ]);
    expect(many?.more).toBe(2);

    expect(needsYouPictures(row(question(2)))).toBeNull();
  });

  it("sends a delegated subagent's question to its lead chat and names the lead", () => {
    const child = subagent("child", "lead", { forkedFrom: { type: "node" } as never });
    const [row] = needsYouEnvironmentRows(
      env({
        shells: [shell("lead"), child],
        items: [{ ...question(2), threadId: ThreadId.make("child") }],
      }),
      now,
    );
    expect(row).toMatchObject({
      title: "Chat child",
      leadTitle: "Chat lead",
      openThreadId: "lead",
    });
    expect(row?.actions.map((action) => action.label)).toEqual(["Open"]);
  });

  it("lists a subagent's question only once its lead has left it", () => {
    const child = subagent("child", "lead", { forkedFrom: { type: "node" } as never });
    const rowsWith = (leadStatus: "running" | "idle", minutesAgo: number) =>
      needsYouEnvironmentRows(
        env({
          shells: [
            shell("lead", {
              runtime: { ...failed(1).runtime, status: leadStatus, lastErrorClass: null },
            }),
            child,
          ],
          items: [{ ...question(2), at: at(minutesAgo), threadId: child.id }],
        }),
        now,
      );
    // At work on it, or just being woken by it.
    expect(rowsWith("running", 5)).toEqual([]);
    expect(rowsWith("idle", 0)).toEqual([]);
    expect(rowsWith("idle", 5).map((row) => row.leadTitle)).toEqual(["Chat lead"]);
  });

  it("omits a leftover question on a finished local subagent, matching the sidebar", () => {
    const finishedLocal = subagent("child-done", "lead", {
      forkedFrom: { type: "node" } as never,
      latestRun: {
        runId: RunId.make("run-child"),
        status: "completed",
        requestedAt: iso(10),
        startedAt: iso(10),
        completedAt: iso(5),
        assistantMessageId: null,
      },
      runtime: {
        providerName: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        status: "completed",
        activeRunId: null,
        lastError: null,
        lastErrorClass: null,
        usageLimitResetAt: null,
        updatedAt: iso(5),
      },
    });
    const finishedRemote = subagent("child-remote", "lead", {
      lineage: {
        rootThreadId: ThreadId.make("lead"),
        parentThreadId: ThreadId.make("lead"),
        parentEnvironmentId: tower,
        relationshipToParent: "subagent",
      },
      latestRun: finishedLocal.latestRun,
      runtime: finishedLocal.runtime,
    });
    const rows = needsYouEnvironmentRows(
      env({
        shells: [shell("lead"), finishedLocal, finishedRemote],
        items: [
          { ...question(2), id: "request:q-local", threadId: finishedLocal.id },
          { ...question(2), id: "request:q-remote", threadId: finishedRemote.id },
        ],
      }),
      now,
    );
    expect(rows.map((row) => row.threadId)).toEqual([finishedRemote.id]);
  });

  it("says when a chat that hit its limit goes on by itself", () => {
    const limited = failed(10, "usage_limit");
    const { runId } = limited.latestRun!;
    const resetAt = iso(-30);
    const text = (autoResume: boolean, stoppedRun = runId) =>
      needsYouEnvironmentRows(
        env({
          shells: [
            shell("limited", {
              ...limited,
              limitRecovery: { runId: stoppedRun, resetAt, autoResume },
            }),
          ],
        }),
        now,
      ).map((row) => row.text);
    expect(text(true)).toEqual(["Hit its usage limit and goes on by itself"]);
    expect(text(false)).toEqual(["Hit its usage limit"]);
    // An older stop's choice says nothing about this one.
    expect(text(true, RunId.make("run-before"))).toEqual(["Hit its usage limit"]);
  });

  it("lists a failure until the chat is opened; Retry only for a limit that has reset", () => {
    const rows = needsYouEnvironmentRows(
      env({
        shells: [
          shell("broken", failed(10)),
          shell("seen", { ...failed(10), lastVisitedAt: iso(5) }),
          shell("old", failed(60 * 25)),
          shell("limited", {
            ...failed(10, "usage_limit"),
            runtime: { ...failed(10, "usage_limit").runtime, usageLimitResetAt: iso(-30) },
          }),
          shell("reset", {
            ...failed(20, "usage_limit"),
            runtime: { ...failed(20, "usage_limit").runtime, usageLimitResetAt: iso(5) },
          }),
        ],
      }),
      now,
    );
    expect(rows.map((row) => [row.title, row.text, row.actions.map((a) => a.label)])).toEqual([
      ["Chat broken", "boom", ["Open"]],
      ["Chat limited", "Hit its usage limit", ["Open"]],
      ["Chat reset", "Hit its usage limit", ["Try again", "Open"]],
    ]);
    expect(rows[1]?.resetsAt).toBe(now + 30 * 60_000);
  });

  it("asks once for a sign-in that stopped several chats", () => {
    const instanceId = ProviderInstanceId.make("codex");
    const provider = {
      instanceId,
      displayName: "Max 2",
      enabled: true,
      installed: true,
      // The program's own check has not noticed yet.
      auth: { status: "authenticated" },
      checkedAt: iso(1),
      recentFailure: {
        kind: "authentication_error",
        message: "Signed out. Sign in again.",
        occurredAt: iso(12),
      },
    } as unknown as ServerProvider;
    const stopped = failed(10, "authentication_error");
    const rows = (providers: ReadonlyArray<ServerProvider>) =>
      needsYouEnvironmentRows(
        env({
          shells: [
            shell("a", { ...stopped, providerInstanceId: instanceId }),
            shell("b", { ...stopped, providerInstanceId: instanceId }),
            shell("c", { ...failed(10), providerInstanceId: instanceId }),
          ],
          providers,
        }),
        now,
      ).map((row) => [row.title, row.text, row.actions.map((action) => action.label)]);
    expect(rows([provider])).toEqual([
      ["Chat c", "boom", ["Open"]],
      ["Max 2", "Needs you to sign in. 2 chats stopped.", ["Sign in"]],
    ]);
    // Signed in again: a chat that has not gone on is listed by itself.
    const { recentFailure: _signedOut, ...signedIn } = provider;
    expect(rows([signedIn]).map(([title]) => title)).toEqual(["Chat a", "Chat b", "Chat c"]);
  });

  it("leads Overview with a sign-in that stopped chats, as their failures would", () => {
    const instanceId = ProviderInstanceId.make("codex");
    const provider = {
      instanceId,
      displayName: "Max 2",
      enabled: true,
      installed: true,
      auth: { status: "unauthenticated" },
      checkedAt: iso(1),
    } as unknown as ServerProvider;
    const lead = (over: Parameters<typeof shell>[1]) =>
      overviewAttention(
        buildNeedsYouRows(
          [
            env({
              shells: [shell("a", { ...over, providerInstanceId: instanceId })],
              providers: [provider],
            }),
          ],
          now,
        ),
        now,
      ).current.map((row) => row.kind);
    expect(lead(failed(10, "authentication_error"))).toEqual(["sign-in"]);
    // Nothing stopped: a chat that finished on it long ago is no decision for now.
    expect(lead({})).toEqual([]);
  });

  it("keeps that sign-in in front when a chat stops days after the account was signed out", () => {
    const instanceId = ProviderInstanceId.make("codex");
    const provider = {
      instanceId,
      displayName: "Max 2",
      enabled: true,
      installed: true,
      auth: { status: "authenticated" },
      checkedAt: iso(1),
      // The first run that found it signed out. Later ones leave it as it is.
      recentFailure: {
        kind: "authentication_error",
        message: "Sign in again.",
        occurredAt: iso(3 * 24 * 60),
      },
    } as unknown as ServerProvider;
    const stopped = (id: string, minutesAgo: number) =>
      shell(id, { ...failed(minutesAgo, "authentication_error"), providerInstanceId: instanceId });
    const rows = buildNeedsYouRows(
      [env({ shells: [stopped("a", 90), stopped("b", 10)], providers: [provider] })],
      now,
    );
    expect(rows.map((row) => [row.kind, row.stoppedChats, row.since])).toEqual([
      ["sign-in", 2, now - 10 * 60_000],
    ]);
    expect(overviewAttention(rows, now).current).toHaveLength(1);
  });

  it("names a full disk, which is no error of the provider", () => {
    expect(failureWords("provider_error", "ENOSPC: no space left on device, write")).toBe(
      "Stopped: the disk is full",
    );
  });

  it("tells a refused API key from a sign-in that ended", () => {
    expect(failureWords("authentication_error", "Invalid API key")).toBe(
      "Stopped: the API key was refused",
    );
    expect(failureWords("authentication_error", "Unauthorized")).toBe(
      "Stopped: the account is signed out",
    );
  });

  it.each([
    ["transport_error", "Claude was killed by signal SIGKILL."],
    ["transport_error", "Pi process exited unexpectedly with code 1."],
    ["transport_error", "Muse stopped sending responses."],
    [
      "transport_error",
      "OpenCode’s server stopped before it finished this turn. Send a message to continue.",
    ],
    [
      "provider_error",
      "The agent's program stopped unexpectedly with code 0. Retry the turn to go on.",
    ],
  ] as const)("says that an agent's program ended, not %s: %s", (errorClass, message) => {
    expect(failureWords(errorClass, message)).toBe(message);
    expect(failureWords("transport_error", "fetch failed")).toBe(
      "Lost the connection to the provider",
    );
  });

  it("explains a stopped agent without a signal name in Overview", () => {
    const stopped = failed(1, "transport_error");
    stopped.runtime.lastError = "Claude was killed by signal SIGKILL.";
    const rows = needsYouEnvironmentRows(env({ shells: [shell("a", stopped)] }), now);
    expect(rows.map(needsYouDetailText)).toEqual(["Failed · Claude stopped unexpectedly."]);
  });

  it("lists a failed subagent only while its lead is not working on it", () => {
    const rowsWith = (leadStatus: "running" | "completed") =>
      needsYouEnvironmentRows(
        env({
          shells: [
            shell("lead", {
              runtime: { ...failed(1).runtime, status: leadStatus, lastErrorClass: null },
            }),
            subagent("child", "lead", failed(5)),
          ],
        }),
        now,
      ).filter((row) => row.threadId === "child");
    expect(rowsWith("running")).toEqual([]);
    expect(
      rowsWith("completed").map((row) => [row.leadTitle, row.actions.map((a) => a.label)]),
    ).toEqual([["Chat lead", ["Open"]]]);
  });

  it("maps restarts, monitors, board questions, sign-in, tasks and outside agents", () => {
    const provider = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      displayName: "Claude",
      enabled: true,
      installed: true,
      auth: { status: "unauthenticated" },
      checkedAt: iso(20),
    } as unknown as ServerProvider;
    const task = {
      id: ScheduledTaskId.make("task-1"),
      title: "Nightly report",
      enabled: true,
      schedule: { type: "fixed_time", timeOfDay: "22:00" },
      threadId: ThreadId.make("a"),
      lastRunAt: iso(120),
      lastRunStatus: "failed",
      lastRunError: "Provider instance is disabled",
    } as unknown as ScheduledTask;
    const signIn: OutsideAgentSignIn = {
      id: "sign-in-1" as never,
      code: "1234",
      clientName: "Raycast",
      redirectHost: "localhost",
      requestedAt: now - 60_000,
      expiresAt: now + 60_000,
    };
    const rows = buildNeedsYouRows(
      [
        env({
          shells: [shell("a", { providerInstanceId: provider.instanceId })],
          items: [
            item({
              kind: "restart-stopped",
              id: "restart:1",
              runId: RunId.make("run-1"),
              reason: "limit",
            }),
            item({ kind: "monitor-died", id: "monitor:1", text: "CI watch" }),
            item({ kind: "board-question", id: "board:1", text: "Ship it?", postId: "p1" }),
          ],
          providers: [provider],
          scheduledTasks: [
            task,
            { ...task, id: ScheduledTaskId.make("ok"), lastRunStatus: "succeeded" },
          ],
          outsideAgentSignIns: [signIn, { ...signIn, id: "expired" as never, expiresAt: now - 1 }],
        }),
      ],
      now,
    );
    expect(
      rows.map((row) => [row.kind, row.title, row.text, row.actions.map((a) => a.label)]),
    ).toEqual([
      ["question", "Chat a", "Ship it?", ["Open"]],
      ["restart-stopped", "Chat a", "Restarted too often in a row", ["Continue", "Open"]],
      ["sign-in", "Claude", "Needs you to sign in", ["Sign in"]],
      ["scheduled-task", "Nightly report", "Provider instance is disabled", ["Run now", "Open"]],
      ["monitor-died", "Chat a", "Stopped: CI watch", ["Open"]],
      ["outside-agent", "Raycast", "Asks to sign in to SSHCode", ["Review"]],
    ]);
  });

  it("drops cached stops after a visit elsewhere or a new run", () => {
    const items = [
      item({ kind: "monitor-died", id: "monitor:1" }),
      item({ kind: "restart-stopped", id: "restart:1", runId: RunId.make("run-1") }),
    ];
    const list = (chat: EnvironmentThreadShell) =>
      needsYouEnvironmentRows(env({ shells: [chat], items }), now).map((row) => row.kind);
    const chat = shell("a", { latestRun: { ...failed(10).latestRun, status: "interrupted" } });
    expect(list(chat)).toEqual(["monitor-died", "restart-stopped"]);
    expect(list({ ...chat, settledOverride: "settled", settledAt: iso(1) })).toEqual([]);
    expect(list({ ...chat, lastVisitedAt: iso(10) })).toEqual([]);
    expect(
      list({ ...chat, latestRun: { ...chat.latestRun!, runId: RunId.make("run-2") } }),
    ).toEqual(["monitor-died"]);
  });

  it("keeps a chat's current work and results visible beside older monitor and schedule failures", () => {
    const chat = presentThreadShell(mac, {
      ...v2ThreadShell,
      id: ThreadId.make("a"),
      latestRunId: RunId.make("run"),
      status: "completed",
      latestRunCompletedAt: at(2),
    });
    const running = presentThreadShell(mac, {
      ...v2ThreadShell,
      id: ThreadId.make("b"),
      latestRunId: RunId.make("active"),
      status: "running",
      activeRunId: RunId.make("active"),
      updatedAt: at(1),
    });
    const shells = [chat, running];
    const rows = needsYouEnvironmentRows(
      env({
        shells,
        items: [item({ kind: "monitor-died", id: "monitor:1" })],
        scheduledTasks: [
          {
            id: ScheduledTaskId.make("report"),
            threadId: running.id,
            title: "Weekly report",
            schedule: { type: "interval", everyMs: 604800000 },
            enabled: true,
            lastRunStatus: "failed",
            lastRunAt: iso(30),
          } as ScheduledTask,
        ],
      }),
      now,
    );
    expect(rows.map((row) => row.kind)).toEqual(["monitor-died", "scheduled-task"]);
    const digest = overviewDigestByEnvironment(shells, rows, now - 3600000, now);
    expect(digest.finished.map((row) => row.shell.id)).toEqual(["a"]);
    expect(digest.working.map((row) => row.shell.id)).toEqual(["b"]);
  });

  it("opens failed webhook tasks without offering a run that requires a delivery", () => {
    const task = {
      id: ScheduledTaskId.make("build"),
      title: "Build webhook",
      enabled: true,
      schedule: { type: "webhook", signature: null },
      threadId: null,
      lastRunAt: iso(60),
      lastRunStatus: "failed",
      lastRunError: "Could not open its project.",
    } as ScheduledTask;
    const rows = needsYouEnvironmentRows(env({ scheduledTasks: [task] }), now);
    expect(rows.map((row) => row.actions.map((action) => action.type))).toEqual([["open"]]);
  });

  it("tells once of a schedule that turned itself off, not of one the person paused", () => {
    const task = {
      id: ScheduledTaskId.make("gone"),
      title: "Nightly report",
      enabled: false,
      threadId: ThreadId.make("deleted"),
      lastRunAt: iso(60),
      lastRunStatus: "failed",
      lastRunError: SCHEDULE_PAUSED_CHAT_DELETED,
    } as unknown as ScheduledTask;
    const rows = needsYouEnvironmentRows(
      env({
        scheduledTasks: [
          task,
          { ...task, id: ScheduledTaskId.make("paused"), lastRunError: "Could not load its chat." },
        ],
      }),
      now,
    );
    expect(rows.map((row) => [row.title, row.text, row.openThreadId, row.actions])).toEqual([
      ["Nightly report", "Paused: its chat was deleted.", null, [{ type: "open", label: "Open" }]],
    ]);
  });

  it("names each kind in plain words and keeps Open off the button row", () => {
    const rows = needsYouEnvironmentRows(
      env({
        shells: [shell("a")],
        items: [
          item({ kind: "secret", id: "secret:1", text: "QA deploy token" }),
          item({ kind: "secret", id: "secret:2", text: "STRIPE_KEY", detail: "API key" }),
          item({ kind: "restart-stopped", id: "restart:1", runId: RunId.make("run-1") }),
        ],
      }),
      now,
    );
    expect(
      rows.map((row) => [
        needsYouKindLabel(row),
        row.text,
        needsYouOpensFromRow(row),
        needsYouButtons(row).map((action) => action.label),
      ]),
    ).toEqual([
      ["Needs a key", "QA deploy token", true, []],
      ["API key", "STRIPE_KEY", true, []],
      ["Interrupted", "Stopped by a restart", true, ["Continue"]],
    ]);
  });

  it("skips a signed-out provider nothing runs on", () => {
    const provider = {
      instanceId: ProviderInstanceId.make("grok"),
      enabled: true,
      installed: true,
      auth: { status: "unauthenticated" },
      checkedAt: iso(1),
    } as unknown as ServerProvider;
    expect(
      needsYouEnvironmentRows(env({ shells: [shell("a")], providers: [provider] }), now),
    ).toEqual([]);
  });

  it("keeps a question in Needs you when the list is unavailable, without guessing answers", () => {
    const requestId = RuntimeRequestId.make("q2");
    const waiting = presentThreadShell(mac, {
      ...v2ThreadShell,
      id: ThreadId.make("a"),
      status: "running",
      activeRunId: RunId.make("run"),
      pendingRuntimeRequest: { id: requestId, kind: "user_input", createdAt: at(10) },
    });
    const shells = [waiting];
    const list = (items: NeedsYouEnvironment["items"]) =>
      needsYouEnvironmentRows(env({ shells, items }), now);
    const fallback = list(null);
    expect(fallback).toMatchObject([
      { kind: "question", openThreadId: "a", since: now - 600000, actions: [{ type: "open" }] },
    ]);
    expect(list([])).toEqual(fallback);
    expect(overviewDigestByEnvironment(shells, fallback, now - 3600000, now).working).toEqual([]);
    const full = list([question(2)]);
    expect(full).toHaveLength(1);
    expect(full[0]?.key).toBe(fallback[0]?.key);
    expect(needsYouButtons(full[0]!)).toHaveLength(2);
    expect(withoutResolved(fallback, new Set([full[0]!.key]))).toEqual([]);
  });

  it("keeps missing approvals and key requests distinct and skips internal work", () => {
    const pending = (
      id: string,
      kind: "command" | "user_input" | "dynamic_tool_call" | "auth_refresh",
    ) =>
      presentThreadShell(mac, {
        ...v2ThreadShell,
        id: ThreadId.make(id),
        pendingRuntimeRequest: { id: RuntimeRequestId.make(id), kind, createdAt: at(4) },
      });
    const shells = [
      pending("first", "command"),
      pending("turn-item:secret-request:api-key:second", "user_input"),
      pending("third", "dynamic_tool_call"),
      pending("fourth", "auth_refresh"),
    ];
    const rows = needsYouEnvironmentRows(env({ shells, items: null }), now);
    expect(rows.map(needsYouKindLabel)).toEqual(["Approval", "API key"]);
    expect(rows.flatMap(needsYouButtons)).toEqual([]);
  });

  it("offers an active plan only in Plan mode, even while the server list catches up", () => {
    const plan = item({ kind: "plan", id: "plan:1", threadId: v2ThreadShell.id });
    for (const interactionMode of ["default", "plan"] as const) {
      const chat = presentThreadShell(mac, {
        ...v2ThreadShell,
        interactionMode,
        hasActionableProposedPlan: true,
      });
      const expected = interactionMode === "plan";
      expect(chatNeedsYou(chat, undefined, now)).toBe(expected);
      expect(needsYouPlanThreadIds([chat])).toEqual(expected ? [chat.id] : []);
      for (const items of [null, [plan]]) {
        const rows = needsYouEnvironmentRows(env({ shells: [chat], items }), now);
        expect(rows.map((row) => row.kind)).toEqual(expected ? ["plan"] : []);
      }
    }
  });

  it("shows a plan from the shell when the server list is behind or missing", () => {
    const planShell = shell("a", { interactionMode: "plan", hasActionableProposedPlan: true });
    const unavailable = needsYouEnvironmentRows(env({ shells: [planShell], items: null }), now);
    expect(unavailable.map((row) => row.kind)).toEqual(["plan"]);
    const fromShell = needsYouEnvironmentRows(env({ shells: [planShell], items: [] }), now);
    expect(fromShell.map((row) => [row.kind, row.text])).toEqual([["plan", "Ready to review"]]);
    const listed = needsYouEnvironmentRows(
      env({
        shells: [planShell],
        items: [item({ kind: "plan", id: "plan:1", text: "Move to SQLite" })],
      }),
      now,
    );
    expect(listed.map((row) => row.text)).toEqual(["Move to SQLite"]);
    expect(needsYouPlanThreadIds([planShell, shell("b")])).toEqual(["a"]);
  });

  it("hides a row the person acted on, and keeps it when the action failed", () => {
    const rows = needsYouEnvironmentRows(
      env({
        shells: [shell("a")],
        items: [
          item({ kind: "approval", id: "r1", responseCapability: "live" }),
          item({ kind: "approval", id: "r2", responseCapability: "live" }),
        ],
      }),
      now,
    );
    // A success adds the key; a failure leaves the set as it was.
    expect(withoutResolved(rows, new Set(["mac:r1"])).map((row) => row.key)).toEqual(["mac:r2"]);
    expect(withoutResolved(rows, new Set())).toBe(rows);
  });

  it("takes settled work out of Needs you but keeps a subagent's live approval", () => {
    const settled = { settledOverride: "settled" as const, settledAt: iso(1) };
    const leads = [
      shell("failed", { ...failed(30), ...settled }),
      shell("plan", { interactionMode: "plan", hasActionableProposedPlan: true, ...settled }),
      shell("lead", { pendingSubagentRequest: "approval", ...settled }),
    ];
    const chats = [...leads, subagent("child", "lead", { hasPendingApprovals: true })];
    const items = [
      item({ kind: "plan", id: "plan:1", threadId: ThreadId.make("plan") }),
      item({ kind: "approval", id: "approval:1", threadId: ThreadId.make("child") }),
    ];
    const rows = buildNeedsYouRows([env({ shells: chats, items })], now);
    expect(rows.map((row) => row.threadId)).toEqual(["child"]);
    expect(needsYouPlanThreadIds(chats)).toEqual([]);
    expect(
      leads.filter((chat) => chatNeedsYou(chat, undefined, now)).map((chat) => chat.id),
    ).toEqual(["lead"]);
    expect(selectHappeningNow(chats, { now, connectionPhase: () => "connected" }).needsYou).toBe(1);
  });

  it("leads Overview with the chats every other place counts as needing you", () => {
    const running = { ...failed(0).runtime, status: "running" as const, lastError: null };
    const chats = [
      shell("question", { hasPendingUserInput: true, runtime: running }),
      shell("plan", { interactionMode: "plan", hasActionableProposedPlan: true }),
      shell("failed", failed(30)),
      // None of these: opened since, at work again on its plan, put away, only finished.
      shell("failed-opened", { ...failed(30), lastVisitedAt: iso(5) }),
      shell("plan-replanning", {
        interactionMode: "plan",
        hasActionableProposedPlan: true,
        runtime: running,
      }),
      shell("snoozed", { hasPendingApprovals: true, snoozedUntil: iso(-60) }),
      shell("finished"),
      subagent("failed-subagent", "finished", failed(30)),
    ];
    const items = [
      { ...question(2), threadId: ThreadId.make("question") },
      item({ kind: "plan", id: "plan:1", threadId: ThreadId.make("plan") }),
      item({ kind: "plan", id: "plan:2", threadId: ThreadId.make("plan-replanning") }),
      item({ kind: "approval", id: "approval:1", threadId: ThreadId.make("snoozed") }),
    ];
    const { current } = overviewAttention(
      buildNeedsYouRows([env({ shells: chats, items })], now),
      now,
    );
    const expected = ["failed", "plan", "question"];
    expect(current.map((row) => row.threadId).sort()).toEqual(expected);
    expect(
      chats
        .filter((chat) => chatNeedsYou(chat, undefined, now))
        .map((chat) => chat.id)
        .sort(),
    ).toEqual(expected);
    const rightNow = selectHappeningNow(chats, { now, connectionPhase: () => "connected" });
    expect(
      rightNow.entries
        .filter((entry) => entry.needsYou)
        .map((entry) => entry.thread.id)
        .sort(),
    ).toEqual(expected);
    expect(rightNow).toMatchObject({ needsYou: 3, working: 1 });
    expect(rightNow.entries.find((entry) => entry.thread.id === "failed")?.box.status).toBe(
      "Failed",
    );
  });

  it("asks the server again only when waiting state changes", () => {
    const quiet = [shell("a"), shell("b")];
    expect(needsYouRefreshKey(quiet)).toBe("");
    const waiting = shell("a", {
      source: {
        ...shell("a").source,
        pendingRuntimeRequest: { id: "req", kind: "command", createdAt: at(1) } as never,
      },
    });
    expect(needsYouRefreshKey([waiting, shell("b")])).not.toBe("");
    expect(needsYouRefreshKey([waiting, shell("b", { title: "Renamed" })])).toBe(
      needsYouRefreshKey([waiting, shell("b")]),
    );
    const running = shell("a", {
      runtime: {
        status: "running",
        activeRunId: null,
        providerInstanceId: shell("a").providerInstanceId,
        providerName: null,
        lastError: null,
        updatedAt: iso(1),
      },
    });
    const runningWithSubagentQuestion = shell("a", {
      runtime: running.runtime,
      pendingSubagentRequest: "user_input",
    });
    expect(needsYouRefreshKey([runningWithSubagentQuestion])).not.toBe(
      needsYouRefreshKey([running]),
    );
  });
});

describe("needsYouContinuation", () => {
  const runId = RunId.make("run-1");
  const row = (
    kind: "restart-stopped" | "failed",
    status: "interrupted" | "cancelled" | "failed",
  ) =>
    needsYouEnvironmentRows(
      env({
        shells: [
          shell("a", {
            ...failed(10),
            latestRun: { ...failed(10).latestRun, status },
            runtime: { ...failed(10, status === "failed" ? "usage_limit" : null).runtime, status },
          }),
        ],
        items:
          kind === "restart-stopped"
            ? [item({ kind: "restart-stopped", id: "restart:1", runId })]
            : [],
      }),
      now,
    ).find((candidate) => candidate.kind === kind)!;

  it("continues the clock even when a restart cancelled the run and Resume is unavailable", () => {
    expect(needsYouContinuation(row("restart-stopped", "cancelled"))).toEqual({
      continueWorkOfRunId: runId,
    });
    expect(needsYouContinuation(row("restart-stopped", "interrupted"))).toEqual({
      manualContinuationOfRunId: runId,
    });
    expect(needsYouContinuation(row("failed", "failed"))).toEqual({
      manualContinuationOfRunId: runId,
    });
  });
});

describe("Link pause row actions", () => {
  const threadLink = {
    id: CommandId.make("pair"),
    anchorThreadId: ThreadId.make("a"),
    memberIds: [ThreadId.make("a"), ThreadId.make("b")],
    pausedAt: iso(1),
  };
  const [row] = buildNeedsYouRows(
    [
      env({
        shells: [shell("a", { threadLink }), shell("b", { threadLink })],
        includePausedLinks: true,
      }),
    ],
    now,
  );

  it("sends Continue and Unlink as Link commands for the pair", () => {
    const commandId = CommandId.make("cmd");
    const [continueAction, unlinkAction] = needsYouButtons(row!);
    expect(needsYouLinkCommand(row!, continueAction!, commandId)).toEqual({
      action: "continue",
      commandId,
      threadId: "a",
      linkId: "pair",
    });
    expect(needsYouLinkCommand(row!, unlinkAction!, commandId)).toMatchObject({
      action: "unlink",
      linkId: "pair",
    });
    expect(needsYouLinkCommand(row!, { type: "open", label: "Open" }, commandId)).toBeNull();
  });

  it("shows the pause text alone and other rows after their kind", () => {
    expect(needsYouDetailText(row!)).toBe("Paused after 30 messages with no work in between.");
    expect(needsYouDetailText({ kind: "plan", item: null, text: "Ready" })).toBe("Plan · Ready");
    expect(
      needsYouDetailText({ kind: "failed", item: null, text: "Stopped: the disk is full" }),
    ).toBe("Failed · The disk is full");
    expect(
      needsYouDetailText({ kind: "failed", item: null, text: "Stopped: the API key was refused" }),
    ).toBe("Failed · The API key was refused");
  });
});

describe("remote link rows", () => {
  const remoteLink = {
    id: CommandId.make("remote"),
    anchorThreadId: ThreadId.make("a"),
    memberIds: [ThreadId.make("a")],
    remote: {
      role: "host" as const,
      audience: "other" as const,
      peerName: "Workstation",
      peerWorking: false,
      policy: { incoming: "hold" as const, folder: "read" as const, showModel: false },
      state: "pending" as const,
      matchCode: "4821",
      heldCount: 2,
    },
  };
  const remoteShell = shell("a", { threadLink: remoteLink, threadLinks: [remoteLink] });

  it("is hidden entirely unless the remote capability is included", () => {
    expect(needsYouEnvironmentRows(env({ shells: [remoteShell] }), now)).toEqual([]);
    const rows = needsYouEnvironmentRows(
      env({ shells: [remoteShell], includeRemoteLinks: true }),
      now,
    );
    expect(rows.map((row) => row.kind).sort()).toEqual(["remote-held", "remote-link-request"]);
  });

  it("keeps the exact held row text and inline approve/review actions", () => {
    const rows = needsYouEnvironmentRows(
      env({ shells: [remoteShell], includeRemoteLinks: true }),
      now,
    );
    const request = rows.find((row) => row.kind === "remote-link-request")!;
    const held = rows.find((row) => row.kind === "remote-held")!;
    expect(request.actions.map((action) => action.label)).toEqual(["Approve", "Decline", "Open"]);
    expect(held.text).toBe("2 messages from “Workstation” to review");
    expect(held.actions.map((action) => action.label)).toEqual(["Deliver", "Discard", "Open"]);
  });

  it("shows the next held message after one was delivered or discarded", () => {
    const waiting = (heldCount: number) => {
      const link = { ...remoteLink, remote: { ...remoteLink.remote, heldCount } };
      return needsYouEnvironmentRows(
        env({
          shells: [shell("a", { threadLink: link, threadLinks: [link] })],
          includeRemoteLinks: true,
        }),
        now,
      ).filter((row) => row.kind === "remote-held");
    };
    // One was delivered, none waited for a while, then another came: again one that waits.
    const acted = new Set(waiting(1).map((row) => row.key));
    expect(withoutResolved(waiting(1), acted)).toHaveLength(1);
    expect(withoutResolved(waiting(0), acted)).toEqual([]);
  });
});

it("names the day of a reset that is not today", () => {
  const now = DateTime.toEpochMillis(
    DateTime.makeZonedUnsafe("2026-12-24T14:00:00", {
      timeZone: DateTime.zoneMakeLocal(),
      adjustForTimeZone: true,
    }),
  );
  const hour = 60 * 60_000;
  expect(needsYouResetLabel(now - 1, now)).toBe("Limit has reset");
  expect(needsYouResetLabel(now + 2 * hour, now)).toMatch(/^Resets \d{1,2}:\d{2}/);
  // 10 AM on Sunday must not read as 10 AM today.
  expect(needsYouResetLabel(now + 68 * hour, now)).toMatch(/^Resets Sun/);
});
