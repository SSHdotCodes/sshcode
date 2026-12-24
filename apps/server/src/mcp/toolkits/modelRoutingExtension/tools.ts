import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as ModelRoutingHook from "../../../modelRouting/ModelRoutingHook.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const id = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120));

const PreferenceInput = Schema.Struct({
  scope: id.annotate({ description: "Task scope (e.g. code_review, ui_design, long prompt)." }),
  prefer: id.annotate({ description: "Exact preferred model id." }),
  over: id.annotate({ description: "Exact dispreferred model id." }),
  reason: Schema.optional(Schema.String.check(Schema.isMaxLength(200))).annotate({
    description: "Short reason.",
  }),
});

const PreferenceResult = Schema.Struct({
  saved: Schema.Boolean,
  scope: Schema.String,
  prefer: Schema.String,
  over: Schema.String,
  totalAnswered: Schema.Int,
});

/** Builds the preference tool an extension names. */
export const makeToolkit = (extension: ModelRoutingHook.ModelRoutingExtensionMcpTools) =>
  Toolkit.make(
    Tool.make(extension.toolName, {
      description: extension.description,
      parameters: PreferenceInput,
      success: PreferenceResult,
      failure: OrchestratorMcpFailure,
      failureMode: "return",
      dependencies: [
        McpInvocationContext.McpInvocationContext,
        ThreadManagementService.ThreadManagementService,
      ],
    })
      .annotate(Tool.Title, extension.title)
      .annotate(Tool.Readonly, false)
      .annotate(Tool.Destructive, false)
      .annotate(Tool.Idempotent, false),
  );

/**
 * The optional model-routing extension's preference tool, or null without one. The
 * extension names and describes it; the server builds it so it registers like every other
 * `/mcp` tool, with its access declared.
 */
export const ModelRoutingExtensionToolkit =
  ModelRoutingHook.extensionMcpTools === null
    ? null
    : makeToolkit(ModelRoutingHook.extensionMcpTools);
