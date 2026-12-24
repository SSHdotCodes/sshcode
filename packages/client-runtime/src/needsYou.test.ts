import {
  CommandId,
  EnvironmentId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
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
  needsYouEnvironmentRows,
  needsYouKindLabel,
  needsYouLinkCommand,
  needsYouOpensFromRow,
  needsYouPictures,
  needsYouPlanThreadIds,
  needsYouRefreshKey,
  needsYouContinuation,
  withoutResolved,
  type NeedsYouEnvironment,
} from "./needsYou.ts";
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
          shells: [shell("a"), shell("b", failed(30))],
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
      ["Chat broken", "The provider returned an error", ["Open"]],
      ["Chat limited", "Hit its usage limit", ["Open"]],
      ["Chat reset", "Hit its usage limit", ["Retry", "Open"]],
    ]);
    expect(rows[1]?.resetsAt).toBe(now + 30 * 60_000);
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
      ["Secret", "QA deploy token", true, []],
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

  it("shows a plan from the shell when the server list is behind or missing", () => {
    const planShell = shell("a", { hasActionableProposedPlan: true });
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
});
