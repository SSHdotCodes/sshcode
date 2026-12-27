import { taskReference } from "../orchestration-v2/taskReference.ts";
import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  CommandId,
  ThreadId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type WorkflowDefinition,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { resolveAttachmentPath } from "../attachmentStore.ts";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Config from "../config.ts";
import * as Database from "../persistence/Sqlite.ts";
import * as Registry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Replay from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import {
  makeTestAdapter,
  type CapturedTurn,
} from "../orchestration-v2/testkit/ProviderSwitch.testkit.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as Worker from "../orchestration-v2/EffectWorker.ts";
import * as Projections from "../orchestration-v2/ProjectionStore.ts";
import * as Receipts from "../orchestration-v2/CommandReceiptStore.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as Launch from "../orchestration-v2/ThreadLaunchService.ts";
import * as LocalFiles from "../assets/LocalFileAttachments.ts";
import * as Folders from "../project/ManagedProjectFolders.ts";
import * as Projects from "../project/ProjectService.ts";
import * as Setup from "../project/ProjectSetupScriptRunner.ts";
import * as WarmWorktreePool from "../project/WarmWorktreePool.ts";
import * as SetupTracker from "../project/WorktreeSetupTracker.ts";
import * as CloneTracker from "../project/ProjectCloneTracker.ts";
import * as Terminals from "../terminal/Manager.ts";
import * as Git from "../git/GitWorkflowService.ts";
import * as GitDriver from "../vcs/GitVcsDriver.ts";
import * as Providers from "../provider/testUtils/providerRegistryMock.ts";
import * as Generation from "../textGeneration/TextGeneration.ts";
import * as Settings from "../serverSettings.ts";
import * as Usage from "../usage/UsageLimitSources.ts";
import * as Tasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as Secrets from "../secrets/SecretRequests.ts";
import * as Mcp from "../mcp/OrchestratorMcpService.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as Workflows from "./WorkflowsService.ts";
import { catalog, selection, workflowFixture } from "./fixtures.ts";

it.live.each([
  { stopFirst: false, withOptions: false },
  { stopFirst: true, withOptions: false },
  { stopFirst: false, withOptions: true },
  { stopFirst: false, withOptions: false, stopRun: true },
  { stopFirst: false, withOptions: true, omitTarget: "active" },
  { stopFirst: false, withOptions: true, omitTarget: "reopen" },
  { stopFirst: false, withOptions: true, omitTarget: "ordinary" },
])(
  "runs and retries a workflow through real delegation (stop first: $stopFirst, effort: $withOptions, stop run: $stopRun, omit target: $omitTarget)",
  ({ stopFirst, withOptions, stopRun = false, omitTarget }) =>
    Effect.gen(function* () {
      const reopen = omitTarget === "reopen" || omitTarget === "ordinary";
      const cwd = yield* checkpointWorkspace("workflows-e2e");
      const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const leadStarted = yield* Deferred.make<void>(),
        releaseLead = yield* Deferred.make<void>();
      const childStarted = yield* Deferred.make<void>(),
        releaseChild = yield* Deferred.make<void>();
      const leadSelection = {
        ...selection,
        ...(withOptions ? { options: [{ id: "reasoningEffort", value: "xhigh" }] } : {}),
      };
      const capabilities = {
        optionDescriptors: [
          {
            id: "reasoningEffort",
            label: "Reasoning effort",
            type: "select" as const,
            options: ["low", "high", "xhigh"].map((id) => ({ id, label: id })),
          },
        ],
      };
      const childSelection = {
        instanceId: ProviderInstanceId.make("worker-provider"),
        model: "gpt-6.1-sol",
        ...(withOptions ? { options: [{ id: "reasoningEffort", value: "low" }] } : {}),
      };
      const registry = Registry.layerFromAdapters([
        makeTestAdapter({
          instanceId: selection.instanceId,
          driver: ProviderDriverKind.make("codex"),
          capabilities: CodexProviderCapabilitiesV2,
          modelSelection: leadSelection,
          responseByRunOrdinal: { 1: "Lead finished" },
          capturedTurns: captured,
          holdRunOrdinal: reopen ? 2 : 1,
          holdFirstTurn: leadStarted,
          releaseFirstTurn: releaseLead,
          ...(stopRun ? { interruptedRunOrdinals: new Set([1]) } : {}),
        }),
        makeTestAdapter({
          instanceId: childSelection.instanceId,
          driver: ProviderDriverKind.make("codex"),
          capabilities: CodexProviderCapabilitiesV2,
          modelSelection: childSelection,
          responseByRunOrdinal: { 1: "Worker finished" },
          capturedTurns: captured,
          ...(stopFirst
            ? {
                holdFirstTurn: childStarted,
                releaseFirstTurn: releaseChild,
                interruptedRunOrdinals: new Set([1]),
              }
            : {}),
        }),
      ]);
      const database = Database.layerMemory;
      // One settings service, as in the app: the orchestrator checks the worker's
      // account against the same settings that thread management reads.
      const settings = Settings.layerTest({
        workflowsBeta: true,
        responseStreamingMode: "turn",
        providerInstances: { [childSelection.instanceId]: { driver: "codex", enabled: true } },
      });
      const replay = Replay.layerWithRegistry(
        {
          name: "workflows-e2e",
          runtimePolicyOverride: {
            cwd,
            approvalPolicy: "never",
            sandboxPolicy: { type: "readOnly" },
          },
        },
        registry,
        {
          databaseLayer: database,
          serverSettingsLayer: settings.pipe(Layer.orDie),
          // Wakes the lead for a subagent's result, as the server does.
          runContinuationWorker: true,
        },
      );
      const receipts = Receipts.layer.pipe(Layer.provide(database));
      const threads = Threads.layer.pipe(Layer.provide(Layer.mergeAll(replay, settings, receipts)));
      const projectId = ProjectId.make("workflow-project");
      const project = {
        id: projectId,
        title: "Workflows",
        workspaceRoot: cwd,
        repositoryIdentity: null,
        faviconPath: null,
        defaultModelSelection: selection,
        defaultThreadEnvMode: null,
        scripts: [],
        createdAt: "2026-11-06T00:00:00.000Z",
        updatedAt: "2026-11-06T00:00:00.000Z",
        deletedAt: null,
      };
      const external = Layer.mergeAll(
        Config.layerTest(cwd, { prefix: "workflow-integration-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
        NodeServices.layer,
        NodeCrypto.layer,
        settings,
        Providers.layer([
          ...catalog.map((provider) => ({
            ...provider,
            models: provider.models.map((model) => ({ ...model, capabilities })),
          })),
          {
            ...catalog[0]!,
            instanceId: childSelection.instanceId,
            models: [
              {
                ...catalog[0]!.models[0]!,
                slug: childSelection.model,
                name: "GPT-6.1 Sol",
                capabilities,
              },
            ],
          },
        ]),
        Layer.mock(Projects.ProjectService)({
          getById: () => Effect.succeed(Option.some(project)),
        }),
        Layer.mock(Folders.ManagedProjectFolders)({
          namedProjectsRoot: "",
          ensureScratchProject: Effect.succeed({ projectId }),
          folderForThread: () => Effect.succeed(Option.none()),
        }),
        Layer.mock(Generation.TextGeneration)({}),
        Layer.mock(Git.GitWorkflowService)({}),
        Layer.mock(GitDriver.GitVcsDriver)({}),
        Layer.mock(Setup.ProjectSetupScriptRunner)({
          runForThread: () => Effect.succeed({ status: "no-script" as const }),
        }),
        Layer.succeed(WarmWorktreePool.WarmWorktreePool, {
          claim: () => Effect.succeed(null),
          noteWorktreeStart: () => Effect.void,
          reserveForegroundSetup: Effect.void,
          recycle: () => Effect.succeed("unavailable"),
        }),
        SetupTracker.layer,
        Layer.mock(CloneTracker.ProjectCloneTracker)({ get: () => Effect.succeed(null) }),
        Layer.mock(Terminals.TerminalManager)({ close: () => Effect.void }),
        Layer.mock(Usage.UsageLimitSources)({ current: Effect.succeed([]) }),
        Layer.mock(Tasks.ScheduledTaskService)({}),
        Layer.mock(Secrets.SecretRequests)({}),
      );
      const launch = Launch.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            external,
            threads,
            receipts,
            Projections.layer.pipe(Layer.provide(database)),
            IdAllocator.layer,
          ),
        ),
      );
      const workflows = Workflows.layer.pipe(
        Layer.provideMerge(Layer.mergeAll(external, threads, launch, registry)),
      );
      const all = Mcp.layer.pipe(
        Layer.provide(LocalFiles.layer),
        Layer.provideMerge(workflows),
        Layer.provideMerge(replay),
      );
      yield* Effect.gen(function* () {
        const service = yield* Workflows.WorkflowsService,
          orchestrator = yield* Orchestrator.OrchestratorV2,
          mcp = yield* Mcp.OrchestratorMcpService,
          worker = yield* Worker.OrchestrationEffectWorkerV2;
        const source = workflowFixture();
        const drawnWorker =
          omitTarget && omitTarget !== "ordinary"
            ? { ...childSelection, ...selection }
            : childSelection;
        const workflow: WorkflowDefinition = {
          ...source,
          nodes: source.nodes
            .slice(0, 2)
            .map((n) =>
              n.kind === "agent"
                ? { ...n, model: n.id === "worker" ? drawnWorker : leadSelection }
                : n,
            ),
          edges: source.edges.slice(0, 1),
        };
        yield* service.mutate({ type: "save", workflow });
        const chat = ThreadId.make("normal-chat");
        const createChat = (modelSelection: typeof leadSelection) =>
          orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("normal-chat"),
            threadId: chat,
            projectId,
            title: "Normal chat",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
        if (reopen) yield* createChat(leadSelection);
        const started = yield* service.start({
          workflowId: workflow.id,
          task: "Finish the drawn workflow",
          ...(reopen ? { chatThreadId: chat } : {}),
        });
        if (reopen) {
          yield* service.subscribe().pipe(
            Stream.filter((s) => s.runs[0]?.status === "completed"),
            Stream.runHead,
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("continue"),
            threadId: started.leadThreadId,
            messageId: MessageId.make("continue"),
            text: "Continue",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "queue_after_active" },
          });
        }
        yield* Deferred.await(leadStarted);
        const lead = yield* orchestrator.getThreadProjection(started.leadThreadId);
        expect(lead.thread.creationSource).toBe(reopen ? "web" : "workflows");
        expect(lead.thread.modelSelection).toEqual(leadSelection);
        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("workflow-test"),
          requestNamespace: "workflow-session",
          thread: {
            threadId: lead.thread.id,
            providerInstanceId: selection.instanceId,
            providerSessionId: lead.providerSessions[0]!.id,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        if (omitTarget) {
          const handoff = Mcp.delegateAsLead(
            mcp,
            scope,
            {
              task: "Work",
              title: "worker",
              clientRequestId: "worker",
              mode: "async",
            },
            true,
          );
          if (omitTarget === "ordinary") {
            // The chat's own delegation still asks for Auto. This test server has no router.
            const refused = yield* handoff.pipe(Effect.flip);
            expect(refused.message).toContain('No model "auto"');
          } else {
            const { started: child } = yield* handoff;
            const projection = yield* orchestrator.getThreadProjection(child.childThreadId);
            expect(projection.thread.modelSelection).toEqual(drawnWorker);
            const state = yield* service
              .subscribe()
              .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
            expect(state.runs[0]).toMatchObject({
              id: started.runId,
              agents: [{ nodeId: "lead" }, { nodeId: "worker", threadId: child.childThreadId }],
            });
          }
          yield* Deferred.succeed(releaseLead, undefined);
          yield* worker.drain();
          return;
        }
        const wrong = yield* mcp
          .delegateTask(scope, {
            task: "Work",
            title: "worker",
            target: { model: selection.model },
            clientRequestId: "wrong",
          })
          .pipe(Effect.result);
        expect(wrong._tag).toBe("Failure");
        const fs = yield* FileSystem.FileSystem;
        const clip = (yield* Path.Path).join(cwd, "recording.wav");
        yield* fs.writeFileString(clip, "workflow recording");
        // Auto would choose a different worker. The lead must use the drawn model and
        // the router must not learn it as the lead's personal choice.
        const { started: delegated } = yield* Mcp.delegateAsLead(
          {
            ...mcp,
            autoObjection: () => Effect.succeed("Auto would pick another model."),
            noteOverruledAuto: () => Effect.die("Workflow choice reported as a lead override"),
          },
          scope,
          {
            attachmentPaths: ["recording.wav"],
            task: "Work",
            title: "worker",
            target: { providerInstanceId: childSelection.instanceId, model: childSelection.model },
            mode: stopFirst || stopRun ? "async" : "wait",
            clientRequestId: "worker",
          },
          true,
        );
        yield* fs.remove(clip);
        if (stopRun) {
          // The worker is done, and its result waits for the lead's turn to end.
          yield* orchestrator
            .streamStoredEventsFrom({ threadId: lead.thread.id, eventType: "subagent.updated" })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "subagent.updated" && event.payload.status === "completed",
              ),
              Stream.runHead,
            );
          yield* worker.drain();
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("queued-behind-the-lead"),
            threadId: lead.thread.id,
            messageId: MessageId.make("queued-behind-the-lead"),
            text: "And then this.",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "queue_after_active" },
          });
          yield* service.mutate({ type: "cancelRun", runId: started.runId });
          yield* Deferred.succeed(releaseLead, undefined);
          yield* orchestrator
            .streamStoredEventsFrom({ threadId: lead.thread.id, eventType: "run.updated" })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" && event.payload.status === "interrupted",
              ),
              Stream.runHead,
            );
          yield* worker.drain();
          yield* service.refresh;
          const stopped = yield* service
            .subscribe()
            .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
          expect(stopped.runs[0]).toMatchObject({ id: started.runId, status: "cancelled" });
          const { runs } = yield* orchestrator.getThreadRecords(lead.thread.id, ["runs"]);
          expect(runs.filter((run) => run.startedAt !== null).map((run) => run.status)).toEqual([
            "interrupted",
          ]);
          // Like the Stop button, it does not set the chat to work on what waits in its queue.
          expect(runs.find((run) => run.userMessageId === "queued-behind-the-lead")?.status).toBe(
            "queued",
          );
          return;
        }
        if (stopFirst) {
          yield* Deferred.await(childStarted);
          yield* service.mutate({
            type: "stopAgent",
            runId: started.runId,
            threadId: delegated.childThreadId,
          });
          yield* Deferred.succeed(releaseChild, undefined);
          yield* orchestrator
            .streamStoredEventsFrom({ threadId: lead.thread.id, eventType: "subagent.updated" })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "subagent.updated" &&
                  taskReference(event.payload.id) === delegated.taskId &&
                  event.payload.status === "cancelled",
              ),
              Stream.runHead,
            );
          expect(
            (yield* orchestrator.getThreadProjection(lead.thread.id)).subagents.find(
              (t) => taskReference(t.id) === delegated.taskId,
            )?.status,
          ).toBe("cancelled");
        } else expect(delegated.status).toBe("completed");
        const child = yield* orchestrator.getThreadProjection(delegated.childThreadId);
        expect(child.thread.modelSelection).toEqual(childSelection);
        expect(child.messages[0]!.text).toContain("No child boxes. Do not delegate.");
        expect(child.messages[0]!.text).not.toContain("lead brief");
        expect(child.messages[0]!.context?.records[0]).toMatchObject({
          kind: "workflow",
          nodeId: "worker",
        });
        yield* service.refresh;
        yield* service.mutate({
          type: "retryAgent",
          runId: started.runId,
          threadId: delegated.childThreadId,
        });
        const retryState = yield* service
          .subscribe()
          .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
        const retry = retryState.runs[0]!.agents.find(
          (a) => a.retryOf === delegated.childThreadId,
        )!;
        expect(retry).toMatchObject({ nodeId: "worker", slot: 0, parentThreadId: lead.thread.id });
        const retried = yield* orchestrator.getThreadProjection(retry.threadId);
        expect(retried.thread.modelSelection).toEqual(childSelection);
        expect(retried.thread.lineage.parentThreadId).toBe(lead.thread.id);
        expect(retried.messages[0]!.text).toBe(child.messages[0]!.text);
        const media = retried.messages[0]!.attachments;
        expect(media[0]?.id).not.toBe(child.messages[0]!.attachments[0]?.id);
        expect(media).toMatchObject([{ name: "recording.wav", mimeType: "audio/wav" }]);
        const { attachmentsDir } = yield* Config.ServerConfig;
        expect(
          yield* fs.readFileString(
            resolveAttachmentPath({ attachmentsDir, attachment: media[0]! })!,
          ),
        ).toBe("workflow recording");
        yield* orchestrator
          .streamStoredEventsFrom({ threadId: lead.thread.id, eventType: "subagent.updated" })
          .pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "subagent.updated" &&
                event.payload.childThreadId === retry.threadId &&
                event.payload.result !== null,
            ),
            Stream.runHead,
          );
        yield* Deferred.succeed(releaseLead, undefined);
        yield* orchestrator
          .streamStoredEventsFrom({ threadId: lead.thread.id, eventType: "run.updated" })
          .pipe(
            Stream.filter(
              ({ event }) => event.type === "run.updated" && event.payload.status === "completed",
            ),
            Stream.runHead,
          );
        yield* worker.drain();
        yield* orchestrator
          .streamStoredEventsFrom({ threadId: lead.thread.id, eventType: "run.updated" })
          .pipe(
            Stream.mapEffect(() => orchestrator.getThreadRecords(lead.thread.id, ["runs"])),
            Stream.filter((p) =>
              p.runs.every((r) =>
                ["completed", "failed", "cancelled", "interrupted"].includes(r.status),
              ),
            ),
            Stream.runHead,
          );
        yield* worker.drain();
        // The run ends once the lead had its turn on the retry's result.
        const state = yield* service.subscribe().pipe(
          Stream.filter((s) => s.runs[0]?.status === "completed"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(state.runs[0]).toMatchObject({
          id: started.runId,
          status: "completed",
          agents: [
            expect.objectContaining({ nodeId: "lead", status: "completed" }),
            expect.objectContaining({
              nodeId: "worker",
              status: stopFirst ? "cancelled" : "completed",
            }),
            expect.objectContaining({
              nodeId: "worker",
              retryOf: delegated.childThreadId,
              status: stopFirst ? "interrupted" : "completed",
            }),
          ],
        });
        expect(
          (yield* Ref.get(captured)).filter(
            (turn) => turn.modelSelection.model === childSelection.model,
          ),
        ).toHaveLength(2);
        for (const turn of yield* Ref.get(captured)) {
          expect(turn.modelSelection).toEqual(
            turn.modelSelection.model === childSelection.model ? childSelection : leadSelection,
          );
        }
        const parentAfter = yield* orchestrator.getThreadProjection(lead.thread.id);
        expect(
          parentAfter.messages.filter((m) => m.text.startsWith("Retry started:")),
        ).toHaveLength(1);
        expect(
          parentAfter.contextTransfers.filter(
            (t) => t.type === "subagent_result" && t.sourceThreadId === retry.threadId,
          ),
        ).toHaveLength(1);
        expect(
          parentAfter.subagents.find((t) => t.childThreadId === retry.threadId)?.completionWake,
        ).toBe("always");
        if (stopFirst) return;
        yield* createChat(childSelection);
        const fromChat = yield* service.start({
          workflowId: workflow.id,
          task: "Use my chat model",
          chatThreadId: chat,
        });
        yield* orchestrator
          .streamStoredEventsFrom({ threadId: chat, eventType: "run.updated" })
          .pipe(
            Stream.filter(
              ({ event }) => event.type === "run.updated" && event.payload.status === "completed",
            ),
            Stream.runHead,
          );
        yield* worker.drain();
        yield* service.refresh;
        const reused = yield* orchestrator.getThreadProjection(chat);
        expect(reused.thread.creationSource).toBe("web");
        expect(reused.thread.modelSelection).toEqual(childSelection);
        expect(reused.messages[0]!.context?.records[0]).toMatchObject({
          kind: "workflow",
          runId: fromChat.runId,
        });
        const after = yield* service
          .subscribe()
          .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
        expect(after.runs[0]).toMatchObject({
          origin: "chat",
          leadThreadId: chat,
          status: "completed",
        });
      }).pipe(Effect.provide(all));
    }).pipe(Effect.scoped),
  60_000,
);
