import {
  OrchestratorMcpFailure,
  PreviewAutomationActInput,
  PreviewAutomationDialogInput,
  PreviewAutomationError,
  PreviewAutomationEvaluateInput,
  PreviewAutomationNavigateInput,
  PreviewAutomationOpenInput,
  PreviewAutomationRecordingArtifact,
  PreviewAutomationRecordingStatus,
  PreviewAutomationResizeInput,
  PreviewAutomationSelectResult,
  PreviewAutomationSetColorSchemeInput,
  PreviewAutomationSnapshot,
  PreviewAutomationTabTargetInput,
  PreviewObservationOptions,
  PreviewAutomationWaitForInput,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as FileSystem from "effect/FileSystem";
import { Tool, Toolkit } from "effect/ai";

import {
  PreviewDoneAnswer,
  PreviewResizeAnswer,
  PreviewStatusAnswer,
  PreviewTabAnswer,
} from "./answers.ts";

import * as QaSandbox from "../../../preview/QaSandbox.ts";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import * as ServerConfig from "../../../config.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  PreviewAutomationBroker.PreviewAutomationBroker,
  QaSandbox.QaSandbox,
];

/** What a browser action fails with, including the access gate's refusal. */
const PreviewToolFailure = Schema.Union([PreviewAutomationError, OrchestratorMcpFailure]);

const pageUrlFields = {
  url: Schema.optional(Schema.String),
  notice: Schema.optional(Schema.String),
};

// What an action changed on an observed tab (see BrowserObservations). Kept
// loose here: its full shape would be advertised to every agent session.
const PreviewActPageChange = Schema.Record(Schema.String, Schema.Unknown);

const actFields = {
  ok: PreviewDoneAnswer.fields.ok,
  page: Schema.optional(PreviewActPageChange),
  notice: Schema.optional(Schema.String),
};

const PreviewActResult = Schema.Struct(actFields).annotate({
  description: "The preview action completed successfully.",
});

/** Drives the real browser and can destroy page state. */
const browserTool = <T extends Tool.Any>(tool: T): T =>
  tool.annotate(Tool.OpenWorld, true).annotate(Tool.Destructive, true) as T;

/** Same open-world browser access, but the action does not destroy page state. */
const safeBrowserTool = <T extends Tool.Any>(tool: T): T =>
  tool.annotate(Tool.OpenWorld, true).annotate(Tool.Destructive, false) as T;

/** A safe browser action that only observes, so it is also repeatable. */
const readonlyBrowserTool = <T extends Tool.Any>(tool: T): T =>
  safeBrowserTool(tool).annotate(Tool.Readonly, true).annotate(Tool.Idempotent, true) as T;

const QaSandboxTool = Tool.make("qa_sandbox", {
  description:
    "Start/reuse an isolated copy of this checkout's app with fake models for SSHCode UI checks. Background tab; stop removes it; status lists yours (30m idle TTL).",
  parameters: QaSandbox.QaSandboxInput.check(
    Schema.makeFilter(({ action, id, repositoryPath, seed }) => {
      if (action === "start") return !id || "Start takes repositoryPath and seed only.";
      // With no id, stop closes every sandbox owned by this thread.
      if (action === "stop" && !id?.trim())
        return (
          (id === undefined && !repositoryPath && !seed) ||
          "To stop one sandbox, send its id from status. Stop with no other field stops them all."
        );
      return true;
    }),
  ),
  success: Schema.Record(Schema.String, Schema.Unknown),
  failure: PreviewToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "QA sandbox")
  .annotate(Tool.Destructive, false);

const PreviewStatusTool = Tool.make("preview_status", {
  description:
    "List browser tabs, owners, dialogs and profiles. Read any tab; act only on your own or unclaimed tabs.",
  parameters: PreviewAutomationTabTargetInput,
  success: PreviewStatusAnswer,
  failure: PreviewToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Get preview status")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const PreviewOpenTool = browserTool(
  Tool.make("preview_open", {
    description:
      "Open a collaborative tab. Parallel subagents: reuseExistingTab=false + own tabId; other sessions' tabs are read-only. For standalone charts use html_preview then html_render when available.",
    parameters: PreviewAutomationOpenInput,
    success: PreviewTabAnswer,
    failure: PreviewToolFailure,
    dependencies,
  })
    .annotate(Tool.Title, "Open browser preview")
    .annotate(Tool.Destructive, false),
);

const PreviewDialogTool = browserTool(
  Tool.make("preview_dialog", {
    description:
      "Accept or dismiss a browser dialog from preview_status, on your own or an unclaimed tab.",
    parameters: PreviewAutomationDialogInput,
    success: PreviewTabAnswer,
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Resolve browser dialog"),
);

const PreviewNavigateTool = safeBrowserTool(
  Tool.make("preview_navigate", {
    description:
      "Navigate a tab. Pass exactly one of url for a website or target like {kind:'environment-port',port:5173} for a dev server.",
    parameters: PreviewAutomationNavigateInput,
    success: PreviewTabAnswer,
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Navigate browser preview"),
);

const PreviewResizeTool = safeBrowserTool(
  Tool.make("preview_resize", {
    description:
      "Resize a tab with {mode:'fill'}, {mode:'freeform',width:1024,height:768}, or {mode:'preset',preset:'iphone-12-pro',orientation:'portrait'}. Changes layout with the desktop user agent.",
    parameters: PreviewAutomationResizeInput,
    success: PreviewResizeAnswer,
    failure: PreviewToolFailure,
    dependencies,
  })
    .annotate(Tool.Title, "Resize browser viewport")
    .annotate(Tool.Idempotent, true),
);

const PreviewSetAppearanceTool = safeBrowserTool(
  Tool.make("preview_set_appearance", {
    description: "Set a tab's prefers-color-scheme to light or dark. system clears the override.",
    parameters: PreviewAutomationSetColorSchemeInput,
    success: PreviewDoneAnswer,
    failure: PreviewToolFailure,
    dependencies,
  })
    .annotate(Tool.Title, "Set preview appearance")
    .annotate(Tool.Idempotent, true),
);

// Not read-only: save=true writes the screenshot to disk.
export const PreviewSnapshotTool = safeBrowserTool(
  Tool.make("preview_snapshot", {
    description:
      "Inspect a semantic tree. Use locator='aria-ref=<ref>' (frames included); since=snapshotId returns new lines after `@line -removed` (zero-based, in that tree; expired gives full tree). Refresh after nav/takeover; embed screenshotPath as ![alt](path).",
    parameters: Schema.Struct({
      ...PreviewAutomationTabTargetInput.fields,
      ...PreviewObservationOptions.fields,
      includeImage: Schema.optional(
        Schema.Boolean.annotate({
          description: "Include a PNG in the response only for visual inspection. Default false.",
        }),
      ),
      save: Schema.optional(
        Schema.Boolean.annotate({
          description:
            "Save a PNG and return its absolute screenshotPath; unless includeImage=true, return only url and screenshotPath. Default false.",
        }),
      ),
    }),
    success: PreviewAutomationSnapshot,
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Inspect browser page"),
);

const PreviewActTool = browserTool(
  Tool.make("preview_act", {
    description:
      "Act by locator='aria-ref=<ref>' or x/y. Use click (button, clickCount 1-3), type (clear=true replaces), select (native values, click custom options), drag (source/target), upload (paths or [] to cancel), press (key/modifiers), scroll (deltaY/deltaX, +down/right). See page for changes to prior snapshot.",
    parameters: PreviewAutomationActInput,
    success: Schema.Union([
      Schema.Struct({ ...PreviewAutomationSelectResult.fields, ...actFields }),
      PreviewActResult,
    ]),
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Act in preview page"),
);

/**
 * MCP `structuredContent` must be a JSON object, and Claude Code rejects the
 * whole result when it is not. Wrapping keeps arrays, strings, numbers, and
 * null valid instead of failing only for non-object expressions.
 */
export const PreviewEvaluateResult = Schema.Struct({
  ...pageUrlFields,
  value: Schema.Unknown.annotate({
    description: "The JSON-serializable value the expression produced, or null.",
  }),
}).annotate({ description: "The evaluated expression result." });

const PreviewEvaluateTool = browserTool(
  Tool.make("preview_evaluate", {
    description:
      "Run JavaScript on your own or unclaimed tab. May change the page. Returns {value} (JSON up to 64 KB). Use preview_act press for real keys and preview_snapshot on a user-driven tab.",
    parameters: PreviewAutomationEvaluateInput,
    success: PreviewEvaluateResult,
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Evaluate JavaScript in preview"),
);

const PreviewWaitForTool = readonlyBrowserTool(
  Tool.make("preview_wait_for", {
    description:
      "Wait until tabId or your current tab matches every supplied locator, selector, text and URL check.",
    parameters: PreviewAutomationWaitForInput,
    success: PreviewDoneAnswer,
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Wait for preview page condition"),
);

const PreviewRecordingStartTool = safeBrowserTool(
  Tool.make("preview_recording_start", {
    description: "Start recording tabId or the current tab.",
    parameters: PreviewAutomationTabTargetInput,
    success: Schema.Struct({ ...PreviewAutomationRecordingStatus.fields, ...pageUrlFields }),
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Start browser recording"),
);

const PreviewRecordingStopTool = safeBrowserTool(
  Tool.make("preview_recording_stop", {
    description: "Stop recording a tab, save it locally (up to 50 MiB) and return its path.",
    parameters: PreviewAutomationTabTargetInput,
    success: Schema.Struct({ ...PreviewAutomationRecordingArtifact.fields, ...pageUrlFields }),
    failure: PreviewToolFailure,
    dependencies: [...dependencies, FileSystem.FileSystem, ServerConfig.ServerConfig],
  }).annotate(Tool.Title, "Stop browser recording"),
);

export const PreviewToolkit = Toolkit.make(
  QaSandboxTool,
  PreviewDialogTool,
  PreviewStatusTool,
  PreviewOpenTool,
  PreviewNavigateTool,
  PreviewResizeTool,
  PreviewSetAppearanceTool,
  PreviewSnapshotTool,
  PreviewActTool,
  PreviewEvaluateTool,
  PreviewWaitForTool,
  PreviewRecordingStartTool,
  PreviewRecordingStopTool,
);

export const PreviewStandardToolkit = Toolkit.make(
  QaSandboxTool,
  PreviewDialogTool,
  PreviewStatusTool,
  PreviewOpenTool,
  PreviewNavigateTool,
  PreviewResizeTool,
  PreviewSetAppearanceTool,
  PreviewActTool,
  PreviewEvaluateTool,
  PreviewWaitForTool,
  PreviewRecordingStartTool,
  PreviewRecordingStopTool,
);

export const PreviewSnapshotToolkit = Toolkit.make(PreviewSnapshotTool);
