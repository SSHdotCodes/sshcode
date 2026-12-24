import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ModelRoutingHook from "../../../modelRouting/ModelRoutingHook.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as Handlers from "./handlers.ts";
import { makeToolkit } from "./tools.ts";

const toolName = "save_preference_probe";
const toolkit = makeToolkit({
  toolName,
  title: "Save preference",
  purpose: "Save a preference",
  description: "Save a preference.",
});
const threadId = ThreadId.make("preference-thread");

it.effect.each(["agent", "outside", "no-hook"] as const)(
  "saves a preference only for an agent thread with an extension hook: %s",
  (caller) =>
    Effect.gen(function* () {
      const saved: Array<ModelRoutingHook.ModelRoutingPreferenceInput> = [];
      const scope: McpInvocationContext.McpInvocationScope = {
        environmentId: EnvironmentId.make("preference-environment"),
        requestNamespace: "preference-test",
        issuedAt: 0,
        thread:
          caller === "outside"
            ? undefined
            : {
                threadId,
                providerSessionId: "preference-session",
                providerInstanceId: ProviderInstanceId.make("codex"),
              },
        client:
          caller === "outside"
            ? { sessionId: "outside", label: "Outside", access: "full-access" }
            : undefined,
        capabilities: new Set(["orchestration"]),
      };
      const hook = Layer.succeed(ModelRoutingHook.ModelRoutingHook, {
        enabled: true,
        suggest: () => Effect.succeed(null),
        shadowAutoDecision: () => Effect.void,
        recordPreference: (input) =>
          Effect.sync(() => {
            saved.push(input);
            return {
              entry: { taskKind: input.scope, winner: input.prefer, loser: input.over, at: 1 },
              totalAnswered: saved.length,
            };
          }),
      });
      const dependencies = Layer.mergeAll(
        Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (id) => Effect.succeed(liveThreadShell(id)),
        }),
      );
      const handlers = McpToolAccess.HandlersLayer.layer(Handlers.layer(toolkit, toolName));
      const built = yield* toolkit.pipe(
        Effect.provide(caller === "no-hook" ? handlers : handlers.pipe(Layer.provide(hook))),
      );
      const events = yield* built
        .handle(toolName, { scope: "code_review", prefer: "model-a", over: "model-b" })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      const result = events.at(-1)?.result;
      if (caller === "agent") {
        expect(saved).toEqual([{ scope: "code_review", prefer: "model-a", over: "model-b" }]);
        expect(result).toEqual({
          saved: true,
          scope: "code_review",
          prefer: "model-a",
          over: "model-b",
          totalAnswered: 1,
        });
      } else {
        expect(saved).toEqual([]);
        expect(result).toMatchObject({
          _tag: "OrchestratorMcpFailure",
          code: caller === "outside" ? "capability_denied" : "orchestration_error",
        });
      }
    }).pipe(Effect.scoped),
);
