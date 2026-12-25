import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ModelManager from "./ModelManager.ts";

const opencode = ProviderInstanceId.make("opencode");
const projectId = ProjectId.make("scratch");

/** A computer that keeps its Models chat over a restart: each `start` is the server started anew. */
const computer = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const stateDir = yield* fs.makeTempDirectoryScoped();
  const runs: Array<{ id: RunId; userMessageId: MessageId; status: string }> = [];
  let chat: ThreadId | null = null;
  const queue = (messageId: MessageId, status: string) => {
    const run = { id: RunId.make(`run-${runs.length + 1}`), userMessageId: messageId, status };
    runs.push(run);
    return run;
  };
  const start = ModelManager.ModelManager.pipe(
    Effect.provide(
      ModelManager.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ServerConfig.ServerConfig, { stateDir } as never),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([
                {
                  instanceId: ProviderInstanceId.make("codex"),
                  driver: ProviderDriverKind.make("codex"),
                  enabled: true,
                  models: [{ slug: "gpt-6.1-terra" }],
                },
              ] as never),
            }),
            Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
              listInstances: Effect.succeed([
                { instanceId: opencode, driverKind: "opencode", enabled: true },
              ] as never),
            }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed({ providerInstances: {} } as never),
            }),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              ensureScratchProject: Effect.succeed({ projectId } as never),
            }),
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.never,
              streamDomainEventsWhere: () => Stream.never,
            } as never),
            Layer.mock(ThreadLaunch.ThreadLaunchService)({
              launch: (input) =>
                Effect.sync(() => {
                  chat = input.threadId!;
                  queue(input.initialMessage!.messageId!, "running");
                  return { threadId: chat, projection: { runs } } as never;
                }),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadRecords: (threadId) =>
                Effect.succeed({
                  thread: { id: threadId, projectId, archivedAt: null, deletedAt: null },
                  runs,
                } as never),
              sendToThread: (input) =>
                Effect.sync(
                  () =>
                    ({
                      delivery: "queued",
                      run: queue(input.messageId, "queued"),
                      message: { attachments: [] },
                    }) as never,
                ),
            }),
          ),
        ),
      ),
    ),
  );
  return { start, runs };
});

const add = (clientRequestId?: string) => ({
  text: "Add tencent/hy4",
  instanceId: opencode,
  ...(clientRequestId ? { clientRequestId } : {}),
});

it.layer(NodeServices.layer)("asking the Models chat again after a lost answer", (it) => {
  it.effect("queues the request once, also while the first try is on its way", () =>
    Effect.gen(function* () {
      const { start, runs } = yield* computer;
      const models = yield* start;
      const [first, again] = yield* Effect.all(
        [models.request(add("a")), models.request(add("a"))],
        {
          concurrency: 2,
        },
      );
      expect(again).toEqual(first);
      const next = yield* models.request(add("b"));
      expect(yield* models.request(add("b"))).toEqual(next);
      expect(runs).toHaveLength(2);
      yield* models.request(add());
      yield* models.request(add());
      expect(runs).toHaveLength(4);
    }),
  );

  it.effect("knows the request after the server restarted in between", () =>
    Effect.gen(function* () {
      const { start, runs } = yield* computer;
      const first = yield* (yield* start).request(add("a"));
      const second = yield* (yield* start).request(add("b"));
      const restarted = yield* start;
      expect(yield* restarted.request(add("a"))).toEqual(first);
      expect(yield* restarted.request(add("b"))).toEqual(second);
      expect(runs).toHaveLength(2);
    }),
  );
});
