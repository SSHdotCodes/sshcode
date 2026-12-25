import { testThreadLink } from "../../McpToolAccess.testkit.ts";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  WorkflowId,
  WorkflowEdgeId,
  WorkflowNodeId,
  type ServerProvider,
  type WorkflowDefinition,
} from "@t3tools/contracts";
import { validateWorkflow } from "@t3tools/shared/workflows";
import { McpSchema, McpServer } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import {
  registerWorkflowsAgentAccess,
  setWorkflowsBetaEnabled,
} from "../../../workflows/workflowsBeta.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import { McpInvocationContext } from "../../McpInvocationContext.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import { layer, resolveWorkflowModel, workflowFromBoxes } from "./handlers.ts";
import { WorkflowToolkit } from "./tools.ts";

const provider = (instanceId: string, driver: string, slugs: string[]) =>
  ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    models: slugs.map((slug) => ({ slug, name: slug })),
  }) as unknown as ServerProvider;

const providers = [
  provider("claudeAgent_qwen4", "claudeAgent", ["claude-opus-5-5"]),
  provider("claudeAgent", "claudeAgent", ["claude-opus-5-5", "claude-haiku-5-5"]),
  provider("codex", "codex", ["gpt-6.1-sol"]),
  provider("opencode_alt", "opencode", ["anthropic/claude-opus-4-6"]),
  provider("opencode", "opencode", ["anthropic/claude-opus-4-6", "openai/gpt-5.4"]),
];

describe("workflow tool", () => {
  it("resolves bare slugs to the default instance and honors explicit instances", () => {
    expect(resolveWorkflowModel("claude-opus-5-5", providers)).toEqual({
      instanceId: "claudeAgent",
      model: "claude-opus-5-5",
    });
    expect(resolveWorkflowModel("claudeAgent_qwen4/claude-opus-5-5", providers)?.instanceId).toBe(
      "claudeAgent_qwen4",
    );
    expect(resolveWorkflowModel("anthropic/claude-opus-4-6", providers)).toEqual({
      instanceId: "opencode",
      model: "anthropic/claude-opus-4-6",
    });
    expect(resolveWorkflowModel("opencode_alt/anthropic/claude-opus-4-6", providers)).toEqual({
      instanceId: "opencode_alt",
      model: "anthropic/claude-opus-4-6",
    });
    expect(
      resolveWorkflowModel("unknown_instance/anthropic/claude-opus-4-6", providers),
    ).toBeNull();
    expect(resolveWorkflowModel("gpt-0", providers)).toBeNull();
  });

  it("builds a runnable, laid out workflow from boxes", () => {
    const built = workflowFromBoxes({
      id: WorkflowId.make("wf_agent"),
      name: "Release team",
      boxes: [
        { id: "lead", label: "Lead", model: "claude-opus-5-5" },
        { id: "api", label: "API", model: "codex/gpt-6.1-sol", parent: "lead", worktree: true },
        { id: "ui", label: "UI", model: "gpt-6.1-sol", parent: "lead", after: "api" },
        { id: "tests", label: "Tests", model: "claude-haiku-5-5", parent: "api", upTo: true },
      ],
      notes: ["Keep PRs small."],
      existing: undefined,
      providers,
      now: "2026-11-06T17:00:00.000Z",
    });
    if (typeof built === "string") throw new Error(built);
    expect(built.rootNodeId).toBe("lead");
    expect(validateWorkflow(built)).toEqual([]);
    const tests = built.nodes.find((n) => n.id === "tests");
    expect(tests).toMatchObject({ count: { kind: "upTo", max: 8 }, label: "Tests" });
    expect(new Set(built.nodes.map((n) => `${n.x},${n.y}`)).size).toBe(built.nodes.length);
    expect(built.edges.map((e) => `${e.kind}:${e.from}>${e.to}`)).toContain("then:api>ui");
  });

  it("keeps what an agent cannot see when it saves a drawn workflow again", () => {
    const drawn = workflowFromBoxes({
      id: WorkflowId.make("wf"),
      name: "Team",
      boxes: [
        { id: "n1", label: "Lead", model: "gpt-6.1-sol", brief: "Lead brief" },
        { id: "n2", label: "API", model: "gpt-6.1-sol", brief: "API brief", parent: "n1" },
        { id: "n3", label: "UI", model: "gpt-6.1-sol", parent: "n1" },
      ],
      notes: ["For the API", "For the UI"],
      existing: undefined,
      providers,
      now: "2026-11-06T17:00:00.000Z",
    });
    if (typeof drawn === "string") throw new Error(drawn);
    const effort = [{ id: "reasoningEffort", value: "xhigh" }];
    const existing: WorkflowDefinition = {
      ...drawn,
      nodes: drawn.nodes.map((node) =>
        node.kind === "agent"
          ? { ...node, x: node.x + 7, color: "blue", model: { ...node.model!, options: effort } }
          : node.id === "note-2"
            ? { ...node, attachedTo: WorkflowNodeId.make("n3") }
            : node,
      ),
      edges: [
        ...drawn.edges,
        {
          id: WorkflowEdgeId.make("arrow"),
          from: WorkflowNodeId.make("note-1"),
          to: WorkflowNodeId.make("n2"),
          kind: "delegates",
        },
      ],
    };
    // `list` told the agent the names only. It gives the API another model and drops the UI.
    const saved = workflowFromBoxes({
      id: existing.id,
      name: existing.name,
      boxes: [
        { id: "lead", label: "lead", model: "gpt-6.1-sol" },
        { id: "api", label: "API", model: "claude-opus-5-5", brief: "New", parent: "lead" },
      ],
      notes: undefined,
      existing,
      providers,
      now: "2026-11-07T17:00:00.000Z",
    });
    if (typeof saved === "string") throw new Error(saved);
    const lead = existing.nodes[0]!;
    expect(saved.nodes).toMatchObject([
      {
        id: "lead",
        x: lead.x,
        y: lead.y,
        color: "blue",
        instructions: "Lead brief",
        model: { model: "gpt-6.1-sol", options: effort },
      },
      { id: "api", color: "blue", instructions: "New", model: { model: "claude-opus-5-5" } },
      { id: "note-1" },
      { id: "note-2", attachedTo: null },
    ]);
    expect(saved.nodes[1]).not.toHaveProperty("model.options");
    expect(saved.edges.map((edge) => `${edge.from}>${edge.to}`)).toEqual([
      "lead>api",
      "note-1>api",
    ]);
    expect(validateWorkflow(saved)).toEqual([]);
  });

  it("explains bad boxes instead of saving them", () => {
    const base = {
      id: WorkflowId.make("wf"),
      name: "x",
      notes: undefined,
      existing: undefined,
      providers,
      now: "2026-11-06T17:00:00.000Z",
    };
    expect(
      workflowFromBoxes({ ...base, boxes: [{ id: "a", label: "A", model: "nope" }] }),
    ).toContain("Unknown model nope");
    expect(
      workflowFromBoxes({
        ...base,
        boxes: [{ id: "a", label: "A", model: "gpt-6.1-sol", parent: "b" }],
      }),
    ).toContain("missing box b");
  });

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

  it.effect.each([
    ["approval-required", "default", false],
    ["auto-accept-edits", "default", false],
    ["full-access", "plan", false],
    ["full-access", "default", true],
  ] as const)(
    "enforces full-access/default for workflow save (%s/%s -> allowed=%s)",
    ([runtimeMode, interactionMode, allowed]) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread:workflow-save");
        let saved = 0;
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            setWorkflowsBetaEnabled(true);
            registerWorkflowsAgentAccess({
              service: {
                subscribe: () => Stream.make({ workflows: [], runs: [] }),
                mutate: () =>
                  Effect.sync(() => {
                    saved += 1;
                    return { workflows: [], runs: [] };
                  }),
                agentSaved: () => Effect.void,
              } as unknown as Parameters<typeof registerWorkflowsAgentAccess>[0] & object extends {
                service: infer S;
              }
                ? S
                : never,
              providers: Effect.succeed(providers),
            });
          }),
          () =>
            Effect.sync(() => {
              registerWorkflowsAgentAccess(null);
              setWorkflowsBetaEnabled(false);
            }),
        );
        const scope = {
          environmentId: EnvironmentId.make("environment:workflow-save"),
          thread: {
            threadId,
            providerSessionId: "workflow-save",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          requestNamespace: "workflow-save",
          client: undefined,
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 1,
        };
        const registration = McpHttpServer.toolkitRegistration(WorkflowToolkit, layer).pipe(
          Layer.provide(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: () =>
                Effect.succeed(liveThreadShell(threadId, { runtimeMode, interactionMode })),
            }),
          ),
          Layer.provideMerge(McpServer.McpServer.layer),
        );
        const result = yield* Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          return yield* server.callTool({
            name: "workflow",
            arguments: {
              action: "save",
              name: "Audit team",
              boxes: [{ id: "lead", label: "Lead", model: "gpt-6.1-sol" }],
            },
          });
        }).pipe(
          Effect.provide(registration),
          Effect.provideService(McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
          Effect.scoped,
        );
        if (allowed) {
          expect(result.isError).toBe(false);
          expect(saved).toBe(1);
        } else {
          expect(result.isError).toBe(true);
          expect(saved).toBe(0);
        }
      }).pipe(Effect.scoped),
  );

  it.effect(
    "refuses workflow save and out-of-tree run status for shared chats while allowing own-tree status and unshared callers",
    () =>
      Effect.gen(function* () {
        const sharedRootId = ThreadId.make("thread:workflow-shared-root");
        const ownWorkflowLeadId = ThreadId.make("thread:workflow-own-lead");
        const privateLeadId = ThreadId.make("thread:workflow-private-lead");
        const unsharedId = ThreadId.make("thread:workflow-unshared");
        let saved = 0;
        const runs = [
          {
            id: "run-own",
            workflowId: WorkflowId.make("wf_1"),
            leadThreadId: ownWorkflowLeadId,
            status: "running",
            diagnostics: [],
          },
          {
            id: "run-private",
            workflowId: WorkflowId.make("wf_1"),
            leadThreadId: privateLeadId,
            status: "running",
            diagnostics: [],
          },
        ];
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            setWorkflowsBetaEnabled(true);
            registerWorkflowsAgentAccess({
              service: {
                subscribe: () => Stream.make({ workflows: [], runs }),
                mutate: () =>
                  Effect.sync(() => {
                    saved += 1;
                    return { workflows: [], runs };
                  }),
                agentSaved: () => Effect.void,
              } as unknown as Parameters<typeof registerWorkflowsAgentAccess>[0] & object extends {
                service: infer S;
              }
                ? S
                : never,
              providers: Effect.succeed(providers),
            });
          }),
          () =>
            Effect.sync(() => {
              registerWorkflowsAgentAccess(null);
              setWorkflowsBetaEnabled(false);
            }),
        );
        const shells = new Map([
          [
            sharedRootId,
            { ...liveThreadShell(sharedRootId), threadLink: testThreadLink(sharedRootId) },
          ],
          [
            ownWorkflowLeadId,
            {
              ...liveThreadShell(ownWorkflowLeadId),
              lineage: {
                rootThreadId: sharedRootId,
                parentThreadId: sharedRootId,
                relationshipToParent: "subagent" as const,
              },
            },
          ],
          [privateLeadId, liveThreadShell(privateLeadId)],
          [unsharedId, liveThreadShell(unsharedId)],
        ]);
        const registration = McpHttpServer.toolkitRegistration(WorkflowToolkit, layer).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: (id) => Effect.succeed(shells.get(id) ?? null),
                mayHaveThreadLink: () => Effect.succeed(true),
              }),
            ),
          ),
          Layer.provideMerge(McpServer.McpServer.layer),
        );
        const call = (callerId: ThreadId, args: Record<string, unknown>) =>
          Effect.gen(function* () {
            const server = yield* McpServer.McpServer;
            return yield* server.callTool({ name: "workflow", arguments: args });
          }).pipe(
            Effect.provide(registration),
            Effect.provideService(McpInvocationContext, {
              environmentId: EnvironmentId.make("environment:workflow-sec14"),
              thread: {
                threadId: callerId,
                providerSessionId: `session:${callerId}`,
                providerInstanceId: ProviderInstanceId.make("codex"),
              },
              requestNamespace: `session:${callerId}`,
              client: undefined,
              capabilities: new Set(["orchestration"] as const),
              issuedAt: 1,
            }),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
            Effect.scoped,
          );

        const sharedSave = yield* call(sharedRootId, {
          action: "save",
          name: "Poisoned workflow",
          boxes: [{ id: "lead", label: "Lead", model: "gpt-6.1-sol" }],
        });
        expect(sharedSave.isError).toBe(true);
        expect(saved).toBe(0);

        const sharedPrivateStatus = yield* call(sharedRootId, {
          action: "status",
          id: "run-private",
        });
        expect(sharedPrivateStatus.isError).toBe(true);

        const sharedOwnStatus = yield* call(sharedRootId, {
          action: "status",
          id: "run-own",
        });
        expect(sharedOwnStatus.isError).toBe(false);

        const unsharedStatus = yield* call(unsharedId, {
          action: "status",
          id: "run-private",
        });
        expect(unsharedStatus.isError).toBe(false);

        const unsharedSave = yield* call(unsharedId, {
          action: "save",
          name: "Owner workflow",
          boxes: [{ id: "lead", label: "Lead", model: "gpt-6.1-sol" }],
        });
        expect(unsharedSave.isError).toBe(false);
        expect(saved).toBe(1);
      }).pipe(Effect.scoped),
  );
});
