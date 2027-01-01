import { AGENT_EFFORT_GUIDANCE } from "./agentEffort.ts";
import { routerActive } from "@t3tools/provider-core/server/orchestrationInstructions";
import { readT3McpDispatch, T3_MCP_DISPATCH_TOOL } from "@t3tools/shared/t3McpToolPresentation";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- The dispatcher only re-enters visible tools; their own McpToolAccess checks still run.
import { McpSchema, McpServer } from "effect/ai";

import * as ChatControls from "../sessionBoxes/chatControls.ts";
import {
  agentToolListForScope,
  toolPurposes,
  unsupportedHostToolMessage,
  type ToolsCatalogTransform,
  withAutoTarget,
  withoutGrades,
  withTeamBoardHandOffs,
} from "./AgentToolCatalog.ts";
import { currentAgentToolPolicyState } from "./AgentToolPolicy.ts";
import * as TeamBoard from "../teamBoard/TeamBoard.ts";
import * as ThreadLinkFiles from "../orchestration-v2/ThreadLinkFiles.ts";
import { TEAM_BOARD_TOOL } from "../teamBoard/model.ts";
import { withCompactAgentCatalog } from "./EagerAgentToolCatalog.ts";
import { refreshesLinkFilesCatalog as refreshesToolList } from "./LinkFilesCatalog.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { isProgramArgument } from "./repairToolInput.ts";

// Includes every identifiable Muse call in the sample and 57% of the broader
// T3 calls. The small search and preview schemas keep the full fixture below 10 KB.
const eagerTools = new Set([
  TEAM_BOARD_TOOL,
  "delegate_task",
  "task_status",
  "t3_thread_read",
  "monitor_start",
  "search_x",
  "preview_evaluate",
  "preview_snapshot",
]);

const purposes: Readonly<Record<string, string>> = {
  ...toolPurposes,
  delegate_task: "Start an owned subagent. " + AGENT_EFFORT_GUIDANCE,
  orchestrator_capabilities: "Find models and accounts. " + AGENT_EFFORT_GUIDANCE,
  t3_thread_update: "Edit metadata or next-turn model and level, manage your queued messages",
};

// Low lists every tool behind t3_tool. Keep the original index hints and
// advertise the added operations. The lookup returns their full schemas, and
// its compact descriptions carry the effort rule this index leaves out.
const lowPurposes: typeof purposes = toolPurposes;

const argumentsSchema = Schema.Struct({
  name: Schema.String,
  // Some models send the input as JSON text; the tool it reaches repairs its own fields.
  input: Schema.optionalKey(
    Schema.Union([Schema.JsonObject, Schema.fromJsonString(Schema.JsonObject)]),
  ),
});
const decodeArguments = Schema.decodeUnknownOption(argumentsSchema);
const encodeLookup = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const dispatcher = new McpSchema.Tool({
  name: T3_MCP_DISPATCH_TOOL,
  description: "Run a tool below with input ({} for no args). Omit input for its schema.",
  inputSchema: {
    type: "object",
    properties: { name: { type: "string" }, input: { type: "object", additionalProperties: true } },
    required: ["name"],
    additionalProperties: false,
  },
});

const makeDeferMcpCatalog =
  (keepEager: ReadonlySet<string>, indexHints = purposes): ToolsCatalogTransform =>
  (tools) => {
    const eager = [];
    const index: string[] = [];
    for (const tool of tools) {
      if (
        typeof tool !== "object" ||
        tool === null ||
        !("name" in tool) ||
        typeof tool.name !== "string"
      )
        continue;
      if (tool.name === T3_MCP_DISPATCH_TOOL) continue;
      if (keepEager.has(tool.name)) {
        const annotations: { readonly title?: unknown } =
          "annotations" in tool && typeof tool.annotations === "object" && tool.annotations !== null
            ? tool.annotations
            : {};
        const { title: _title, ...hints } = annotations;
        // Preserve the input and permission hints. Calls still return structured results.
        eager.push({
          name: tool.name,
          description: "description" in tool ? tool.description : undefined,
          inputSchema: "inputSchema" in tool ? tool.inputSchema : undefined,
          annotations: hints,
        });
        continue;
      }
      const sentence =
        "description" in tool && typeof tool.description === "string"
          ? (tool.description.split(/(?<=[.!?])\s|\n/u, 1)[0] ?? "")
          : "";
      index.push(`${tool.name}: ${indexHints[tool.name] ?? sentence}`);
    }
    return index.length === 0
      ? eager
      : [
          ...eager,
          { ...dispatcher, description: `${dispatcher.description}\n${index.join("\n")}` },
        ];
  };

/** Index only the tools visible to this caller. Direct definitions retain their inputs. */
export const deferMcpCatalog: ToolsCatalogTransform = makeDeferMcpCatalog(eagerTools);

/** Settings > Agents Token use = Low: defer every SSHCode tool behind `t3_tool` until needed. */
export const deferMcpCatalogLow: ToolsCatalogTransform = makeDeferMcpCatalog(
  new Set(),
  lowPurposes,
);

const eagerToolsWithCards = new Set([...eagerTools, "show_card"]);
const onlyCards = new Set(["show_card"]);
const onlyBoard = new Set([TEAM_BOARD_TOOL]);
const cardsAndBoard = new Set(["show_card", TEAM_BOARD_TOOL]);

/**
 * Low defers the ordinary catalog. Eager cards and a live team board retain
 * their direct definitions when available to this caller.
 */
export const deferMcpCatalogFor = (options: {
  readonly low: boolean;
  readonly eagerCards: boolean;
  readonly eagerTeamBoard?: boolean;
}): ToolsCatalogTransform => {
  if (!options.low)
    return options.eagerCards ? makeDeferMcpCatalog(eagerToolsWithCards) : deferMcpCatalog;
  if (options.eagerTeamBoard)
    return makeDeferMcpCatalog(options.eagerCards ? cardsAndBoard : onlyBoard, lowPurposes);
  return options.eagerCards ? makeDeferMcpCatalog(onlyCards, lowPurposes) : deferMcpCatalogLow;
};

const errorResult = (text: string) =>
  new McpSchema.CallToolResult({ isError: true, content: [{ type: "text", text }] });

/** Re-enter the ordinary MCP tool handler with the authenticated caller. */
export const layerDeferredMcpDispatcher = Layer.effectDiscard(
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    // oxlint-disable-next-line t3code/no-raw-mcp-registration -- This meta-tool performs no action itself; dispatch reaches only visible tools through their checked handlers.
    yield* server.addTool({
      tool: dispatcher,
      annotations: Context.empty(),
      handle: (payload: unknown) =>
        Effect.withFiber((fiber) =>
          Effect.gen(function* () {
            // A retry key beside input would be discarded before reaching the tool.
            if (
              Predicate.isObject(payload) &&
              payload.input != null &&
              Object.keys(payload).some(
                (key) =>
                  key !== "name" && key !== "input" && key !== "_meta" && !isProgramArgument(key),
              )
            )
              return errorResult("Put all tool arguments inside input.");
            const args = decodeArguments(readT3McpDispatch(payload));
            if (Option.isNone(args))
              return errorResult("Provide a tool name and optional input object.");
            const { name, input } = args.value;
            const scope = Context.getOrUndefined(
              fiber.context,
              McpInvocationContext.McpInvocationContext,
            );
            const settings = yield* currentAgentToolPolicyState;
            const unsupported = unsupportedHostToolMessage(name, settings.hostPlatform);
            if (unsupported) return errorResult(unsupported);
            const chatControls = Context.getOrUndefined(
              fiber.context,
              ChatControls.ChatControls,
            ) ?? { subagentsEnabled: () => true };
            const entry = server.tools.find(({ tool }) => tool.name === name);
            const board = Context.getOrUndefined(fiber.context, TeamBoard.TeamBoard);
            const files = Context.getOrUndefined(fiber.context, ThreadLinkFiles.ThreadLinkFiles);
            const catalog = agentToolListForScope(
              settings,
              scope,
              chatControls,
              board?.toolListed,
              files?.toolListed,
            );
            if (!settings.available) return errorResult("Tools are unavailable right now.");
            if (!entry || !catalog.visible(name))
              return errorResult("Tool is unavailable. Use a name from the catalog.");
            // Raising Token use lists the tools directly again. A program that never re-reads its
            // tool list has only this one until its next start, so it keeps working there.
            const instanceId = scope?.thread?.providerInstanceId;
            if (
              settings.agentBehavior.tokens !== "low" &&
              !catalog.deferred &&
              (instanceId === undefined ||
                refreshesToolList(settings.providerInstances, instanceId))
            )
              return errorResult(`Your tools are listed directly now: call ${name} itself.`);
            const client = Context.getOrUndefined(fiber.context, McpSchema.McpServerClient);
            const enabledWhen = Context.getOrUndefined(entry.annotations, McpSchema.EnabledWhen);
            if (!client || (enabledWhen && !enabledWhen(client.initializePayload)))
              return errorResult("Tool is unavailable. Use a name from the catalog.");
            if (input !== undefined)
              return yield* server
                .callTool({ name, arguments: input })
                .pipe(Effect.provideService(McpSchema.McpServerClient, client));
            const compact = withCompactAgentCatalog({ ...entry.tool });
            const tool = withAutoTarget(routerActive())(
              withTeamBoardHandOffs(settings.teamBoardHandOffs)(
                settings.grading ? compact : withoutGrades(compact),
              ),
            );
            return new McpSchema.CallToolResult({
              content: [
                {
                  type: "text",
                  text: encodeLookup({
                    name: tool.name,
                    description: tool.description,
                    inputSchema: tool.inputSchema,
                  }),
                },
              ],
            });
          }),
        ),
    });
  }),
);
