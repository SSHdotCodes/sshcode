import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ModelRoutingHook from "../../../modelRouting/ModelRoutingHook.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller, refuseRestrictedCaller } from "../../threadAccess.ts";
import type { makeToolkit } from "./tools.ts";

/** Saves a preference the owner stated in a T3 chat. Outside MCP clients cannot. */
export const layer = (toolkit: ReturnType<typeof makeToolkit>, toolName: string) =>
  McpToolAccess.toLayer(
    toolkit,
    Effect.gen(function* () {
      const hook = yield* Effect.serviceOption(ModelRoutingHook.ModelRoutingHook);
      return {
        [toolName]: McpToolAccess.writes((input: ModelRoutingHook.ModelRoutingPreferenceInput) =>
          Effect.gen(function* () {
            const scope = yield* McpInvocationContext.McpInvocationContext;
            if (scope.thread === undefined) {
              return yield* new OrchestratorMcpFailure({
                code: "capability_denied",
                message: "This credential cannot record model preferences.",
              });
            }
            const { caller, threads } = yield* readCaller();
            yield* refuseRestrictedCaller(
              threads,
              caller,
              "Model preferences are not available in a linked chat.",
            );
            if (Option.isNone(hook) || hook.value.recordPreference === undefined) {
              return yield* new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Model preference recording is unavailable.",
              });
            }
            const saved = yield* hook.value
              .recordPreference(input)
              .pipe(
                Effect.mapError(
                  (err) =>
                    new OrchestratorMcpFailure({ code: "invalid_request", message: err.message }),
                ),
              );
            return {
              saved: true,
              scope: saved.entry.taskKind,
              prefer: saved.entry.winner,
              over: saved.entry.loser,
              totalAnswered: saved.totalAnswered,
            };
          }),
        ),
      };
    }),
  );
