import { assert, describe, it } from "@effect/vitest";
import { NodeId, ProviderInstanceId } from "@t3tools/contracts";
import { Tool } from "effect/ai";
import * as Context from "effect/Context";
import { withAutoTarget } from "../../AgentToolCatalog.ts";
import { deferMcpCatalogFor } from "../../DeferredMcpCatalog.ts";
import { withCompactAgentCatalog } from "../../EagerAgentToolCatalog.ts";
import { advertisedJsonSchema, advertisedToolOutputSchema } from "../../advertisedJsonSchema.ts";
import { compactDelegateTaskResult } from "../../delegateTaskDetails.ts";
import { ProjectToolkit } from "../project/tools.ts";

import {
  CreateThreadsTool,
  DelegateTaskTool,
  OrchestratorToolkit,
  ScheduleTaskTool,
  ThreadUpdateTool,
} from "./tools.ts";

describe("delegate_task without a target", () => {
  it("says so in both catalogs where a router picks, and never mentions Auto elsewhere", () => {
    const full = {
      name: "delegate_task",
      description: Tool.getDescription(DelegateTaskTool),
      inputSchema: advertisedJsonSchema(DelegateTaskTool),
    };
    for (const tool of [full, withCompactAgentCatalog(full)]) {
      const unrouted = JSON.stringify(withAutoTarget(false)(tool).inputSchema);
      assert.match(unrouted, /omit to inherit/i);
      assert.notInclude(unrouted, "modelReason");
      assert.notInclude(unrouted, '"models"');
      assert.include(unrouted, '"providerInstanceId"');
      const routed = JSON.stringify(withAutoTarget(true)(tool).inputSchema);
      assert.include(routed, "Omit: Auto knows the user's preferences");
      assert.include(routed, "modelReason");
      assert.include(routed, '"models"');
      assert.notMatch(routed, /omit to inherit/i);
    }
  });
});

describe("orchestrator MCP tool guidance", () => {
  it("advertises the team board post limits and commit rule in both catalogs", () => {
    const tool = OrchestratorToolkit.tools.team_board;
    const definition = {
      name: tool.name,
      description: Tool.getDescription(tool),
      inputSchema: advertisedJsonSchema(tool),
    };
    for (const catalog of [definition, withCompactAgentCatalog(definition)]) {
      const description = typeof catalog.description === "string" ? catalog.description : "";
      assert.match(description, /480 characters/);
      assert.match(description, /10 repo-relative paths or path#symbol/i);
      assert.match(description, /commit only on done/i);
    }
  });

  const completedTask = {
    taskId: NodeId.make("task"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    status: "completed",
    workState: "result_available",
  } as const;

  it("returns a 16 KiB report in full", () => {
    const report = "🧪".repeat(4096);
    const result = compactDelegateTaskResult({ ...completedTask, summary: report });
    assert.equal(result.summary, report);
    assert.isUndefined(result.nextSummaryOffset);
  });

  it("resumes a long original result across UTF-16 offsets without splitting code points", () => {
    const report = `a${"🧪界".repeat(5000)}`;
    const task = { ...completedTask, summary: report };
    const chunks: string[] = [];
    let offset: number | undefined = 0;
    do {
      const chunk = compactDelegateTaskResult(task, offset);
      assert.isAtMost(Buffer.byteLength(chunk.summary!), 16384);
      assert.notInclude(Buffer.from(chunk.summary!).toString(), "�");
      chunks.push(chunk.summary!);
      offset = chunk.nextSummaryOffset;
    } while (offset !== undefined);
    assert.isAbove(chunks.length, 1);
    assert.equal(chunks.join(""), report);
  });

  // These left the always-on orchestration rules on 2026-11-13: the tool an agent loads before
  // calling it carries them, so they must stay in these descriptions.
  it("gives the same effort rule in full and compact delegation and catalog tools", () => {
    const line =
      'Effort defaults to the level the user uses on that model. Keep it unless the user names one ("Astra Persistent": options {reasoningEffort:"persistent"}) or you have a very specific reason.';
    for (const tool of [
      OrchestratorToolkit.tools.delegate_task,
      OrchestratorToolkit.tools.orchestrator_capabilities,
    ]) {
      const description = Tool.getDescription(tool) ?? "";
      assert.include(description, line);
      const compact = withCompactAgentCatalog({
        name: tool.name,
        description,
        inputSchema: Tool.getJsonSchema(tool),
      });
      assert.include(String(compact.description), line);
    }
  });

  it.each(["monitor_list", "monitor_start"] as const)(
    "distinguishes watcher output from durable jobs for %s in both catalogs",
    (name) => {
      const tool = OrchestratorToolkit.tools[name];
      const full = {
        name: tool.name,
        description: Tool.getDescription(tool),
        inputSchema: advertisedJsonSchema(tool),
      };
      for (const entry of [full, withCompactAgentCatalog(full)]) {
        const description = String(entry.description);
        if (name === "monitor_list") {
          assert.match(description, /watcher.*includeOutput|includeOutput.*watcher/i);
          assert.include(description, "logPath");
        } else {
          assert.match(description, /durable.*wakes on exit/i);
        }
      }
    },
  );

  it("carries the card, monitor and secret rules the orchestration rules leave to tools", () => {
    const text = (tool: Tool.Any) => JSON.stringify(Tool.getJsonSchema(tool)) + tool.description;
    const tools = OrchestratorToolkit.tools;
    for (const [tool, guidance] of [
      [tools.ask_user, "'(Recommended)'"],
      [tools.ask_user, "10 minutes"],
      [tools.ask_user, "any question on the card is important"],
      [tools.ask_user, "over 70 min old at restart"],
      [tools.ask_user, "spending beyond approval"],
      [tools.ask_user, "hard to undo"],
      [tools.monitor_start, "durable:true"],
      [tools.monitor_start, "restartable:true"],
      [tools.monitor_start, "silenceMs"],
      [tools.monitor_start, "persistent:true"],
      [tools.request_secret, "file (default)"],
      [tools.request_secret, "only for a tool that takes one"],
      [tools.request_secret, "sudo password"],
      [tools.delegate_task, "last local commit, without uncommitted edits"],
    ] as const)
      assert.include(text(tool), guidance, `${tool.name}: ${guidance}`);
  });

  it("keeps internal source paths out of the public thread launch tool", () => {
    const schema = Tool.getJsonSchema(ProjectToolkit.tools.t3_thread_launch);
    assert.notInclude(JSON.stringify(schema), '"sourcePath"');
  });

  it("explains tail paging and whole-thread all-words search", () => {
    const tool = OrchestratorToolkit.tools.t3_thread_read;
    for (const guidance of [
      "afterPosition=nextPosition",
      "fromEnd=false",
      "~30k chars",
      "beforePosition=prevPosition",
      "all-words match",
      "newest first",
      "snippet",
      "whole thread",
      "page while search.hasMoreMatches is not false",
    ]) {
      assert.include(tool.description ?? "", guidance);
    }
  });

  it("advertises bounded quota refreshes without making spare quota a reason to delegate", () => {
    const tool = OrchestratorToolkit.tools.usage_limits;
    assert.isTrue(Context.get(tool.annotations, Tool.Readonly));
    assert.isFalse(Context.get(tool.annotations, Tool.Destructive));
    assert.isFalse(Context.get(tool.annotations, Tool.OpenWorld));
    assert.include(tool.description ?? "", "Provider quotas");
    assert.include(tool.description ?? "", "Refreshes stale readings for up to 3s");
    assert.include(tool.description ?? "", "choose subagent providers");
    assert.include(tool.description ?? "", "spare quota is no reason to delegate");
    assert.include(
      OrchestratorToolkit.tools.orchestrator_capabilities.description ?? "",
      "usage_limits",
    );
    assert.include(
      OrchestratorToolkit.tools.orchestrator_capabilities.description ?? "",
      "recentFailure",
    );
    const schema = Tool.getJsonSchema(tool) as {
      readonly type?: unknown;
      readonly required?: readonly string[];
      readonly properties?: Readonly<Record<string, unknown>>;
    };
    assert.equal(schema.type, "object");
    assert.deepEqual(schema.required ?? [], []);
    assert.hasAllKeys(schema.properties ?? {}, ["providerInstanceId", "includeDetails"]);
  });

  it("directs subagent requests to delegation instead of ordinary threads", () => {
    for (const guidance of [
      "child owned by this thread",
      "no parent history",
      "scratch chat",
      "repositoryPath",
      "waitTimedOut",
      "new clientRequestId",
      "independent review round",
      "t3_thread_send with its taskId",
    ])
      assert.include(DelegateTaskTool.description ?? "", guidance);
    assert.include(CreateThreadsTool.description ?? "", "only when the user asks");
    assert.include(CreateThreadsTool.description ?? "", "delegate_task");
    assert.include(CreateThreadsTool.description ?? "", "No project");
    assert.include(CreateThreadsTool.description ?? "", "t3_project_list");
    assert.include(
      OrchestratorToolkit.tools.t3_thread_send.description ?? "",
      "completed task gets a new short taskId",
    );
    assert.include(OrchestratorToolkit.tools.task_cancel.description ?? "", "later child turns");
  });

  it("keeps queue, team and pace discoverable with cards and live team boards", () => {
    const tools = ["t3_thread_update", "task_status", "usage_limits"].map((name) => ({ name }));
    for (const eagerCards of [false, true]) {
      for (const eagerTeamBoard of [false, true]) {
        const index = JSON.stringify(
          deferMcpCatalogFor({ low: true, eagerCards, eagerTeamBoard })(tools),
        );
        assert.include(index, "Edit chat metadata & queue");
        assert.include(index, "next model");
        assert.include(index, "Read subagent status/report/team");
        assert.include(index, "Quotas, pace and resets");
      }
    }
  });

  it("advertises auto, steer, and queue (never restart) for cross-computer sends in both catalogs", () => {
    const tool = OrchestratorToolkit.tools.t3_thread_send;
    const definition = {
      name: tool.name,
      description: Tool.getDescription(tool),
      inputSchema: advertisedJsonSchema(tool),
    };
    const compact = withCompactAgentCatalog(definition);
    const compactMode = (compact.inputSchema as { properties: { mode: { description?: string } } })
      .properties.mode;
    assert.include(definition.description ?? "", "Across computers use auto, steer, or queue");
    assert.include(definition.description ?? "", "never restart");
    assert.include(compactMode.description ?? "", "Across computers use auto, steer, or queue");
    assert.include(compactMode.description ?? "", "never restart");
  });

  it("documents wait timeout as a parent budget, not a child failure", () => {
    const schema = Tool.getJsonSchema(DelegateTaskTool) as {
      readonly properties?: Readonly<
        Record<
          string,
          {
            readonly description?: unknown;
            readonly anyOf?: ReadonlyArray<{ readonly description?: unknown }>;
          }
        >
      >;
    };
    const mode = schema.properties?.mode;
    const timeoutMs = schema.properties?.timeoutMs;
    const modeText = [mode?.description, ...(mode?.anyOf ?? []).map((entry) => entry.description)]
      .filter((value) => typeof value === "string")
      .join(" ");
    const timeoutText = [
      timeoutMs?.description,
      ...(timeoutMs?.anyOf ?? []).map((entry) => entry.description),
    ]
      .filter((value) => typeof value === "string")
      .join(" ");
    assert.include(modeText, "Defaults to async");
    assert.include(timeoutText, "does not cancel the child");
  });

  it("accepts short task handles, full ids, and unique request ids", () => {
    for (const tool of [
      OrchestratorToolkit.tools.task_status,
      OrchestratorToolkit.tools.task_cancel,
    ]) {
      const schema = JSON.stringify(Tool.getJsonSchema(tool));
      assert.include(schema, "Task handle, full taskId, or unique clientRequestId");
      assert.notInclude(schema, "Do not pass clientRequestId");
    }
  });

  it("publishes delegation hints on the encoded strings agents actually receive", () => {
    const schema = JSON.stringify(Tool.getJsonSchema(DelegateTaskTool));
    for (const guidance of [
      "Self-contained subagent brief (goal, files/base, constraints, verification).",
      "Task kind: implementation, research, review, design, test, or general.",
      "Absolute checkout path to use or copy",
      "Default on if shared except research/review. Worktrees opt in.",
      "Exact model id from orchestrator_capabilities",
      "Instance id from orchestrator_capabilities",
    ])
      assert.include(schema, guidance);
  });

  it("includes research and review exceptions in both delegation catalogs", () => {
    const definition = {
      name: DelegateTaskTool.name,
      description: Tool.getDescription(DelegateTaskTool),
      inputSchema: advertisedJsonSchema(DelegateTaskTool),
    };
    for (const entry of [definition, withCompactAgentCatalog(definition)]) {
      const schema = entry.inputSchema as { properties: { teamBoard: { description: string } } };
      assert.match(schema.properties.teamBoard.description, /shared except research\/review/);
    }
  });

  it("publishes an actionable schedule schema and compatibility string branch", () => {
    assert.equal(
      Context.getOrUndefined(ScheduleTaskTool.annotations, Tool.Title),
      "Schedule a task",
    );
    const schema = Tool.getJsonSchema(ScheduleTaskTool) as {
      readonly type?: unknown;
      readonly properties?: Readonly<
        Record<string, { readonly description?: unknown; readonly anyOf?: ReadonlyArray<unknown> }>
      >;
    };

    assert.equal(schema.type, "object");
    assert.include(JSON.stringify(schema.properties?.schedule), "Use the schedule object");
    assert.include(ScheduleTaskTool.description ?? "", "{type:'once',runAt:");
    assert.isAtLeast(schema.properties?.schedule?.anyOf?.length ?? 0, 2);
    assert.include(ScheduleTaskTool.description ?? "", "schedule is an object");
    assert.include(ScheduleTaskTool.description ?? "", "nextRunAt");
  });

  it("advertises schedule delivery and setup without promising a URL", () => {
    for (const tool of [ScheduleTaskTool, OrchestratorToolkit.tools.list_scheduled_tasks]) {
      const output = JSON.stringify(advertisedToolOutputSchema(tool));
      assert.include(output, '"sent"');
      assert.include(output, '"webhookSetup"');
      assert.notInclude(output, '"webhookUrl"');
    }
  });

  it("says council members are told to stay read-only, not enforced", () => {
    const description = OrchestratorToolkit.tools.council.description ?? "";
    assert.include(description, "told to stay read-only");
    assert.notInclude(description, "as a read-only delegated task");
  });

  it("accepts one or several key names in prepare_api_key", () => {
    const schema = Tool.getJsonSchema(OrchestratorToolkit.tools.prepare_api_key) as {
      readonly required?: readonly string[];
      readonly properties?: Readonly<
        Record<
          string,
          {
            readonly anyOf?: ReadonlyArray<{
              readonly type?: unknown;
              readonly minItems?: unknown;
              readonly maxItems?: unknown;
            }>;
          }
        >
      >;
    };
    assert.deepEqual(schema.required ?? [], []);
    assert.hasAllKeys(schema.properties ?? {}, ["name", "names", "connect"]);
    const names = schema.properties?.names?.anyOf?.find((branch) => branch.type === "array");
    assert.equal(names?.minItems, 1);
    assert.equal(names?.maxItems, 20);
    assert.include(
      OrchestratorToolkit.tools.prepare_api_key.description ?? "",
      "one-use, 60-second ticket",
    );
  });

  it("publishes thread metadata actions from an object-root schema", () => {
    const schema = Tool.getJsonSchema(ThreadUpdateTool) as {
      readonly type?: unknown;
      readonly properties?: Readonly<Record<string, unknown>>;
    };

    assert.equal(schema.type, "object");
    assert.hasAllKeys(schema.properties ?? {}, [
      "threadId",
      "action",
      "target",
      "title",
      "pullRequest",
      "runId",
      "cursor",
      "clientRequestId",
    ]);
    assert.include(ThreadUpdateTool.description ?? "", "Workspace and branch unsupported");
    assert.include(ThreadUpdateTool.description ?? "", "target.userNamedModel=true");
    assert.notInclude(JSON.stringify(schema.properties?.target), "modelPick");
  });

  it("discourages polling in task_status and t3_thread_wait and avoids 'helper' wording", () => {
    assert.include(
      OrchestratorToolkit.tools.task_status.description ?? "",
      "Don't poll running tasks",
    );
    assert.include(OrchestratorToolkit.tools.t3_thread_wait.description ?? "", "Prefer wakes");
    const status = OrchestratorToolkit.tools.task_status.description ?? "";
    for (const part of ["team=true", "team=nextCursor", "ack delivery. Team reads never do."])
      assert.include(status, part);
    for (const tool of Object.values(OrchestratorToolkit.tools)) {
      assert.notInclude((tool.description ?? "").toLowerCase(), "helper", tool.name);
    }
  });
});
