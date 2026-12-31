import {
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItemStatus,
  ProjectId,
  ProviderDriverKind,
  SECRET_REQUEST_TURN_ITEM_ID_PREFIX,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.js";
import {
  subagentSeenLine,
  subagentChatsNeedingYou,
  subagentGroupKeepsShown,
  subagentGroupName,
  subagentGroupState,
  summarizeSubagentGroup,
  resolveSubagentMetadata,
  subagentCardDetail,
  subagentDetailPreview,
  subagentSpeed,
  subagentStatusLabel,
  isResearchSubagent,
  researchReportPreview,
  researchSources,
  teamRingSlots,
  subagentActivityLine,
  subagentSilence,
  subagentWaitLine,
  subagentAwayLabel,
  subagentLine,
  subagentNeedsYou,
  subagentOutcome,
  subagentReportText,
  subagentResultLine,
} from "./subagentDisplay.js";

import type { EnvironmentConnectionPhase } from "../connection/presentation.js";

describe("subagent groups", () => {
  const group = (
    members: ReadonlyArray<{ status: OrchestrationV2TurnItemStatus; needsYou?: boolean }>,
  ) =>
    summarizeSubagentGroup(
      members.map(({ status, needsYou }) => ({ state: subagentGroupState(status, needsYou) })),
    );

  it("counts nine reviewers by their actual state, what waits on the owner first", () => {
    const summary = group([
      ...Array.from({ length: 5 }, () => ({ status: "completed" as const })),
      { status: "running" },
      { status: "pending" },
      { status: "waiting", needsYou: true },
      { status: "failed" },
    ]);
    expect(summary.label).toBe("1 needs you · 2 working · 5 done · 1 failed");
    expect(summary.tally).toMatchObject({ "needs-you": 1, working: 2, done: 5, failed: 1 });
  });

  it("keeps stopped and resting members apart from finished ones", () => {
    expect(
      group([
        { status: "completed" },
        { status: "cancelled" },
        { status: "interrupted" },
        { status: "idle" },
      ]).label,
    ).toBe("1 done · 2 stopped · 1 idle");
    expect(
      group([
        { status: "running", needsYou: true },
        { status: "waiting", needsYou: true },
      ]).label,
    ).toBe("2 need you");
  });

  it("keeps only members the owner must act on or that failed visible while folded", () => {
    const shown = (["needs-you", "working", "done", "failed", "stopped", "idle"] as const).filter(
      subagentGroupKeepsShown,
    );
    expect(shown).toEqual(["needs-you", "failed"]);
  });

  it("matches a waiting chat to its member, also through a subagent the member started", () => {
    const chats = subagentChatsNeedingYou([
      { id: "child-a", lineage: { parentThreadId: "parent" } },
      { id: "grandchild", lineage: { parentThreadId: "child-b" } },
    ]);
    expect(chats.has("child-a")).toBe(true);
    expect(chats.has("child-b")).toBe(true);
    expect(chats.has("child-c")).toBe(false);
  });

  it("names a burst by the leading words its titles share", () => {
    expect(subagentGroupName(["Review auth", "Review billing", "review CLI"])).toBe("Review");
    expect(subagentGroupName(["Review: auth", "Review: billing"])).toBe("Review");
    expect(subagentGroupName(["Fix bug in parser", "Fix bug in lexer"])).toBe("Fix bug");
    expect(subagentGroupName(["Explore tests", "Review auth"])).toBeNull();
    expect(subagentGroupName(["Subagent", "Subagent", "Subagent"])).toBeNull();
  });
});

describe("resolveSubagentMetadata", () => {
  it("resolves provider aliases to catalog names, including custom models", () => {
    expect(
      resolveSubagentMetadata({
        model: "claude-haiku-4-5-20251001",
        provider: {
          driver: ProviderDriverKind.make("claudeAgent"),
          models: [
            {
              slug: "claude-haiku-4-5",
              name: "Claude Haiku 4.5",
              shortName: "Haiku 4.5",
              aliases: ["claude-haiku-4-5-20251001"],
              isCustom: false,
              capabilities: null,
            },
          ],
        },
      }).modelLabel,
    ).toBe("Haiku 4.5");
    expect(
      resolveSubagentMetadata({
        model: "my-model",
        provider: {
          driver: ProviderDriverKind.make("acpRegistry"),
          models: [
            {
              slug: "my-model",
              name: "Cloud+ / My custom model",
              subProvider: "Cloud+",
              isCustom: true,
              capabilities: null,
            },
          ],
        },
      }).modelLabel,
    ).toBe("My custom model");
  });

  it("names the effort a run uses when the catalog name carries one", () => {
    const provider = {
      driver: ProviderDriverKind.make("acpRegistry"),
      models: [
        {
          slug: "swe-2-1-medium",
          name: "SWE-2.1 Medium",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "thought_level",
                label: "Thinking",
                type: "select" as const,
                role: "reasoning" as const,
                options: [
                  { id: "medium", label: "Medium" },
                  { id: "high", label: "High" },
                  { id: "xhigh", label: "XHigh" },
                ],
              },
            ],
          },
        },
      ],
    };
    const label = (modelOptions?: ReadonlyArray<{ id: string; value: string }>) =>
      resolveSubagentMetadata({ model: "swe-2-1-medium", modelOptions, provider }).modelLabel;
    expect(label([{ id: "thought_level", value: "high" }])).toBe("SWE-2.1 High");
    expect(label([{ id: "thought_level", value: "xhigh" }])).toBe("SWE-2.1 XHigh");
    // Nothing chosen, or a value the model doesn't offer: the catalog name stands.
    expect(label()).toBe("SWE-2.1 Medium");
    expect(label([{ id: "thought_level", value: "turbo" }])).toBe("SWE-2.1 Medium");
  });

  it('drops a route\'s maker from the name only when a name is left (Step 5 is never "5")', () => {
    const provider = (slug: string, name: string, subProvider: string) => ({
      driver: ProviderDriverKind.make("stepCode"),
      models: [{ slug, name, subProvider, isCustom: false, capabilities: null }],
    });
    const label = (slug: string, name: string, subProvider: string) =>
      resolveSubagentMetadata({ model: slug, provider: provider(slug, name, subProvider) })
        .modelLabel;
    expect(label("step/step-5", "Step 5", "step")).toBe("Step 5");
    expect(label("step/step-5.1", "Step 5.1", "step")).toBe("Step 5.1");
    expect(label("step/step-5-flash", "Step 5 Flash", "step")).toBe("Step 5 Flash");
    expect(label("minimax/minimax-m4", "MiniMax M4", "MiniMax")).toBe("M4");
  });

  it("keeps unknown model identities and does not invent an unreported model", () => {
    expect(resolveSubagentMetadata({ model: " custom/model " }).modelLabel).toBe("custom/model");
    expect(
      resolveSubagentMetadata({
        model: null,
        provider: { driver: ProviderDriverKind.make("codex"), models: [] },
      }).modelLabel,
    ).toBe("Not reported");
    expect(resolveSubagentMetadata({ model: " " }).modelLabel).toBe("Not reported");
  });

  const parentThread = { projectId: ProjectId.make("parent"), worktreePath: null };
  const parentProject = { workspaceRoot: "/repo" };

  it("shows another project and its branch when the child has a different workspace", () => {
    expect(
      resolveSubagentMetadata({
        model: null,
        parentThread,
        parentProject,
        childThread: { branch: "fix/agents", worktreePath: "/worktrees/agents" },
        childProject: {
          id: ProjectId.make("child"),
          title: "Other project",
          workspaceRoot: "/other",
        },
      }).workspace,
    ).toEqual([
      { label: "Project", value: "Other project" },
      { label: "Branch", value: "fix/agents" },
    ]);
  });

  it("labels a detached worktree or another project workspace without a branch", () => {
    expect(
      resolveSubagentMetadata({
        model: null,
        parentThread,
        parentProject,
        childThread: { branch: null, worktreePath: "/worktrees/agents" },
      }).workspace,
    ).toEqual([{ label: "Worktree", value: "agents" }]);
    expect(
      resolveSubagentMetadata({
        model: null,
        parentThread,
        parentProject,
        childProject: {
          id: parentThread.projectId,
          title: "Same project",
          workspaceRoot: "/other",
        },
      }).workspace,
    ).toEqual([{ label: "Workspace", value: "other" }]);
  });

  it("hides redundant workspace metadata and tolerates unavailable child shells", () => {
    expect(
      resolveSubagentMetadata({
        model: null,
        parentThread,
        parentProject,
        childThread: { branch: "main", worktreePath: "/repo" },
        childProject: { id: parentThread.projectId, title: "Same project", workspaceRoot: "/repo" },
      }).workspace,
    ).toEqual([]);
    expect(resolveSubagentMetadata({ model: null, parentThread, parentProject }).workspace).toEqual(
      [],
    );
  });
});

describe("subagentDetailPreview", () => {
  it("prefers progress for live work and results for settled work", () => {
    const details = { progress: "Reading files", result: "Found two\n  problems" };
    expect(subagentDetailPreview({ ...details, status: "running" })).toBe("Reading files");
    expect(subagentDetailPreview({ ...details, status: "completed" })).toBe("Found two problems");
    expect(
      subagentDetailPreview({ status: "failed", progress: "Last progress", result: " " }),
    ).toBe("Last progress");
    expect(subagentDetailPreview({ status: "pending" })).toBeNull();
  });

  it("reads as plain words, without the marks of the report's formatting", () => {
    const result =
      "## Result\n\nThe page paints in **0.9 s**, see `paint.ts` and [the run](http://x/1).";
    expect(subagentDetailPreview({ status: "completed", result })).toBe(
      "Result The page paints in 0.9 s, see paint.ts and the run.",
    );
    expect(subagentDetailPreview({ status: "running", progress: "**Reading** files" })).toBe(
      "Reading files",
    );
  });

  it("cuts a long report short", () => {
    const preview = subagentDetailPreview({ status: "completed", result: "word ".repeat(5_000) });
    expect(preview).toHaveLength(280);
    expect(preview?.endsWith("word…")).toBe(true);
  });
});

it("keeps the lead agent's next step out of a failed subagent's card", () => {
  const result = "The provider ran out of credit.\n\nContinue this subagent with t3_thread_send.";
  expect(subagentCardDetail(result)).toBe("The provider ran out of credit.");
  expect(subagentDetailPreview({ status: "failed", result })).toBe(
    "The provider ran out of credit.",
  );

  const blocked =
    "Budget exhausted. Add credits or raise the spending limit.\n\nFix access or switch before t3_thread_send.";
  expect(subagentCardDetail(blocked)).toBe(
    "Budget exhausted. Add credits or raise the spending limit.",
  );
  expect(subagentDetailPreview({ status: "failed", result: blocked })).toBe(
    "Budget exhausted. Add credits or raise the spending limit.",
  );
});

it("says plainly that a subagent ended without a report", () => {
  const result = "Child task completed without an assistant result.";
  expect(subagentResultLine(result)).toBe("Finished without a report");
  expect(subagentDetailPreview({ status: "completed", result })).toBe("Finished without a report");
});

it("keeps the report intact, leaving out empty results and instructions to the lead", () => {
  const report =
    "Stopped early.\n\nLast assistant message before the run failed:\n\n    check --all";
  expect(subagentReportText(report + "\n\nContinue this subagent with t3_thread_send.")).toBe(
    report,
  );
  expect(subagentReportText("Child task completed without an assistant result.")).toBeNull();
  expect(subagentReportText("Child task ended with status interrupted.")).toBeNull();
  expect(subagentReportText(" \n ")).toBeNull();
});

it.each([279, 280, 281])("preserves the preview boundary at %i characters", (length) => {
  const result = "x".repeat(length);
  expect(subagentDetailPreview({ status: "completed", result })).toBe(
    length > 280 ? "x".repeat(280) + "…" : result,
  );
});

it("normalizes Unicode whitespace and ignores a large hidden suffix", () => {
  const progress = " \u00a0Reading\tfiles\n" + "x".repeat(1_000_000);
  expect(subagentDetailPreview({ status: "running", progress })).toBe(
    "Reading files " + "x".repeat(266) + "…",
  );
  expect(
    subagentDetailPreview({ status: "completed", result: "x".repeat(280) + " \n\u2028" }),
  ).toBe("x".repeat(280));
  expect(subagentDetailPreview({ status: "completed", result: "x".repeat(279) + " \n y" })).toBe(
    "x".repeat(279) + "…",
  );
  expect(
    subagentDetailPreview({ status: "running", progress: "\uFEFF\u2029", result: " Done " }),
  ).toBe("Done");
  expect(subagentDetailPreview({ status: "failed", result: "x".repeat(279) + "😀" })).toBe(
    "x".repeat(279) + "\uD83D…",
  );
});

describe("subagentSeenLine", () => {
  it("reads the facts the app saw, leaving out time", () => {
    expect(
      subagentSeenLine({
        seen: {
          commands: 12,
          failed: 1,
          check: { command: "tsc", passed: true },
          files: 1,
          commits: ["a1b2c3d", "e4f5a6b"],
          seconds: 300,
        },
      }),
    ).toBe("checks passed · 1 file · 2 commits");
    // A piped check ran, but the app cannot say how it ended.
    expect(subagentSeenLine({ seen: { check: { command: "tsc | tail" }, files: 2 } })).toBe(
      "2 files",
    );
    expect(subagentSeenLine({ seen: { seconds: 4 } })).toBeNull();
    expect(subagentSeenLine({})).toBeNull();
  });
});

describe("subagentCardDetail", () => {
  it.each([
    ["![screenshot](screenshots/shot.png) Verified", "screenshot Verified"],
    ["[docs](https://en.wikipedia.org/wiki/T3_(protocol))", "docs"],
    ["[report](outputs/report%20(final).md)", "report"],
    ["[report](outputs/report\\(final.md)", "report"],
    ["## Result **Both fixes** are in, 2 ** 3 is 8", "Result Both fixes are in, 2 ** 3 is 8"],
    ["Set __init__ and `a**b`", "Set __init__ and a**b"],
  ])("strips image and link markup from %s", (detail, expected) => {
    expect(subagentCardDetail(detail)).toBe(expected);
  });
});

describe("subagentSpeed", () => {
  it("reads Codex's service tier and Claude's fast mode, and nothing slower", () => {
    const options = (...pairs: Array<[string, string | boolean]>) => ({
      options: pairs.map(([id, value]) => ({ id, value })),
    });
    expect(subagentSpeed(options(["serviceTier", "ultrafast"], ["reasoningEffort", "high"]))).toBe(
      "ultrafast",
    );
    expect(subagentSpeed(options(["serviceTier", "fast"]))).toBe("fast");
    expect(subagentSpeed(options(["reasoningEffort", "ultra"], ["serviceTier", "priority"]))).toBe(
      "fast",
    );
    expect(subagentSpeed(options(["fastMode", true]))).toBe("fast");
    expect(subagentSpeed(options(["fastMode", false]))).toBeNull();
    expect(subagentSpeed(options(["serviceTier", "default"]))).toBeNull();
    expect(subagentSpeed(options(["serviceTier", "flex"]))).toBeNull();
    expect(subagentSpeed(undefined)).toBeNull();
  });
});

describe("subagentSpeed", () => {
  it("reads an ACP Speed's fast choice as fast", () => {
    expect(subagentSpeed({ options: [{ id: "speed", value: "fast" }] })).toBe("fast");
    expect(subagentSpeed({ options: [{ id: "speed", value: "standard" }] })).toBeNull();
  });
});

describe("research subagents", () => {
  it("recognizes delegated research and provider research agents", () => {
    expect(isResearchSubagent({ role: "research" })).toBe(true);
    expect(isResearchSubagent({ nativeType: "Explore" })).toBe(true);
    expect(isResearchSubagent({ nativeType: "explorer" })).toBe(true);
    expect(isResearchSubagent({ nativeType: "web-fetch" })).toBe(true);
    expect(isResearchSubagent({ nativeType: "deep-researcher" })).toBe(true);
    expect(isResearchSubagent({ role: "implementation", nativeType: "general-purpose" })).toBe(
      false,
    );
    expect(isResearchSubagent({})).toBe(false);
  });

  it("lists each cited site once, in order, and counts distinct pages", () => {
    const report = [
      "Per [the docs](https://docs.x.com/x-api/getting-started/pricing), reads cost $0.005.",
      "See https://www.docs.x.com/x-api/posts/search/introduction.",
      "And [xAI](https://docs.x.ai/developers/tools/x-search) plus https://docs.x.ai/developers/pricing.",
      "Repeat: https://docs.x.com/x-api/getting-started/pricing",
    ].join("\n");
    expect(researchSources(report)).toEqual({
      sites: [
        { url: "https://docs.x.com/x-api/getting-started/pricing", site: "docs.x.com" },
        { url: "https://docs.x.ai/developers/tools/x-search", site: "docs.x.ai" },
      ],
      pages: 4,
    });
    expect(
      researchSources("See [it](https://en.wikipedia.org/wiki/Swift_(bird)) (https://a.dev/b)."),
    ).toEqual({
      sites: [
        { url: "https://en.wikipedia.org/wiki/Swift_(bird)", site: "en.wikipedia.org" },
        { url: "https://a.dev/b", site: "a.dev" },
      ],
      pages: 2,
    });
    expect(researchSources(null)).toEqual({ sites: [], pages: 0 });
  });

  it("previews a report as plain text", () => {
    expect(
      researchReportPreview(
        "## Findings\n\n- **Full-archive** search is on [pay-per-use](https://docs.x.com/a).\n| a | b |\n---\nProfiles cost `$0.010`.",
      ),
    ).toBe("Findings Full-archive search is on pay-per-use. Profiles cost $0.010.");
    expect(
      researchReportPreview(
        "_Only_ `max_tokens` and run_all.ts, __never__ `src/**/*.ts` or 2 * 3.",
      ),
    ).toBe("Only max_tokens and run_all.ts, never src/**/*.ts or 2 * 3.");
    expect(researchReportPreview("**重要**内容 and **bold**er")).toBe("重要内容 and bolder");
    expect(researchReportPreview("x".repeat(400), 20)).toBe(`${"x".repeat(20)}…`);
    expect(researchReportPreview("   ")).toBeNull();
  });
});

describe("teamRingSlots", () => {
  it("puts one logo in the middle and more on a ring from the top, clockwise", () => {
    expect(teamRingSlots(1)).toEqual([{ left: 50, top: 50 }]);
    const five = teamRingSlots(5);
    expect(five).toHaveLength(5);
    expect(five[0]).toEqual({ left: 50, top: 21 });
    // The second logo is to the right of the top one: clockwise.
    expect(five[1]!.left).toBeGreaterThan(50);
    for (const slot of five) {
      expect(Math.hypot(slot.left - 50, slot.top - 50)).toBeCloseTo(29, 1);
    }
    expect(teamRingSlots(2).map((slot) => slot.top)).toEqual([24, 76]);
  });
});

it("words a research subagent by its work, and a resting one as resting", () => {
  expect(subagentStatusLabel("pending")).toBe("Queued");
  expect(subagentStatusLabel("running", true)).toBe("Researching…");
  expect(subagentStatusLabel("completed", true)).toBe("Research done");
  expect(subagentStatusLabel("idle", true)).toBe("Idle · resumable");
  expect(subagentStatusLabel("failed", true)).toBe("Failed");
});

describe("one line per subagent", () => {
  it("takes a report's first words past its heading, code and tables", () => {
    expect(
      subagentResultLine(
        "## Final report\n\n**Verdict:**\n\nChat switching is down to **74 ms**.\nOne restyle now.\n\n- more",
      ),
    ).toBe("Chat switching is down to 74 ms. One restyle now.");
    expect(subagentResultLine("```\nlog\n```\n| a | b |\nIt works.")).toBe("It works.");
    expect(subagentResultLine("Result:\nTwo real problems, both small.")).toBe(
      "Two real problems, both small.",
    );
    // Nothing but a heading is still better than an empty row.
    expect(subagentResultLine("## All green")).toBe("All green");
    expect(subagentResultLine("word ".repeat(2_000))!.length).toBeLessThanOrEqual(281);
    expect(subagentResultLine(null)).toBeNull();
  });

  it("gives a failure's reason without the subagent's last words", () => {
    expect(
      subagentLine({
        status: "failed",
        result:
          "The model stopped answering.\n\nLast assistant message before the run failed:\n\nChecking.",
      }),
    ).toEqual({ lead: "Failed", tone: "failed", detail: "The model stopped answering." });
  });

  it.each([
    [
      "The agent's program stopped unexpectedly after signal SIGKILL. Try again to go on.",
      "The agent stopped unexpectedly.",
    ],
    [
      "Claude was killed by signal SIGKILL.\n\nLast assistant message before the run failed:\n\nChecking.",
      "Claude stopped unexpectedly.",
    ],
  ])("names no signal when a subagent's program ended: %s", (result, detail) => {
    expect(subagentLine({ status: "failed", result }).detail).toBe(detail);
    // Find looks for the outcome and opens the card that says the same.
    expect(subagentOutcome({ status: "failed", result })).toBe(detail);
    expect(subagentCardDetail(result)).toContain(detail);
  });

  it("puts what the owner must do before what it is doing, and always has a line", () => {
    const doing = "Writing a test that fails first.";
    expect(subagentLine({ status: "running", needsYou: "input", activity: doing })).toEqual({
      lead: "Needs your answer",
      tone: "needs-you",
      detail: null,
    });
    expect(subagentLine({ status: "running", activity: doing }).detail).toBe(doing);
    expect(
      subagentLine({ status: "running", activity: doing, waitLabel: "Waiting on 2 subagents" })
        .detail,
    ).toBe("Waiting on 2 subagents");
    expect(subagentLine({ status: "pending", preparing: "Copying the code" }).detail).toBe(
      "Copying the code",
    );
    for (const status of ["pending", "running", "waiting", "idle", "completed"] as const)
      expect(subagentLine({ status }).detail).toBeTruthy();
    expect(subagentLine({ status: "interrupted" }).lead).toBe("Stopped");
  });

  it("does not pass off what a computer said before it went away as what happens now", () => {
    const line = (status: OrchestrationV2TurnItemStatus, phase: EnvironmentConnectionPhase) =>
      subagentLine({
        status,
        away: subagentAwayLabel(status, phase),
        activity: "Writing a test.",
        result: "It holds.",
      }).detail;
    expect(line("running", "connected")).toBe("Writing a test.");
    expect(line("running", "reconnecting")).toBe("Reconnecting");
    expect(line("pending", "available")).toBe("Offline");
    // A result stays one, and so does an open question.
    expect(line("completed", "offline")).toBe("It holds.");
    expect(subagentLine({ status: "running", needsYou: "input", away: "Offline" }).lead).toBe(
      "Needs your answer",
    );
  });

  it("says a subagent that asked for a saved key needs a key, not an answer", () => {
    const asking = (kind: string, id: string) =>
      ({
        id: "child",
        status: "running",
        lineage: { rootThreadId: "lead", parentThreadId: "lead", relationshipToParent: "subagent" },
        pendingRuntimeRequest: { id, kind },
      }) as unknown as OrchestrationV2ThreadShell;
    const key = asking("user_input", `${SECRET_REQUEST_TURN_ITEM_ID_PREFIX}1`);
    expect(subagentNeedsYou(key)).toBe("key");
    // Its lead's chat lists it as asking as well.
    expect(subagentNeedsYou(key, { any: true })).toBe("key");
    expect(subagentLine({ status: "running", needsYou: "key" }).lead).toBe("Needs a key");
    expect(subagentNeedsYou(asking("user_input", "question"))).toBe("input");
    expect(subagentNeedsYou(asking("command_approval", "command"))).toBe("approval");
    expect(subagentNeedsYou(null)).toBeNull();
    expect(subagentNeedsYou(null, { any: true })).toBe("input");
    expect(subagentNeedsYou(null, { any: true, approval: true })).toBe("approval");
  });

  it("prefers a working subagent's own words to the kind of step it is on", () => {
    const currentStep = { itemType: "file_change", detail: "a.ts", startedAt: null };
    expect(subagentActivityLine({ currentStep, replyPreview: "Now the fix." })).toBe(
      "Now the fix.",
    );
    expect(subagentActivityLine({ currentStep, replyPreview: null })).toBe("Editing files");
    expect(subagentActivityLine(null)).toBeNull();
  });

  it("names what a subagent waits on after its own turn", () => {
    const task = { taskId: "t", kind: "background_task", wakeAt: "2026-07-28T22:00:00.000Z" };
    const child = (runtime: string, work: object, pendingBackgroundTasks: object[]) =>
      subagentWaitLine({
        runtime: { status: runtime },
        longRunningWork: {
          monitorCount: 0,
          backgroundTaskCount: 0,
          runningSubagentCount: 0,
          ...work,
        },
        source: { ...v2ThreadShell, pendingBackgroundTasks },
      } as unknown as Parameters<typeof subagentWaitLine>[0]);
    expect(child("idle", { backgroundTaskCount: 1 }, [task])).toMatch(/^Waiting on a timer · \d/);
    expect(child("idle", { runningSubagentCount: 2 }, [])).toBe("Waiting on 2 subagents");
    expect(child("running", { backgroundTaskCount: 1 }, [task])).toBeNull();
  });

  it("says what a working subagent is at once its last words are old", () => {
    const now = DateTime.toEpochMillis(v2ThreadShell.updatedAt);
    const at = (minutes: number) => DateTime.makeUnsafe(now - minutes * 60_000);
    const silence = (fields: object) =>
      subagentSilence(
        {
          ...v2ThreadShell,
          status: "running",
          activityRunStatus: "running",
          activityRunStartedAt: at(200),
          updatedAt: at(190),
          replyPreview: "I run all of them now.",
          ...fields,
        } as OrchestrationV2ThreadShell,
        now,
      );
    const command = (minutes: number) => ({
      currentStep: {
        itemType: "command_execution",
        detail: "npm run test:all",
        running: true,
        startedAt: at(minutes),
      },
    });
    const words = (minutes: number) => ({
      latestVisibleMessage: { role: "assistant", text: "Still at it.", updatedAt: at(minutes) },
    });
    expect(silence(command(2))).toBeNull();
    expect(silence({ ...command(40), ...words(41) })).toBe("Running a command");
    // It has said something since.
    expect(silence({ ...command(40), ...words(3) })).toBeNull();
    expect(silence({})).toBe("Quiet 3h 10m");
    const retry = { status: "failed", providerRetryAt: DateTime.formatIso(at(-1)) };
    expect(silence({ ...retry, activityRunStatus: null })).toMatch(/^Trying again at /);
    expect(
      silence({
        ...retry,
        activityRunStatus: null,
        turnWait: { connection: true, since: DateTime.formatIso(at(70)) },
      }),
    ).toBe("Waiting for connection");
    // Its own turn is over: its result or what it waits on is the line.
    expect(silence({ status: "completed", activityRunStatus: null })).toBeNull();
    expect(subagentSilence(null, now)).toBeNull();
  });
});

it("keeps a completed subagent's report about the exit code of the program it tested", () => {
  const result = "The test process exited unexpectedly with code 42.\n\nReproduced on both builds.";
  expect(subagentDetailPreview({ status: "completed", result })).toBe(result.replace("\n\n", " "));
});
