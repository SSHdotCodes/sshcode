import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { OrchestratorProjectionError } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";
import { OrchestratorMcpService } from "./OrchestratorMcpService.ts";
import * as ThreadMetadataMcp from "./ThreadMetadataMcpService.ts";

const threadId = ThreadId.make("thread:metadata-caller");
const otherThreadId = ThreadId.make("thread:metadata-other");
const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:metadata-test"),
  requestNamespace: "provider-session:metadata-test",
  thread: {
    threadId,
    providerSessionId: "provider-session:metadata-test",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

function layerService(
  getThreadShell: ThreadManagement.ThreadManagementService["Service"]["getThreadShell"],
  options?: { readonly failOnRecords?: boolean },
) {
  return ThreadMetadataMcp.layer.pipe(
    Layer.provide(Layer.mock(OrchestratorMcpService)({})),
    Layer.provide(
      Layer.merge(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell,
          getThreadRecords: () =>
            Effect.die(
              options?.failOnRecords === false
                ? "unexpected getThreadRecords"
                : "projection must not load after shell failure",
            ),
          dispatch: () => Effect.die("dispatch must not run when caller cannot be loaded"),
          getOwnSubagentIds: () => Effect.succeed([]),
          mayHaveThreadLink: () => Effect.succeed(false),
        } satisfies Partial<ThreadManagement.ThreadManagementService["Service"]>),
        NodeCrypto.layer,
      ),
    ),
  );
}

const updateCallingThread = Effect.gen(function* () {
  const service = yield* ThreadMetadataMcp.ThreadMetadataMcpService;
  return yield* service.update(scope, {
    action: "rename",
    title: "Renamed thread",
    clientRequestId: "metadata-caller-classification",
  });
});

const updateOtherThread = Effect.gen(function* () {
  const service = yield* ThreadMetadataMcp.ThreadMetadataMcpService;
  return yield* service.update(scope, {
    threadId: otherThreadId,
    action: "rename",
    title: "Hijacked title",
    clientRequestId: "metadata-other-caller-check",
  });
});

it.effect("reports an absent calling thread as thread_not_found", () =>
  Effect.gen(function* () {
    const error = yield* updateCallingThread.pipe(
      Effect.provide(layerService(() => Effect.succeed(null))),
      Effect.flip,
    );

    expect(error.code).toBe("thread_not_found");
  }),
);

it.effect("keeps calling-thread storage failures as orchestration errors", () =>
  Effect.gen(function* () {
    const error = yield* updateCallingThread.pipe(
      Effect.provide(
        layerService(() =>
          Effect.fail(
            new OrchestratorProjectionError({
              threadId,
              cause: new Error("storage unavailable"),
            }),
          ),
        ),
      ),
      Effect.flip,
    );

    expect(error.code).toBe("orchestration_error");
  }),
);

it.effect("refuses updating another thread when the calling thread cannot be loaded", () =>
  Effect.gen(function* () {
    const targetShell = liveThreadShell(otherThreadId);
    const missingCaller = yield* updateOtherThread.pipe(
      Effect.provide(
        layerService((id) => Effect.succeed(id === otherThreadId ? targetShell : null)),
      ),
      Effect.flip,
    );
    expect(missingCaller.code).toBe("thread_not_found");

    const erroredCaller = yield* updateOtherThread.pipe(
      Effect.provide(
        layerService((id) =>
          id === otherThreadId
            ? Effect.succeed(targetShell)
            : Effect.fail(
                new OrchestratorProjectionError({
                  threadId,
                  cause: new Error("caller shell read failed"),
                }),
              ),
        ),
      ),
      Effect.flip,
    );
    expect(erroredCaller.code).toBe("orchestration_error");
  }),
);

it.effect("finds a chat of this computer by its address, and none of another", () => {
  const asked: Array<string> = [];
  return Effect.gen(function* () {
    const service = yield* ThreadMetadataMcp.ThreadMetadataMcpService;
    /** The chat it settles on, which it reads right before the calling one. */
    const chatAt = (environmentId: string) => {
      const address = `http://127.0.0.1:3773/${encodeURIComponent(environmentId)}/${encodeURIComponent(otherThreadId)}`;
      return service
        .update(scope, {
          threadId: ThreadId.make(address),
          action: "rename",
          title: "Renamed thread",
          clientRequestId: `metadata-address-${environmentId}`,
        })
        .pipe(
          Effect.flip,
          Effect.map(() => asked.at(-2) === otherThreadId),
        );
    };
    expect(yield* chatAt(scope.environmentId)).toBe(true);
    expect(yield* chatAt("environment:elsewhere")).toBe(false);
  }).pipe(
    Effect.provide(
      layerService((id) => {
        asked.push(id);
        return Effect.succeed(id === otherThreadId ? liveThreadShell(otherThreadId) : null);
      }),
    ),
  );
});
