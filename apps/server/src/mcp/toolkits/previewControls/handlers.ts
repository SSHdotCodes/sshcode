import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Preview from "../../../preview/Manager.ts";
import { isOwnRestrictedServerTab } from "../../../preview/ServerBrowser.ts";
import { requireThreadMcpCapability } from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  type Caller,
  callerThreadAccess,
  callerThreadAccessById,
  unavailable,
} from "../../threadAccess.ts";
import { PreviewControlsToolkit } from "./tools.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";

const access = (caller?: Caller) =>
  Effect.gen(function* () {
    // The preview capability already reflects the calling project's access setting.
    const scope = yield* requireThreadMcpCapability("preview");
    const callerAccess =
      caller !== undefined
        ? yield* callerThreadAccess(caller.threads, caller.caller)
        : yield* callerThreadAccessById(
            yield* ThreadManagementService.ThreadManagementService,
            scope.thread.threadId,
          );
    return {
      scope,
      callerAccess,
      agentSessionId: PreviewAutomationBroker.previewAgentSessionId(scope),
      manager: yield* Preview.PreviewManager,
    };
  });

export const layer = McpToolAccess.toLayer(PreviewControlsToolkit, {
  t3_preview_list: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const { scope, callerAccess, agentSessionId, manager } = yield* access();
      const result = yield* manager.list({ threadId: scope.thread.threadId });
      const sessions = callerAccess.restricted
        ? result.sessions.filter((session) => isOwnRestrictedServerTab(session, agentSessionId))
        : result.sessions;
      const start = input.cursor ?? 0;
      const end = start + (input.limit ?? 20);
      return {
        ...result,
        sessions: sessions.slice(start, end),
        nextCursor: end < sessions.length ? end : null,
      };
    }),
  ),
  t3_preview_close: McpToolAccess.actsAsCaller((input, caller) =>
    Effect.gen(function* () {
      const { scope, callerAccess, agentSessionId, manager } = yield* access(caller);
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      const target = sessions.find((session) => session.tabId === input.tabId);
      if (callerAccess.restricted) {
        if (target === undefined || !isOwnRestrictedServerTab(target, agentSessionId)) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "A linked chat can only close browser tabs it opened itself.",
          });
        }
        const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
        yield* broker
          .invoke({
            scope,
            operation: "close",
            input: {},
            tabId: input.tabId,
            restrictedCaller: true,
          })
          .pipe(Effect.mapError(unavailable));
        return {};
      }
      if (target?.runtime === "server") {
        const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
        yield* broker
          .invoke({ scope, operation: "close", input: {}, tabId: input.tabId })
          .pipe(Effect.mapError(unavailable));
        return {};
      }
      yield* manager
        .close({ threadId: scope.thread.threadId, tabId: input.tabId })
        .pipe(Effect.mapError(unavailable));
      return {};
    }),
  ),
});
