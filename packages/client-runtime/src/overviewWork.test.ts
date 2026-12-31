import {
  EnvironmentId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ThreadShell,
  type ThreadCatchUp,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import {
  overviewMinute,
  overviewReportAt,
  overviewJob,
  overviewWork,
  overviewWorkInput,
  overviewAttention,
} from "./overviewWork.ts";
import { overviewDigestByEnvironment } from "./overviewDigest.ts";
import { v2ThreadShell } from "./state/orchestrationV2TestFixtures.ts";
import { failureWords } from "./needsYou.ts";

const now = Date.parse("2026-12-15T06:13:00Z");
const minute = 60_000;
const ago = (n: number) => DateTime.makeUnsafe(now - n * minute);
const iso = (n: number) => DateTime.formatIso(ago(n));
const shell: OrchestrationV2ThreadShell = {
  ...v2ThreadShell,
  id: ThreadId.make("experiment"),
  title: "Training run",
  status: "running",
  activeRunId: RunId.make("run"),
  latestUserAuthoredMessageAt: ago(2200),
  latestUserMessageAt: ago(2200),
  latestRunStartedAt: ago(2200),
  updatedAt: ago(1),
  currentStep: {
    itemType: "command_execution",
    running: true,
    startedAt: ago(35),
    detail: "do not echo this command",
  },
};
const history: ThreadCatchUp = {
  replies: 2,
  agentsCompleted: 0,
  agentsFailed: 0,
  restarts: 0,
  retries: 0,
  updates: [
    {
      at: iso(2),
      text: "The latest evaluation finished cleanly, including all the longest examples that previously ran out of memory on this server. **167 of 171** passed.",
    },
    { at: iso(20), text: "**Four checkpoints** passed validation." },
  ],
};
describe("Overview work", () => {
  it("keeps live answers available across both computers and disambiguates their thread ids", () => {
    const both = ["mac", "workstation"].map((id) => ({
      environmentId: EnvironmentId.make(id),
      source: shell,
    }));
    expect(
      overviewDigestByEnvironment(both, [], now, now).working.map((r) => r.environmentId),
    ).toEqual(["mac", "workstation"]);
  });
  it("keeps an old key request and an old failure out of current decisions", () => {
    const rows = [
      { kind: "secret", since: now - 12 * 24 * 60 * minute },
      { kind: "approval", since: now - 20 * minute },
      { kind: "failed", since: now - 2 * 24 * 60 * minute },
      { kind: "question", since: now - 2 * minute },
      { kind: "failed", since: now - 10 * minute },
      { kind: "monitor-died", since: now - 5 * minute },
    ] as const;
    const groups = overviewAttention(rows, now);
    expect(groups.current).toEqual([rows[3], rows[4], rows[1]]);
    expect(groups.earlier).toEqual([rows[5], rows[2], rows[0]]);
  });
  it("shows an automatic retry instead of waiting for a first report", () => {
    const retrying = {
      ...shell,
      status: "failed" as const,
      activeRunId: null,
      currentStep: null,
      providerRetryAt: iso(-3),
    };
    expect(overviewWork(retrying, true, now).current).toMatch(/^Trying again at /);
    expect(overviewWork(retrying, true, now + 4 * minute).current).toBe("Trying again");
    const away = {
      ...retrying,
      activityRunStatus: null,
      turnWait: { connection: true as const, since: iso(70) },
    };
    expect(overviewWork(away, true, now).current).toBe("Waiting for connection");
  });
  it("shows the first team reset on the viewer's clock", () => {
    const paused = {
      ...shell,
      status: "completed" as const,
      activeRunId: null,
      currentStep: null,
      pendingBackgroundTasks: [20, 5].map((minutes) => ({
        taskId: String(minutes),
        kind: "subagent" as const,
        usageLimitPause: { planName: "Team", resetAt: iso(-minutes) },
      })),
    };
    const clock = (at: number) => (at === now + 5 * minute ? "18:18" : "18:33");
    expect(overviewWork(paused, true, now, undefined, clock).current).toBe(
      "2 subagents paused until 18:18",
    );
  });
  it("uses a clear reason and keeps an error response out of the list", () => {
    const missingBase =
      "Git did not find that branch or commit. It may have been deleted or renamed.";
    expect(failureWords("validation_error", missingBase)).toBe(missingBase);
    expect(
      failureWords("validation_error", "There is nothing to compact yet. Send a message first."),
    ).toBe("There is nothing to compact yet. Send a message first.");
    expect(failureWords("validation_error", 'HTTP 400. Body: {"input":"private"}')).toBe(
      "The provider rejected the request (400)",
    );
    expect(
      failureWords(
        null,
        'API error occurred. Status 400. Body: {"error":{"message":"Invalid request"}}',
      ),
    ).toBe("The provider rejected the request (400)");
    expect(failureWords(null, '{"error":"confidential"}')).toBe("The provider returned an error");
    expect(failureWords(null, "Build stopped.\nprivate")).toBe("Build stopped.");
    expect(failureWords("provider_error", "The model is overloaded.\nprivate")).toBe(
      "The model is overloaded.",
    );
    expect(failureWords("provider_error", 'API Error: {"type":"error"}')).toBe(
      "The provider returned an error",
    );
    expect(failureWords("provider_error", null)).toBe("The provider returned an error");
    expect(failureWords("billing_error", "Balance too low")).toBe(
      "Stopped: the account is out of credit",
    );
  });
  it("extends the list preview past the cutoff and keeps the actual figure, just once", () => {
    const preview = history.updates[0]!.text.slice(0, 119) + "…";
    const work = overviewWork({ ...shell, replyPreview: preview }, true, now, history);
    expect(work.latest?.text).toContain("167 of 171 passed.");
    expect(work.latest?.at).toBe(now - 2 * minute);
    expect(work.earlier).toEqual([
      { at: now - 20 * minute, text: "Four checkpoints passed validation." },
    ]);
    expect(work.current).not.toContain("echo");
  });
  it("extends the matching live quote while discarding a stale partial reply", () => {
    const current = { text: "The last checkpoint passed. ".repeat(6), at: iso(1) };
    const live = { ...shell, replyPreview: current.text.slice(0, 119) + "…" };
    expect(overviewWorkInput(live, now)?.currentRunId).toBe(live.activeRunId);
    const work = overviewWork(live, true, now, { ...history, current });
    expect(work.latest).toEqual({ text: current.text.trim(), at: now - minute });
    expect(work.earlier).toHaveLength(2);
    expect(work.current).toBe("");
    const newer = overviewWork({ ...live, replyPreview: "New result" }, true, now, {
      ...history,
      current,
    });
    expect(newer.latest?.text).toBe("New result");
    expect(newer.earlier).toHaveLength(2);
  });
  it("keeps a newer streaming update above the frozen read", () => {
    const work = overviewWork(
      { ...shell, replyPreview: "Resuming with a smaller batch." },
      true,
      now,
      history,
    );
    expect(work.latest).toEqual({ text: "Resuming with a smaller batch.", at: null });
    expect(work.earlier).toHaveLength(2);
  });
  it("shows an active stage and a quote, with ETA only while it is in the future", () => {
    const progress = {
      source: "report",
      reportedAt: now,
      startedAt: now - minute * 30,
      stages: [{ status: "active", title: "Evaluating" }],
      updates: [{ text: "The score rose to 72%.", at: now - minute }],
      percent: 71,
      etaAt: now + 60 * minute,
    } as const;
    const work = overviewWork({ ...shell, liveProgress: progress }, true, now, history);
    expect(work.latest?.text).toBe("The score rose to 72%.");
    expect(work.current).toMatch(/Evaluating · 71% · ETA .+ [AP]M/);
    expect(
      overviewWork({ ...shell, liveProgress: progress }, true, now + 61 * minute).current,
    ).toBe("Evaluating · 71%");
  });
  it("uses the last human request across automatic wakes and ignores earlier turns", () => {
    const next = { ...shell, latestUserAuthoredMessageAt: ago(5), latestUserMessageAt: ago(1) };
    expect(overviewWorkInput(next, now)).toEqual({
      threadId: next.id,
      since: iso(5),
      through: iso(0),
    });
    expect(overviewWork(next, true, now, history).earlier).toEqual([]);
    expect(overviewWorkInput({ ...shell, latestUserAuthoredMessageAt: ago(-1) }, now)).toBeNull();
    expect(
      overviewWorkInput({ ...shell, latestUserAuthoredMessageAt: ago(5_000) }, now)?.since,
    ).toBe(iso(2 * 24 * 60));
  });
  it("does not present the user's request or a command as a result", () => {
    const work = overviewWork({ ...shell, latestRequest: "Run training for 48 hours" }, true, now);
    expect(work.latest).toBeNull();
    expect(work.earlier).toEqual([]);
    expect(work.current).not.toContain("echo this command");
  });

  it("names a long silent command that started after the last words", () => {
    const running = (startedMinutesAgo: number) => ({
      ...shell,
      currentStep: { ...shell.currentStep!, startedAt: ago(startedMinutesAgo) },
    });
    const later = now + 25 * minute;
    // The last words are two minutes old at first.
    expect(overviewWork(running(1), true, now + 3 * minute, history).current).toBe("");
    expect(overviewWork(running(1), true, now + 4 * minute, history).current).toBe(
      "Running a command · 5m",
    );
    expect(overviewWork(running(1), true, later, history).current).toBe("Running a command · 26m");
    // Words that came after the command started say more than its name.
    expect(overviewWork(running(3), true, later, history).current).toBe("");
    // A turn that only waits isn't using a tool.
    const sleeping = { ...running(1), activityRunStatus: "running", turnWait: {} } as const;
    expect(overviewWork(sleeping, true, later, history).current).toBe("Waiting");
  });

  it("doesn't let a snoozed chat that asks something look like it works", () => {
    // A snoozed chat never stands under "Needs you", so its row here is the only one.
    const asking = (kind: "user_input" | "command") =>
      overviewWork(
        {
          ...shell,
          pendingRuntimeRequest: { id: RuntimeRequestId.make("ask"), kind, createdAt: ago(30) },
        },
        true,
        now,
        history,
      ).current;
    expect(asking("user_input")).toBe("Waiting for your answer");
    expect(asking("command")).toBe("Waiting for approval");
  });

  it("says what a resting chat waits for, in the chat list's words", () => {
    const resting = {
      ...shell,
      activeRunId: null,
      currentStep: null,
      latestRunCompletedAt: ago(2),
    };
    const command = {
      taskId: "c",
      kind: "command",
      wakesAgent: true,
      description: "Run the browser tests",
    } as const;
    const timer = { taskId: "t", kind: "background_task", wakeAt: iso(-30) } as const;
    const current = (task: typeof command | typeof timer) =>
      overviewWork({ ...resting, pendingBackgroundTasks: [task] }, true, now, history).current;
    expect(current(command)).toBe("Waiting on 1 background command · Run the browser tests");
    expect(current(timer)).toMatch(/^Waiting on a timer · \d/);
  });

  it("shows a pending job before its first report and picks up a reply finished on screen", () => {
    const waiting = { ...shell, currentStep: null, replyPreview: null, latestRunCompletedAt: null };
    expect(overviewWork(waiting, true, now).current).toBe("Waiting for the first update");
    expect(overviewWorkInput(waiting, 0)).toBeNull();
    const completed = { ...waiting, latestRunCompletedAt: ago(-2) };
    expect(overviewWorkInput(completed, now)?.through).toBe(iso(-2));
  });
  it("does not replace a complete result with its later clipped preview when the lead stops", () => {
    const result = "The final test passed. ".repeat(8).trim();
    const stopped = {
      ...shell,
      activeRunId: null,
      latestRunCompletedAt: ago(1),
      replyPreview: result.slice(0, 119) + "…",
    };
    const work = overviewWork(stopped, false, now, {
      ...history,
      updates: [{ at: iso(2), text: result }],
    });
    expect(work.latest).toEqual({ text: result, at: now - 2 * minute });
    expect(work.earlier).toHaveLength(0);
  });
  it("keeps actual monitor results ahead of an idle lead's older plans on both computers", () => {
    const task = {
      kind: "monitor",
      taskId: "m",
      description: "Watch Workstation (read-only) and wake me when training finishes",
      lastEventAt: iso(1),
      lastEventSummary:
        "Watch Workstation (read-only) and wake me when training finishes: Epoch 12 saved",
    } as const;
    const watching = {
      ...shell,
      activeRunId: null,
      currentStep: null,
      latestRunCompletedAt: ago(4),
      replyPreview: "I'll check on training.",
      pendingBackgroundTasks: [task],
    };
    const row = {
      environmentId: EnvironmentId.make("workstation"),
      at: now - 2200 * minute,
      detail: null,
      shell: watching,
    };
    const job = overviewJob(row, true, now, now - 90_000, false, "Workstation", history);
    expect(job.latest).toEqual({ text: "Epoch 12 saved", at: now - minute });
    expect(job.current).toBe("Watching Workstation");
    expect(job.source).toBe("Workstation · New update 1m ago");
    expect(job).toMatchObject({ note: job.source, isNew: false });
    const completed = {
      ...row,
      shell: {
        ...watching,
        status: "completed" as const,
        latestRunId: RunId.make("completed"),
        latestRunCompletedAt: DateTime.makeUnsafe(row.at),
        lastVisitedAt: DateTime.makeUnsafe(row.at - 2),
      },
    };
    const finished = overviewJob(completed, false, now, row.at - 1, false, "Workstation", history);
    expect(finished).toMatchObject({
      source: "Workstation · New",
      note: "Workstation",
      isNew: true,
    });
    expect(overviewJob(completed, false, now, row.at, false, null, history).isNew).toBe(false);
    const local = DateTime.formatIso(DateTime.makeUnsafe(row.at - 2));
    const { lastVisitedAt: _serverVisit, ...oldShell } = completed.shell;
    const oldServer = { ...completed, shell: oldShell };
    expect(overviewJob(oldServer, false, now, row.at - 1, false, null, history, local).isNew).toBe(
      true,
    );
    const seen = DateTime.formatIso(DateTime.makeUnsafe(now));
    expect(
      overviewJob(
        { ...row, shell: { ...oldShell, status: watching.status } },
        true,
        now,
        now - 90_000,
        false,
        "Workstation",
        history,
        seen,
      ).source,
    ).toBe("Workstation · Updated 1m ago");
    const readLocally = DateTime.formatIso(DateTime.makeUnsafe(row.at + 1));
    expect(
      overviewJob(oldServer, false, now, row.at - 1, false, null, history, readLocally).isNew,
    ).toBe(false);
    expect(
      overviewJob(completed, false, now, row.at - 1, false, null, history, readLocally).isNew,
    ).toBe(true);
    // Like the chat list, neither a result already read nor a never-opened chat gets a badge.
    for (const lastVisitedAt of [DateTime.makeUnsafe(row.at + 1), null]) {
      const read = { ...completed, shell: { ...completed.shell, lastVisitedAt } };
      expect(overviewJob(read, false, now, row.at - 1, false, "Workstation", history).isNew).toBe(
        false,
      );
      expect(
        overviewJob(read, false, now, row.at - 1, false, "Workstation", history, local).isNew,
      ).toBe(false);
    }
    expect(job.earlier[0]?.text).toContain("167 of 171 passed.");
    expect(overviewReportAt(row, history)).toBe(now - minute);
    expect(overviewJob(row, true, now, 0, true, "Workstation", history).latest).toBeNull();
    expect(overviewWork(watching, false, now, history).latest?.text).not.toContain("Epoch");
    const active = {
      ...watching,
      activeRunId: RunId.make("another"),
      replyPreview: "Validation passed.",
    };
    expect(overviewWork(active, true, now, history).latest?.text).toBe("Validation passed.");
  });
  it("labels multiple monitors, ignores stale reports and keeps instructions out of results", () => {
    const monitor = {
      kind: "monitor",
      taskId: "a",
      description: "Monitor training",
      lastEventAt: iso(3),
      lastEventSummary: "Monitor training: Loss fell to 0.23",
    } as const;
    const other = {
      ...monitor,
      taskId: "b",
      description: "Watch tests",
      lastEventAt: iso(1),
      lastEventSummary: "2 passed",
    };
    const both = overviewWork(
      { ...shell, pendingBackgroundTasks: [monitor, other] },
      true,
      now,
      history,
    );
    expect(both.current).toBe("2 monitors");
    expect(both.latest?.text).toBe("tests · 2 passed");
    expect(both.earlier[1]?.text).toBe("training · Loss fell to 0.23");
    const next = { ...shell, latestUserAuthoredMessageAt: ago(2), currentStep: null };
    for (const item of [
      monitor,
      { ...monitor, lastEventAt: iso(1), lastEventSummary: 'Monitor training: {"tool":"build"}' },
      { kind: "monitor", taskId: "c", description: "Monitor training" },
    ] as const) {
      expect(overviewWork({ ...next, pendingBackgroundTasks: [item] }, true, now)).toMatchObject({
        latest: null,
        current: "Watching training",
      });
    }
  });
  it("shows sibling progress without counting held work or echoing tool envelopes", () => {
    const agent = { kind: "subagent", taskId: "a", description: "Private task prompt" } as const;
    const text =
      'Validation started.\n\ndelegate_task returned: {"content":[{"type":"text","text":"raw ID"}],"isError":false}';
    const group = {
      ...shell,
      replyPreview: text.replaceAll("\n", " "),
      pendingBackgroundTasks: [
        { ...agent, finishedSiblingCount: 3 },
        { ...agent, taskId: "b" },
        { ...agent, taskId: "c", held: { runId: RunId.make("held"), since: iso(0) } },
      ],
    };
    const result = overviewWork(group, true, now, { ...history, updates: [{ at: iso(1), text }] });
    expect(result.latest).toEqual({ text: "Validation started.", at: now - minute });
    expect(result.current).toBe("3/5 subagents done");
    expect(result.earlier).toEqual([]);
    expect(
      overviewWork({ ...shell, replyPreview: "The importer returned: 300 rows." }, true, now).latest
        ?.text,
    ).toBe("The importer returned: 300 rows.");
  });
  it("identifies stopped and failed siblings while another agent is working", () => {
    const work = overviewWork(
      {
        ...shell,
        pendingBackgroundTasks: [
          {
            kind: "subagent",
            taskId: "a",
            finishedSiblingCount: 2,
            failedSiblingCount: 1,
            stoppedSiblingCount: 1,
          },
        ],
      },
      true,
      now,
    );
    expect(work.current).toBe("1 subagent running · 2 done · 1 failed · 1 stopped");
  });
  it("ticks relative to a job and its latest report instead of the wall clock", () => {
    const start = now - 11_000;
    const update = now + 9_000;
    expect(overviewMinute(now + 48_999, start, update)).toBe(update);
    expect(overviewMinute(now + 49_000, start, update)).toBe(start + minute);
    expect(overviewMinute(now + 51_000, start, update)).toBe(start + minute);
    expect(overviewMinute(now + 69_000, start, update)).toBe(update + minute);
  });
  it("offers expansion only for more text and masks the entire preview while recording", () => {
    const row = {
      environmentId: EnvironmentId.make("workstation"),
      at: now - 2200 * minute,
      detail: null,
      shell: { ...shell, replyPreview: "x".repeat(119) + "…" },
    };
    const job = overviewJob(row, true, now, now - 2 * minute, false, "Workstation");
    expect(job.expandable).toBe(false);
    expect(job.time).toBe("36h 40m");
    const full = { ...row, shell: { ...shell, replyPreview: null } };
    const long = { ...history, updates: [{ at: iso(1), text: "Result with detail. ".repeat(14) }] };
    const expanded = overviewJob(full, true, now, now - 4 * minute, false, "Workstation", long);
    expect(expanded.expandable).toBe(true);
    expect(expanded.excerpt?.length).toBeLessThan(expanded.latest!.text.length);
    expect(expanded.source).toBe("Workstation · New update 1m ago");
    const masked = overviewJob(row, true, now, now - 5 * minute, true, "Private name", history);
    expect(masked.latest).toBeNull();
    expect(masked.current).toBeUndefined();
    expect(masked.earlier).toEqual([]);
    expect(masked.source).not.toContain("Private name");
  });
});
