import * as MonitorMcpService from "../../MonitorMcpService.ts";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- one id for a link send without a clientRequestId.
import * as NodeCrypto from "node:crypto";
import {
  type CommandId,
  MessageId,
  NodeId,
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskResult,
  type OrchestratorMcpThreadSendInput,
  type OrchestratorMcpThreadSendResult,
  ThreadId,
} from "@t3tools/contracts";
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
  remoteLinkIdOf,
} from "../../../orchestration-v2/ThreadLinks.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { MergeTaskToolkit, OrchestratorToolkit } from "./tools.ts";
import * as ApiKeyStore from "../../../secrets/ApiKeyStore.ts";
import { requireThreadScope } from "../../McpInvocationContext.ts";
import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";

import { compactDelegateTaskResult } from "../../delegateTaskDetails.ts";
import { assertFullAccess, readCaller, callerThreadAccess } from "../../threadAccess.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import * as MergeTaskMcpService from "../../MergeTaskMcpService.ts";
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
      threadId: ThreadId.make(input.threadId),
      messageId: MessageId.make(`link-out:${sent.frameId}`),
      status: null,
      delivery: "queued",
      notice:
        sent.delivery === "sent"
          ? LINK_PEER_REPLY_NOTICE
          : `The other computer is offline; it gets this when back. ${LINK_PEER_REPLY_NOTICE}`,
    } satisfies OrchestratorMcpThreadSendResult;
  });

const includeSharedApiKeys = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const shell = yield* threads.getThreadShell(threadId).pipe(Effect.option);
    if (Option.isNone(shell) || shell.value === null) return false;
    return !(yield* callerThreadAccess(threads, shell.value)).restricted;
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
      return yield* service.capabilities(scope, input);
    }),
  ),
  usage_limits: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.usageLimits(scope, input);
    }),
  ),
  delegate_task: McpToolAccess.actsAsCaller(({ grades, ...input }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const feedback = yield* service.gradeTasks(scope, grades);
      const result = yield* withBoardCompletion(
        scope,
        compactDelegateTaskResult(yield* service.delegateTask(scope, input)),
      );
      return feedback.skipped.length ? { ...result, grades: feedback } : result;
    }),
  ),
  council: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.council(scope, input);
    }),
  ),
  task_status: McpToolAccess.actsAsCaller(({ taskId, grades, summaryOffset, waitForChangeMs }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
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
      // A skipped grade is not evidence that the caller read the report.
      const {
        summary: _readSummary,
        latestTerminalSummary: _readTerminalSummary,
        nextSummaryOffset: _nextSummaryOffset,
        ...withoutResult
      } = status;
      const result =
        rated && (summaryOffset === undefined || status.summary === undefined)
          ? withoutResult
          : status;
      const withNotice =
        summaryOffset === undefined ? yield* withBoardCompletion(scope, result) : result;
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
          return yield* service.scheduleTask(scope, { ...input, prompt, schedule });
        }),
    ),
    McpToolAccess.writes(
      ({ scheduledTaskId, prompt, title, schedule, enabled, bindToCurrentThread }) =>
        Effect.gen(function* () {
          if (scheduledTaskId === undefined) return yield* Effect.die("unreachable");
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.updateScheduledTask(scope, {
            scheduledTaskId,
            prompt,
            title,
            schedule,
            enabled,
            bindToCurrentThread,
          });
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
      return yield* service.listScheduledTasks(scope, input);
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
      const result = yield* service.requestSecret(scope, {
        label: input.label,
        reason: input.reason,
        ...(input.clientRequestId === undefined ? {} : { clientRequestId: input.clientRequestId }),
        apiKey: {
          name: input.name,
          ...(input.suggestedScope === undefined ? {} : { suggestedScope: input.suggestedScope }),
          ...(input.suggestedExpiresAt === undefined
            ? {}
            : { suggestedExpiresAt: input.suggestedExpiresAt }),
        },
      });
      // A saved API key card answers api_key_saved; only a plain secret has a handle.
      if (result.status === "saved")
        return yield* Effect.die("An API key request returned a handle.");
      return result;
    }),
  ),
  list_api_keys: McpToolAccess.actsAsCaller(() =>
    Effect.gen(function* () {
      const scope = yield* requireThreadScope(
        yield* McpInvocationContext.McpInvocationContext,
        "list_api_keys",
      );
      const store = yield* ApiKeyStore.ApiKeyStore;
      const includeShared = yield* includeSharedApiKeys(scope.thread.threadId);
      const items = yield* includeShared
        ? store.list(scope.thread.threadId)
        : store.list(scope.thread.threadId, { includeShared: false });
      return { keys: items.map(({ name, scope, expiresAt }) => ({ name, scope, expiresAt })) };
    }),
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
      const store = yield* ApiKeyStore.ApiKeyStore;
      const includeShared = yield* includeSharedApiKeys(scope.thread.threadId);
      const endpoint = `http://${host === "::1" ? "[::1]" : host}:${server.address.port}/mcp/api-key`;
      const cli = yield* store.secretRunCommand;
      // One single-use ticket per name; a batch never shares or widens a ticket.
      const commands = yield* Effect.forEach(names, (name) =>
        Effect.gen(function* () {
          const ticket = yield* includeShared
            ? store.prepare(name, scope.thread.threadId)
            : store.prepare(name, scope.thread.threadId, { includeShared: false });
          return {
            name,
            command: `${cli} --endpoint '${endpoint}' --ticket '${ticket}' --env ${name} -- <command> [args...]`,
          };
        }),
      );
      return input.names === undefined ? { command: commands[0]!.command } : { commands };
    }),
  ),
  request_secret: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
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
      return yield* service.listThreads(scope, input);
    }),
  ),
  // Reading a child's finished result also acknowledges its delivery to the
  // reader's own thread. That is bookkeeping on the caller's own subagent, not
  // a change to anything it reads, so this stays a read.
  t3_thread_read: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.readThread(scope, input);
    }),
  ),
  t3_thread_update: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* ThreadMetadataMcpService.ThreadMetadataMcpService;
        return yield* service.update(scope, input);
      }),
  ),
  t3_thread_send: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    ({ grades, ...input }) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const feedback = yield* service.gradeTasks(scope, grades);
        const remoteLinkId = remoteLinkIdOf(input.threadId);
        const result =
          remoteLinkId === undefined
            ? yield* service.sendToThread(scope, input)
            : yield* sendToRemoteLink(scope, remoteLinkId, input);
        return feedback.skipped.length ? { ...result, grades: feedback } : result;
      }),
    { linkedPeerSend: true },
  ),
  t3_thread_wait: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.waitForThread(scope, input);
    }),
  ),
  t3_thread_interrupt: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.interruptThread(scope, input);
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
        if (links.length !== 1) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "This chat has more than one link; pass `link`.",
          });
        }
        selected = links[0];
      } else {
        const stripped = remoteLinkIdOf(input.link) ?? input.link;
        selected = links.find(
          (entry) =>
            entry.id === stripped ||
            (entry.remote === undefined &&
              input.link !== caller.caller.id &&
              entry.memberIds.includes(input.link as ThreadId)),
        );
      }
      if (selected === undefined) {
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
      const task = yield* orchestrator.taskStatus(scope, input.taskId, undefined, {
        acknowledge: false,
      });
      return yield* merge.merge(scope, input, task);
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof MergeTaskToolkit.tools>;

export const layerMergeTask = McpToolAccess.toLayer(MergeTaskToolkit, mergeHandlers);
