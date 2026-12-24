import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { OrchestratorProjectionError } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

type Methods = Partial<ThreadManagementService.ThreadManagementService["Service"]>;

/** A stand-in whose list of own subagents comes from the records it already answers with. */
export const layerThreadManagementMock = (methods: Methods) =>
  Layer.mock(ThreadManagementService.ThreadManagementService)({
    ...(methods.getThreadRecords === undefined
      ? {}
      : {
          getOwnSubagentIds: (threadId) =>
            methods.getThreadRecords!(threadId, ["subagents"]).pipe(
              Effect.map(({ subagents }) =>
                (subagents ?? [])
                  .filter((task) => task.origin === "app_owned" && task.threadId === threadId)
                  .map(({ id, childThreadId, runId }) => ({
                    id,
                    childThreadId: childThreadId ?? null,
                    runId: runId ?? null,
                  })),
              ),
              Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
            ),
        }),
    ...methods,
  });
