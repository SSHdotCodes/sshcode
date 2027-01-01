import * as MonitorMcpService from "../../MonitorMcpService.ts";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- one id for a link send without a clientRequestId.
import * as NodeCrypto from "node:crypto";
import {
  type ApiKeyConnection,
  ApiKeyError,
  type ApiKeyMetadata,
  type ApiKeyProposal,
  type ProjectKeyAccess,
  type CommandId,
  assignedProjectKey,
  isModalPart,
  projectProviders,
  requestedKeyProvider,
  suggestedKeyProvider,
  type ThreadMetadataMcpUpdateInput,
  MessageId,
  NodeId,
  OrchestratorMcpFailure,
  type OrchestratorMcpScheduledTask,
  type OrchestratorMcpDelegateTaskResult,
  type OrchestratorMcpThreadSendInput,
  type OrchestratorMcpThreadSendResult,
  ThreadId,
} from "@t3tools/contracts";
import { routerActive } from "@t3tools/provider-core/server/orchestrationInstructions";
import * as RemoteLinkService from "../../../orchestration-v2/RemoteLinkService.ts";
import {
  formatLinkFileResult,
  formatLocalLinkFolderPointer,
  linkFileErrorMessage,
  validateLinkFilesInput,
} from "../../../link/LinkFiles.ts";
import {
  LINK_PEER_REPLY_NOTICE,
  LINK_PEER_RESTART_DENIED,
  LINK_PEER_TEXT_ONLY,
  LINK_SUBAGENT_DENIED,
  linkById,
  linksOf,
  remoteLinkAddress,
  remoteLinkIdOf,
  remoteLinkNamed,
} from "../../../orchestration-v2/ThreadLinks.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import { hasLocalThreadAncestry } from "../../threadAccess.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { MergeTaskToolkit, OrchestratorToolkit } from "./tools.ts";
import * as ApiKeyStore from "../../../secrets/ApiKeyStore.ts";
import { commandDenied } from "../../../secrets/ChatKeyScope.ts";
import type { ProjectCaller } from "../../../secrets/ProjectCommands.ts";
import {
  completeConnection,
  connectCard,
  connectedLaunch,
  proposeFor,
} from "../../../secrets/ConnectRequest.ts";
import { choiceUnderName, inScope } from "../../../secrets/ProjectAccess.ts";
import {
  lacksOnlyProvider,
  projectChoice,
  projectListing,
  projectTarget,
} from "../../../secrets/ProjectKeys.ts";
import { safeForOneUse } from "../../../secrets/ApiKeyLedger.ts";
import { quoteCommand } from "../../../secrets/ToolDestination.ts";
import { requireThreadScope } from "../../McpInvocationContext.ts";
import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";
import * as Clock from "effect/Clock";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";

import {
  agentCapabilities,
  agentScheduledTask,
  agentTask,
  agentThreadInterrupt,
  agentThreadList,
  agentThreadRead,
  agentThreadWait,
  agentThreadSend,
  agentUsageLimits,
} from "../../agentAnswers.ts";
import { compactDelegateTaskResult } from "../../delegateTaskDetails.ts";
import { assertFullAccess, readCaller, callerThreadAccess } from "../../threadAccess.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import * as MergeTaskMcpService from "../../MergeTaskMcpService.ts";
import { requestAgentQueueWithTarget } from "../../requestAgentQueue.ts";
import * as ThreadMetadataMcpService from "../../ThreadMetadataMcpService.ts";
import { offerOverviewAction } from "../../../overview/OverviewActions.ts";
import * as TeamBoard from "../../../teamBoard/TeamBoard.ts";
import { TEAM_BOARD_TOOL } from "../../../teamBoard/model.ts";

/**
 * `t3_thread_send link:<uuid>`: text to a linked chat on another computer. The access check has
 * already confirmed the caller is the chat holding that link.
 */
const sendToRemoteLink = (
  scope: McpInvocationContext.McpInvocationScope,
  linkId: CommandId,
  input: Omit<OrchestratorMcpThreadSendInput, "grades">,
) =>
  Effect.gen(function* () {
    const fail = (code: OrchestratorMcpFailure["code"], message: string) =>
      Effect.fail(new OrchestratorMcpFailure({ code, message }));
    if (input.attachmentPaths?.length) return yield* fail("capability_denied", LINK_PEER_TEXT_ONLY);
    if (input.mode === "restart") return yield* fail("capability_denied", LINK_PEER_RESTART_DENIED);
    const threadScope = (yield* requireThreadScope(scope, "Sending to a linked chat")).thread;
    const remote = yield* Effect.serviceOption(RemoteLinkService.RemoteLinkService);
    if (Option.isNone(remote))
      return yield* fail("thread_not_sendable", RemoteLinkService.unavailable.message);
    const key = `${scope.requestNamespace}:${input.clientRequestId ?? NodeCrypto.randomUUID()}`;
    const sent = yield* remote.value
      .send({ threadId: threadScope.threadId, linkId, text: input.message, key })
      .pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({
              code: "thread_not_sendable",
              message: error.message,
            }),
        ),
      );
    return {
      threadId: ThreadId.make(remoteLinkAddress(linkId)),
      messageId: MessageId.make(`link-out:${sent.frameId}`),
      status: null,
      delivery: "queued",
      notice:
        sent.delivery === "sent"
          ? LINK_PEER_REPLY_NOTICE
          : sent.offline
            ? `The other computer is offline; it gets this when back. ${LINK_PEER_REPLY_NOTICE}`
            : `It goes out by itself once the other computer takes it. ${LINK_PEER_REPLY_NOTICE}`,
    } satisfies OrchestratorMcpThreadSendResult;
  });

const privateKeyCaller = (scope: McpInvocationContext.McpInvocationScope) =>
  Effect.gen(function* () {
    const denied = () =>
      new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          "Use a private chat on this computer to request or use credentials. A local lead can do this for a remote task.",
      });
    if (scope.arrivedThroughProxy || scope.client || !scope.thread) return yield* denied();
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const shell = yield* threads.getThreadShell(scope.thread.threadId).pipe(Effect.option);
    if (
      Option.isNone(shell) ||
      shell.value === null ||
      !(yield* hasLocalThreadAncestry(threads, shell.value)) ||
      (yield* callerThreadAccess(threads, shell.value)).restricted
    )
      return yield* denied();
    return {
      ...scope.thread,
      projectId: shell.value.projectId,
      subagent: shell.value.lineage.relationshipToParent === "subagent",
    };
  });

// A paired child may use an inherited grant. It cannot create a new
// approval or request arbitrary secrets on behalf of a remote parent.
const commandCaller = (scope: McpInvocationContext.McpInvocationScope) =>
  Effect.gen(function* () {
    if (scope.arrivedThroughProxy || scope.client || !scope.thread) return yield* commandDenied();
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    if (!service.keyCaller) return yield* commandDenied();
    return yield* service.keyCaller(scope);
  });

const isApiKeyError = Schema.is(ApiKeyError);

/** An agent sees only an error's fields, and an ApiKeyError keeps its next step in none of them. */
const explainKeyError = <A, E, R>(effect: Effect.Effect<A, E | ApiKeyError, R>) =>
  effect.pipe(
    Effect.catchIf(isApiKeyError, (error) =>
      Effect.fail(new OrchestratorMcpFailure({ code: "invalid_request", message: error.message })),
    ),
  );

/** Asking again for a saved key opens no card, so a key its provider refuses needs this way out. */
const REFUSED_SAVED_KEY =
  "If the provider refuses it, ask the user to replace it in Settings › Providers.";

const askAccess = (
  scope: McpInvocationContext.McpInvocationScope,
  caller: ProjectCaller,
  access: ProjectKeyAccess,
) =>
  Effect.gen(function* () {
    if (caller.peerGrants) return yield* commandDenied();
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    // Compared with true: a store a test stands in answers every other field with a function.
    const alone = (yield* ApiKeyStore.ApiKeyStore).alone === true;
    const otherRoot =
      access.repo && caller.peerRoot ? yield* Effect.promise(caller.peerRoot) : undefined;
    const result = yield* service.requestSecret(scope, {
      label: "Key access · " + access.keys.map((k) => k.title).join(", "),
      reason: "Use saved keys in commands.",
      apiKey: {
        name: access.keys[0]!.name,
        ...(alone ? { alone } : {}),
        access:
          otherRoot && access.repo ? { ...access, repo: { ...access.repo, otherRoot } } : access,
        // The card says that commands of this chat get the key itself too.
        itself: true,
      },
    });
    if (result.status !== "asked")
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "The access card could not be opened.",
      });
    return {
      ...result,
      // A subagent's card closes when its task finishes, and an approval in a
      // lead's chat already covers that lead's subagents.
      note: caller.ancestors?.length
        ? "The owner has the access card. It closes if this task finishes before they answer. Keep working on what you can; their reply arrives as a message. If you finish first, tell your lead which keys you need: an approval in its chat also covers its subagents."
        : "The owner has the access card. Wait for their reply before preparing this command again.",
    };
  });

/** Asks the owner, in this chat, to give a key to exactly one program or address. */
const askToConnect = (
  scope: McpInvocationContext.McpInvocationScope,
  key: ApiKeyMetadata,
  proposal: ApiKeyProposal,
  subagent: boolean,
) =>
  Effect.gen(function* () {
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    const alone = (yield* ApiKeyStore.ApiKeyStore).alone === true;
    const card = connectCard(key, proposal, yield* Clock.currentTimeMillis, alone);
    const { status } = yield* service.requestSecret(scope, card);
    if (status !== "asked")
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "The card could not be opened.",
      });
    return {
      status,
      note: `The owner is asked on a card here: "${card.label}" Keep working on what you can; the answer arrives as a message${proposal.connection.kind === "api" ? "" : ", with the command to run"}.${subagent ? " The card closes if this task ends first." : ""}`,
    };
  });

/** The one-use command for keys this chat may use. `direct` keys reach it as themselves. */
const approvedCommand = Effect.fn("ApiKeys.approvedCommand")(function* (
  store: ApiKeyStore.ApiKeyStore["Service"],
  { ticket, direct }: { readonly ticket: string; readonly direct: readonly string[] },
  command = "<command> [args...]",
) {
  const cli = (yield* store.secretRunCommand).replace(/ run$/, " project");
  const note = direct.length
    ? `Works with any command in this chat, on this computer, once per call. It gets ${direct.join(", ")}.`
    : "Run once on this computer. SDK variables are set for this command.";
  return { command: `${cli} --ticket '${ticket}' -- ${command}  # ${note}` };
});

/**
 * What the owner allowed in this chat covers every command here, so a proposal for one needs no
 * second answer. A command reads the key from its environment: it gets the key itself where the
 * owner's yes in this chat said so. Undefined when the proposal has to be reviewed.
 */
const allowedInChat = Effect.fn("ApiKeys.allowedInChat")(function* (
  scope: McpInvocationContext.McpInvocationScope,
  store: ApiKeyStore.ApiKeyStore["Service"],
  name: string,
  {
    kind,
    device,
    delivery,
    variable,
    target,
  }: Pick<ApiKeyConnection, "kind" | "device" | "delivery" | "variable" | "target">,
  args: readonly string[],
) {
  const commands = store.projectCommands;
  if (!commands || device !== commands.machine || (kind !== "command" && kind !== "api")) return;
  const caller = yield* commandCaller(scope).pipe(Effect.option);
  if (Option.isNone(caller)) return;
  const allowed = yield* commands
    .request(caller.value, [name], true, kind === "command")
    .pipe(Effect.option);
  if (Option.isNone(allowed)) return;
  const { access, ticket, direct } = allowed.value;
  if (access) {
    const [key] = access.keys;
    if (kind === "api" || !key) return;
    // A key that all chats share and SSHCode keeps behind an address is asked for on the
    // program's card. A key without an address, and the chat's own, on the chat's access card.
    const own = (yield* store.list(caller.value.thread)).some(
      (row) => row.id === key.id && row.scope === "chat",
    );
    if (key.endpoint !== null && !own) return;
    const { status, note } = yield* askAccess(scope, caller.value, access);
    return { status, note };
  }
  if (!ticket || !direct?.length) return;
  // The command gets the key under its own name. SSHCode writes no line that also puts it into a
  // setting of the shell or loader, whatever variable the proposal names.
  if (kind === "api" || delivery !== "env" || !safeForOneUse(variable))
    return yield* approvedCommand(store, { ticket, direct });
  const program = quoteCommand([target, ...args]);
  return yield* approvedCommand(
    store,
    { ticket, direct },
    direct.includes(variable)
      ? program
      : `sh -c '${variable}="$${direct[0]}" exec "$@"' sh ${program}`,
  );
});

const withBoardCompletion = (
  scope: McpInvocationContext.McpInvocationScope,
  result: OrchestratorMcpDelegateTaskResult,
) =>
  Effect.gen(function* () {
    if (scope.thread === undefined || result.summary === undefined) return result;
    const board = Option.getOrUndefined(yield* Effect.serviceOption(TeamBoard.TeamBoard));
    const note = board?.completion(scope.thread.threadId, NodeId.make(result.taskId));
    return note
      ? { ...result, notice: result.notice ? `${result.notice}\n${note}` : note }
      : result;
  });

const scheduleAnswer = (
  { thread }: McpInvocationContext.McpInvocationScope,
  task: OrchestratorMcpScheduledTask,
) => (thread === undefined ? task : agentScheduledTask(task, thread.threadId));

const updateThread = (input: ThreadMetadataMcpUpdateInput) =>
  Effect.gen(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    if (
      input.action === "list_queued" ||
      input.action === "cancel_queued" ||
      input.action === "steer_queued"
    ) {
      const ref = input.threadId ?? scope.thread?.threadId;
      if (ref === undefined)
        return yield* new OrchestratorMcpFailure({
          code: "target_required",
          message: "Pass the threadId of the receiving chat.",
        });
      const { threadId: target, result: queue } = yield* requestAgentQueueWithTarget({
        threadId: ref,
        action:
          input.action === "list_queued"
            ? "list"
            : input.action === "cancel_queued"
              ? "cancel"
              : "promote_to_steer",
        ...(input.runId === undefined ? {} : { queuedRunId: input.runId }),
        ...(input.clientRequestId === undefined ? {} : { clientRequestId: input.clientRequestId }),
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
      });
      if (input.action === "list_queued" && "items" in queue)
        return { action: input.action, threadId: target, ...queue };
      if (input.action !== "list_queued" && input.runId !== undefined && "sequence" in queue)
        return {
          action: input.action,
          threadId: target,
          runId: input.runId,
          sequence: queue.sequence,
        };
      return yield* new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "Unexpected queue response.",
      });
    }
    const service = yield* ThreadMetadataMcpService.ThreadMetadataMcpService;
    return yield* service.update(scope, input);
  });

const handlers = {
  overview_offer_action: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const offer = yield* offerOverviewAction(
        scope.capabilities.has("orchestration") ? scope.thread?.threadId : undefined,
        input,
      ).pipe(Effect.mapError(({ code, message }) => new OrchestratorMcpFailure({ code, message })));
      return { offer };
    }),
  ),
  team_board: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const caller = yield* requireThreadScope(scope, TEAM_BOARD_TOOL);
      if (!scope.capabilities.has("orchestration"))
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "This credential cannot control threads.",
        });
      const board = yield* Effect.serviceOption(TeamBoard.TeamBoard);
      if (Option.isNone(board))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Team board is unavailable.",
        });
      return yield* board.value
        .access(caller.thread.threadId, input, caller.acknowledgeBoardRead)
        .pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorMcpFailure({ code: "invalid_request", message: cause.message }),
          ),
        );
    }),
  ),
  monitor_start: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* MonitorMcpService.MonitorMcpService;
      return yield* service.start(scope, input);
    }),
  ),
  monitor_stop: McpToolAccess.actsAsCaller(({ monitorId }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* MonitorMcpService.MonitorMcpService;
      return yield* service.stop(scope, monitorId);
    }),
  ),
  monitor_list: McpToolAccess.actsAsCaller(({ includeOutput }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* MonitorMcpService.MonitorMcpService;
      return yield* service.list(scope, includeOutput === true);
    }),
  ),
  orchestrator_capabilities: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const result = yield* service.capabilities(scope, input);
      return scope.thread === undefined || input.includeOptions === true
        ? result
        : agentCapabilities(result);
    }),
  ),
  usage_limits: McpToolAccess.reads(({ includeDetails, ...input }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const result = yield* service.usageLimits(scope, input);
      return scope.thread === undefined || includeDetails === true
        ? result
        : agentUsageLimits(result);
    }),
  ),
  delegate_task: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const { started, feedback } = yield* OrchestratorMcpService.delegateAsLead(
        service,
        scope,
        input,
        routerActive(),
      );
      const result = agentTask(
        yield* withBoardCompletion(scope, compactDelegateTaskResult(started)),
      );
      return feedback?.skipped.length ? { ...result, grades: feedback } : result;
    }),
  ),
  council: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.council(scope, input);
    }),
  ),
  task_status: McpToolAccess.actsAsCaller(
    ({ taskId, team: asked, grades, summaryOffset, waitForChangeMs }) =>
      Effect.gen(function* () {
        // Naming nothing asks about every child.
        const team =
          asked ??
          (taskId === undefined && summaryOffset === undefined && waitForChangeMs === undefined);
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const invalid = (message: string) =>
          Effect.fail(new OrchestratorMcpFailure({ code: "invalid_request", message }));
        if (team !== undefined && team !== false) {
          // A team page is a snapshot: no report text and no wait.
          if (taskId !== undefined || summaryOffset !== undefined || waitForChangeMs !== undefined)
            return yield* invalid(
              "team lists every direct child; omit taskId, summaryOffset and waitForChangeMs.",
            );
          const feedback = yield* service.gradeTasks(scope, grades);
          const page = yield* service.taskTeamStatus(scope, team === true ? 0 : team);
          return feedback.skipped.length ? { ...page, grades: feedback } : page;
        }
        if (taskId === undefined)
          return yield* invalid("Pass taskId, or team:true for every child.");
        const feedback = yield* service.gradeTasks(scope, grades);
        const status = compactDelegateTaskResult(
          yield* service.taskStatus(scope, taskId, waitForChangeMs),
          summaryOffset,
        );
        const rated =
          feedback.saved > 0 &&
          !feedback.skipped.some((entry) => entry.taskId === taskId) &&
          Array.isArray(grades) &&
          grades.some(
            (grade: unknown) =>
              grade !== null &&
              typeof grade === "object" &&
              "taskId" in grade &&
              grade.taskId === taskId,
          );
        // A skipped grade is not evidence that the caller read the report. A saved one says so of
        // the graded report, not of what a later turn wrote.
        const {
          summary: _readSummary,
          nextSummaryOffset: _nextSummaryOffset,
          ...withoutResult
        } = status;
        const result =
          rated && (summaryOffset === undefined || status.summary === undefined)
            ? withoutResult
            : status;
        const withNotice = agentTask(
          summaryOffset === undefined ? yield* withBoardCompletion(scope, result) : result,
        );
        return feedback.skipped.length ? { ...withNotice, grades: feedback } : withNotice;
      }),
  ),
  task_cancel: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.cancelTask(scope, input);
    }),
  ),
  t3_workflow_stop: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const { threads } = yield* readCaller();
        return yield* threads.stopWorkflow(input).pipe(
          Effect.as({}),
          Effect.mapError(
            (cause) =>
              new OrchestratorMcpFailure({
                code:
                  cause.reason === "unavailable" || cause.reason === "stop-failed"
                    ? "orchestration_error"
                    : "invalid_request",
                message: cause.message,
              }),
          ),
        );
      }),
  ),
  schedule_task: McpToolAccess.either(
    (input) => input.scheduledTaskId === undefined,
    McpToolAccess.startsThreads(
      () => ({}),
      ({ prompt, schedule, ...input }) =>
        Effect.gen(function* () {
          if (prompt === undefined || schedule === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "A new scheduled task needs `prompt` and `schedule`.",
            });
          }
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return scheduleAnswer(
            scope,
            yield* service.scheduleTask(scope, { ...input, prompt, schedule }),
          );
        }),
    ),
    McpToolAccess.writes(
      ({ scheduledTaskId, projectId, prompt, title, schedule, enabled, bindToCurrentThread }) =>
        Effect.gen(function* () {
          if (scheduledTaskId === undefined) return yield* Effect.die("unreachable");
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const updated = yield* service.updateScheduledTask(scope, {
            scheduledTaskId,
            projectId,
            prompt,
            title,
            schedule,
            enabled,
            bindToCurrentThread,
          });
          return scheduleAnswer(scope, updated);
        }),
    ),
  ),
  scheduled_task_runs: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.listScheduledTaskRuns(scope, input);
    }),
  ),
  webhook_preview: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.previewScheduledTaskWebhook(scope, input);
    }),
  ),
  list_scheduled_tasks: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const { tasks, ...result } = yield* service.listScheduledTasks(scope, input);
      return { ...result, tasks: tasks.map((task) => scheduleAnswer(scope, task)) };
    }),
  ),
  delete_scheduled_task: McpToolAccess.writes((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.deleteScheduledTask(scope, input);
    }),
  ),
  ask_user: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.askUser(scope, input);
    }),
  ),
  request_api_key: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const keyStore = yield* ApiKeyStore.ApiKeyStore;
      // A key works without a provider SSHCode knows, so an unknown one is no reason to refuse.
      const known = projectProviders.some((p) => p.provider === input.provider);
      if (known && input.provider && !requestedKeyProvider(input.name, input.provider))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "This provider does not fit the name. Leave provider out.",
        });
      const provider =
        input.provider === undefined
          ? suggestedKeyProvider(input.name)
          : known
            ? input.provider
            : requestedKeyProvider(input.name, input.name)?.provider;
      const session = keyStore.projectCommands ? yield* commandCaller(scope) : undefined;
      const caller = session ? { threadId: session.thread } : yield* privateKeyCaller(scope);
      const available = yield* keyStore.list(caller.threadId);
      const device = session?.chat.device ?? keyStore.peer?.machine;
      const found =
        projectChoice(available, input.name) ??
        (session && choiceUnderName(available, session, input.name));
      if (isModalPart(input.name) && !found?.projectKey?.pairId)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "Ask the owner to set the Modal pair in Settings › Providers, then call prepare_api_key.",
        });
      // A key saved without a provider has nowhere to go. A card asks the owner to name it.
      const match =
        found && (provider === undefined || projectTarget(found, device)) ? found : undefined;
      const unnamed = found && !match && provider && lacksOnlyProvider(found, provider, device);
      if (session && match && keyStore.projectCommands) {
        const permission = yield* keyStore.projectCommands.request(session, [input.name], false);
        if (permission.access) return yield* askAccess(scope, session, permission.access);
        return {
          status: "api_key_saved" as const,
          note: `Approved. Use prepare_api_key in this chat. ${REFUSED_SAVED_KEY}`,
        };
      }
      if (session?.peerGrants) return yield* commandDenied();
      const projectKey = match && assignedProjectKey(match);
      if (
        match &&
        projectKey &&
        projectTarget(match, keyStore.peer?.machine) &&
        keyStore.canUseProjectKey &&
        (yield* keyStore.canUseProjectKey(input.name, match.id, caller.threadId))
      ) {
        return {
          status: "api_key_saved" as const,
          note: `Project key ready. Use prepare_api_key with ${input.name}. ${REFUSED_SAVED_KEY}`,
        };
      }
      // Rotating older entries preserves their original machine scope. Alone, nothing syncs.
      const paired = keyStore.alone === true ? undefined : keyStore.peer?.machine;
      const syncSupported =
        (paired === "Mac" || paired === "Remote") &&
        (yield* keyStore.list().pipe(
          Effect.map(
            (rows) =>
              !rows.some(
                (row) =>
                  row.scope === "all" &&
                  row.name === input.name &&
                  (row.macManaged || (paired === "Remote" && !row.devices)),
              ),
          ),
          Effect.orElseSucceed(() => false),
        ));
      const result = yield* service.requestSecret(scope, {
        label: input.label,
        reason: input.reason,
        ...(input.clientRequestId === undefined ? {} : { clientRequestId: input.clientRequestId }),
        apiKey: {
          ...(syncSupported ? { syncSupported: true as const } : {}),
          name: input.name,
          ...(provider === undefined ? {} : { provider }),
          ...(unnamed ? { savedId: found.id } : {}),
          ...(input.suggestedScope === undefined ? {} : { suggestedScope: input.suggestedScope }),
          ...(input.suggestedExpiresAt === undefined
            ? {}
            : { suggestedExpiresAt: input.suggestedExpiresAt }),
          // Saving or choosing a key here lets commands of this chat get it, and the card says so
          // beside the provider it names. A key without one reaches every command as itself.
          ...(session && provider !== undefined ? { itself: true as const } : {}),
        },
      });
      // A saved API key card answers api_key_saved; only a plain secret has a handle.
      if (result.status === "saved")
        return yield* Effect.die("An API key request returned a handle.");
      return result;
    }).pipe(explainKeyError),
  ),
  list_api_keys: McpToolAccess.actsAsCaller(() =>
    Effect.gen(function* () {
      const scope = yield* requireThreadScope(
        yield* McpInvocationContext.McpInvocationContext,
        "list_api_keys",
      );
      const store = yield* ApiKeyStore.ApiKeyStore;
      const session = store.projectCommands ? yield* commandCaller(scope) : undefined;
      if (!session) yield* privateKeyCaller(scope);
      const items = yield* store.list(scope.thread.threadId);
      return {
        keys: projectListing(
          session?.peerGrants
            ? items.filter(
                (item) =>
                  item.projectPermissions?.some((p) => inScope(p, session)) ||
                  items.some((k) =>
                    k.projectPermissions?.some(
                      (p) => p.partnerId === item.id && inScope(p, session),
                    ),
                  ),
              )
            : items,
        ),
      };
    }).pipe(explainKeyError),
  ),
  prepare_api_key: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireThreadScope(
        yield* McpInvocationContext.McpInvocationContext,
        "prepare_api_key",
      );
      const names = input.names ?? (input.name === undefined ? undefined : [input.name]);
      if (names === undefined || (input.name !== undefined && input.names !== undefined))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Pass either name (one key) or names (several keys).",
        });
      const store = yield* ApiKeyStore.ApiKeyStore;
      if (input.connect) {
        const { subagent } = yield* privateKeyCaller(scope);
        const key = input.name
          ? projectChoice(
              (yield* store.list()).filter((row) => row.scope === "all"),
              input.name,
            )
          : undefined;
        if (!input.name || input.names || !store.propose)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Connect one key by name.",
          });
        const { args = [], publicOptions, ...given } = input.connect;
        // A computer by itself is the one an agent means, whichever name it picks from the schema.
        const asked = store.alone === true ? { ...given, device: undefined } : given;
        const proposal = completeConnection(asked, args, input.name, store.peer?.machine);
        const allowed = yield* allowedInChat(scope, store, input.name, proposal, args);
        if (allowed) return allowed;
        if (!key) {
          const own = projectChoice(yield* store.list(scope.thread.threadId), input.name);
          if (!own) return yield* new ApiKeyError({ reason: "unavailable" });
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `${input.name} is saved for this chat only. Call prepare_api_key with {"name":"${input.name}"} and run any command here with it.`,
          });
        }
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const connection = yield* proposeFor(
          store.propose,
          service.connectRequests(scope, key.id),
          key,
          { given, proposal, args, publicOptions },
        );
        if (!key.connections?.some((c) => Equal.equals(c, connection))) {
          const forChat = yield* (
            store.projectCommands?.coversChat(scope.thread.threadId, key.id, connection) ??
              Effect.succeed(false)
          );
          return yield* askToConnect(
            scope,
            key,
            {
              connection,
              args,
              ...(publicOptions?.length ? { publicOptions } : {}),
              ...(forChat ? { forChat } : {}),
            },
            subagent,
          );
        }
        // An address is connected for the key. Whether this chat may send there is asked below.
        if (connection.kind !== "api" || connection.device !== store.peer?.machine) {
          const { next } = yield* connectedLaunch(store, key.name, connection, args);
          return { launch: `The owner already connected this. ${next}` };
        }
      }
      if (store.projectCommands) {
        const session = yield* commandCaller(scope);
        const permission = yield* store.projectCommands.request(session, names, true);
        if (permission.access) {
          const { status, note } = yield* askAccess(scope, session, permission.access);
          return { status, note };
        }
        if (!permission.ticket)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "No access for this command.",
          });
        return yield* approvedCommand(store, permission);
      }
      const caller = yield* privateKeyCaller(scope);
      const serverOption = yield* Effect.serviceOption(HttpServer.HttpServer);
      if (Option.isNone(serverOption))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "API key shell access needs a running local server.",
        });
      const server = serverOption.value;
      if (!NetAddress.isInetAddress(server.address))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "API key shell access requires a local TCP server.",
        });
      const host = NetAddress.isUnspecified(server.address.address)
        ? "127.0.0.1"
        : NetAddress.formatIp(server.address.address);
      if (!["127.0.0.1", "::1"].includes(host))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "API key shell access requires the server to listen on loopback or a wildcard address.",
        });
      const endpoint = `http://${host === "::1" ? "[::1]" : host}:${server.address.port}/mcp/api-key`;
      const cli = yield* store.secretRunCommand;
      const projects = yield* Effect.serviceOption(ProjectService.ProjectService);
      const current =
        Option.isSome(projects) && caller.projectId
          ? yield* projects.value
              .getById(caller.projectId)
              .pipe(Effect.orElseSucceed(() => Option.none()))
          : Option.none();
      const project = Option.isSome(current)
        ? { id: caller.projectId, name: current.value.title }
        : undefined;
      const items = yield* store.list(caller.threadId);
      // One single-use ticket per name; a batch never shares or widens a ticket.
      const commands = yield* Effect.forEach(names, (name) =>
        Effect.gen(function* () {
          const item = projectChoice(items, name);
          const ticket = yield* store.prepare(name, scope.thread.threadId, {
            project,
            expectedId: item?.id,
          });
          return {
            name,
            command: `${cli} --endpoint '${endpoint}' --ticket '${ticket}' --env ${name} -- <command> [args...]  # One request to $SSHCODE_API_BASE with the local token in ${name}.`,
          };
        }),
      );
      if (input.names !== undefined) return { commands };
      const first = commands[0]!;
      return { command: first.command };
    }).pipe(explainKeyError),
  ),
  request_secret: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      yield* privateKeyCaller(scope);
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.requestSecret(scope, input);
    }),
  ),
  create_threads: McpToolAccess.writes((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.createThreads(scope, input);
    }),
  ),
  t3_thread_list: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const result = yield* service.listThreads(scope, input);
      return scope.thread === undefined || input.includeDetails === true
        ? result
        : agentThreadList(result);
    }),
  ),
  // Reading a child's finished result also acknowledges its delivery to the
  // reader's own thread. That is bookkeeping on the caller's own subagent, not
  // a change to anything it reads, so this stays a read.
  t3_thread_read: McpToolAccess.reads(({ includeDetails, ...input }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      if (scope.thread === undefined || includeDetails === true)
        return yield* service.readThread(scope, input);
      return agentThreadRead(
        yield* service.readThread(scope, { ...input, runLimit: input.runLimit ?? 0 }),
        input,
        scope.thread.threadId,
      );
    }),
  ),
  t3_thread_update: McpToolAccess.either(
    (input) => input.action === "list_queued",
    McpToolAccess.reads(updateThread),
    McpToolAccess.writesThreads((input) => [input.threadId], updateThread),
  ),
  t3_thread_send: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    ({ grades, ...input }, remoteLinkId) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const feedback = yield* service.gradeTasks(scope, grades);
        const result =
          remoteLinkId === undefined
            ? yield* service.sendToThread(scope, input)
            : yield* sendToRemoteLink(scope, remoteLinkId, input);
        const answer = scope.thread === undefined ? result : agentThreadSend(result);
        return feedback.skipped.length ? { ...answer, grades: feedback } : answer;
      }),
    { linkedPeerSend: true },
  ),
  t3_thread_wait: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const result = yield* service.waitForThread(scope, input);
      return scope.thread === undefined ? result : agentThreadWait(result);
    }),
  ),
  t3_thread_interrupt: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.interruptThread(scope, input);
        return scope.thread === undefined ? result : agentThreadInterrupt(result);
      }),
  ),
  t3_link_files: McpToolAccess.readsLinkedFolder((input, caller) =>
    Effect.gen(function* () {
      const validated = validateLinkFilesInput(input);
      if (!validated.ok) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: validated.message,
        });
      }
      // Writes follow the calling chat's own mode, like its local edits.
      if (validated.request.op === "write") {
        const { interactionMode, runtimeMode } = caller.limits;
        if (interactionMode === "plan" || runtimeMode === "approval-required") {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: `Edits are off in ${interactionMode === "plan" ? "plan" : "read-only"} mode.`,
          });
        }
      }
      const links = linksOf(caller.caller);
      let selected: (typeof links)[number] | undefined;
      if (input.link === undefined) {
        const live = links.filter((link) => link.remote?.state !== "ended");
        if (links.length !== 1 && live.length !== 1) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "This chat has more than one link; pass `link`.",
          });
        }
        selected = live[0] ?? links[0];
      } else {
        const stripped = remoteLinkIdOf(input.link) ?? input.link;
        selected =
          remoteLinkNamed(caller.caller, input.link) ??
          links.find(
            (entry) =>
              entry.id === stripped ||
              (entry.remote === undefined &&
                input.link !== caller.caller.id &&
                entry.memberIds.includes(input.link as ThreadId)),
          );
      }
      if (selected === undefined) {
        if (links.length > 0) {
          const known = links.map((link) =>
            link.remote === undefined ? link.id : remoteLinkAddress(link.id),
          );
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `Unknown link. This chat's: ${known.join(", ")}.`,
          });
        }
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: LINK_SUBAGENT_DENIED,
        });
      }
      // Local link: do not read anything; return the one-line folder pointer.
      if (selected.remote === undefined) {
        if (validated.request.op === "write") {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Use the local folder for edits on this computer.",
          });
        }
        const peerId = selected.memberIds.find((id) => id !== caller.caller.id);
        if (peerId === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "thread_not_found",
            message: "This link has changed.",
          });
        }
        const peer = yield* caller.threads
          .getThreadShell(peerId)
          .pipe(Effect.orElseSucceed(() => null));
        if (peer === null || peer.deletedAt !== null || linkById(peer, selected.id) === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "thread_not_found",
            message: "This link has changed.",
          });
        }
        let folder: string | null = peer.worktreePath;
        if (folder === null) {
          const projects = yield* Effect.serviceOption(ProjectService.ProjectService);
          if (Option.isSome(projects)) {
            const project = yield* projects.value
              .getById(peer.projectId)
              .pipe(Effect.orElseSucceed(() => Option.none()));
            folder = Option.isSome(project) ? project.value.workspaceRoot : null;
          }
        }
        return { text: formatLocalLinkFolderPointer(peer.title, folder) };
      }
      // Remote link: send over L5/L4; never open a second connection.
      const remote = yield* Effect.serviceOption(RemoteLinkService.RemoteLinkService);
      if (Option.isNone(remote)) {
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: RemoteLinkService.unavailable.message,
        });
      }
      const answer = yield* remote.value
        .readFiles({
          threadId: caller.caller.id,
          linkId: selected.id,
          request: validated.request,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                code:
                  error.reason === "encryption-required"
                    ? "capability_denied"
                    : "orchestration_error",
                message: error.message,
              }),
          ),
        );
      if (!answer.response.ok) {
        const errorCode = answer.response.error;
        return yield* new OrchestratorMcpFailure({
          code:
            errorCode === "invalid"
              ? "invalid_request"
              : errorCode === "denied" ||
                  errorCode === "not_found" ||
                  errorCode === "policy" ||
                  errorCode === "conflict"
                ? "capability_denied"
                : "orchestration_error",
          message: linkFileErrorMessage(errorCode, validated.request.op === "write"),
        });
      }
      const formatted = formatLinkFileResult({
        peerName: answer.peerName,
        request: validated.request,
        result: answer.response.result,
      });
      if (!formatted.ok) {
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: linkFileErrorMessage(formatted.error),
        });
      }
      return { text: formatted.text };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof OrchestratorToolkit.tools>;

export const layer = McpToolAccess.toLayer(OrchestratorToolkit, handlers);

const mergeHandlers = {
  merge_task: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const caller = yield* readCaller();
      yield* assertFullAccess(
        caller,
        "merge_task needs a live full-access/default calling thread.",
      );
      const orchestrator = yield* OrchestratorMcpService.OrchestratorMcpService;
      const merge = yield* MergeTaskMcpService.MergeTaskMcpService;
      // Merge validation returns no child report, even on success.
      const read = (taskId: NodeId) =>
        orchestrator.taskStatus(scope, taskId, undefined, { acknowledge: false });
      const { taskId, message } = input;
      if (typeof taskId === "string") {
        return yield* merge.merge(scope, { taskId, message }, yield* read(taskId));
      }
      // Each remote status can wait on a different checkout. Read alongside one
      // another as in merge validation, preserving the lead's order for the merge.
      const tasks = yield* Effect.forEach(
        [...new Set(taskId)],
        (id) =>
          read(id).pipe(
            Effect.result,
            Effect.map((task) => ({ taskId: id, task })),
          ),
        { concurrency: 4 },
      );
      return yield* merge.mergeSeveral(scope, { message }, tasks);
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof MergeTaskToolkit.tools>;

export const layerMergeTask = McpToolAccess.toLayer(MergeTaskToolkit, mergeHandlers);
