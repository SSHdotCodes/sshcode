import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  formatSubagentDisplayTitle,
  resolveSubagentMetadata,
} from "@t3tools/client-runtime/state/subagent-display";
import { isActiveSubagentStatus } from "@t3tools/client-runtime/state/subagentRuntime";
import { MessageId, type ScopedThreadRef } from "@t3tools/contracts";
import type { LegendListRef } from "@legendapp/list/react";
import { useNavigate } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import { useMemo, useRef, useState } from "react";

import { usePrivacyLabel } from "~/hooks/usePrivacyMode";
import { cn } from "~/lib/utils";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "~/workspaceTitlebar";
import { isElectron } from "../../env";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useResolvedTheme } from "../../hooks/useTheme";
import type { TimelineEntry } from "../../session-logic";
import { useProject, useServerConfig, useThreadShell } from "../../state/entities";
import { useEnvironment } from "../../state/environments";
import { type SubagentStart, useRemovedSubagents } from "../../state/subagentStart";
import { threadEnvironment } from "../../state/threads";
import { sendOnce, sentMessageIds } from "../../state/sendOnce";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ProjectFavicon } from "../ProjectFavicon";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { Button } from "../ui/button";
import { AgentElapsed } from "./AgentElapsed";
import { ComposerSurface } from "./ComposerSurface";
import { MessagesTimeline } from "./MessagesTimeline";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { SubagentChatStateText } from "./SubagentChatState";
import { ThreadRelationshipIcon } from "./ThreadRelationshipIcon";

const NOOP = () => {};
const NOOP_ASYNC = async () => {};
const NONE: ReadonlyArray<never> = [];

/**
 * A subagent's chat before the chat exists: the other computer is still copying the code or
 * setting up. It has the real chat's header, brief and layout, plus one line for the step it is
 * on, so nothing moves when the chat takes its place. A start that failed says why here.
 */
export function SubagentStartView(props: {
  readonly child: ScopedThreadRef;
  readonly start: SubagentStart;
}) {
  const { child, start } = props;
  const { agent, lead } = start;
  const navigate = useNavigate();
  const privateLabel = usePrivacyLabel();
  const leadShell = useThreadShell(lead);
  const project = useProject(
    leadShell === null
      ? null
      : { environmentId: lead.environmentId, projectId: leadShell.projectId },
  );
  const { timestampFormat } = useEnvironmentSettings(lead.environmentId);
  const resolvedTheme = useResolvedTheme();
  // The provider that runs it is configured where it runs.
  const childProviders = useServerConfig(child.environmentId)?.providers;
  const leadProviders = useServerConfig(lead.environmentId)?.providers;
  const providers = childProviders ?? leadProviders ?? NONE;
  const computer = useEnvironment(
    child.environmentId === lead.environmentId ? null : child.environmentId,
  )?.label;
  const listRef = useRef<LegendListRef | null>(null);

  const title = formatSubagentDisplayTitle(agent.title ?? "Subagent");
  const leadTitle = privateLabel("Chat", lead.threadId, leadShell?.title ?? "Lead chat");
  const starting = isActiveSubagentStatus(agent.status);
  const startedAt = agent.startedAt === null ? null : DateTime.formatIso(agent.startedAt);
  const briefAt = startedAt ?? DateTime.formatIso(agent.updatedAt);
  const entries = useMemo<ReadonlyArray<TimelineEntry>>(() => {
    const id = MessageId.make(`brief:${agent.id}`);
    return [
      {
        id,
        kind: "message",
        createdAt: briefAt,
        message: {
          id,
          role: "user",
          text: agent.prompt,
          runId: null,
          streaming: false,
          createdBy: "agent",
          senderThreadId: lead.threadId,
          createdAt: briefAt,
          updatedAt: briefAt,
        },
      },
    ];
  }, [agent.id, agent.prompt, briefAt, lead.threadId]);
  const parentThreadLink = useMemo(
    () => ({ threadId: lead.threadId, title: leadTitle }),
    [lead.threadId, leadTitle],
  );
  const openLead = () =>
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(lead) });
  const provider = providers.find((entry) => entry.instanceId === agent.providerInstanceId);
  const { modelLabel } = resolveSubagentMetadata({
    model: agent.model,
    modelOptions: agent.modelSelection?.options,
    provider,
  });

  return (
    <div
      data-slot="subagent-start"
      className="flex h-full min-h-0 w-full min-w-0 flex-1 flex-col bg-background"
    >
      <header
        data-chat-header
        className={cn(
          "flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] shrink-0 items-center",
          isElectron
            ? "drag-region px-3 sm:px-5"
            : "pl-(--workspace-gutter-start) pr-(--workspace-gutter-end)",
          COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
        )}
      >
        <WorkspaceBreadcrumb ariaLabel="Chat" className="flex-1 pr-24">
          {project ? (
            <>
              <WorkspaceBreadcrumbItem>
                <span className="inline-flex min-w-0 max-w-full items-center gap-1.5 text-muted-foreground">
                  <ProjectFavicon project={project} className="size-3.5" />
                  <WorkspaceBreadcrumbText className="max-w-40">
                    {privateLabel("Project", project.id, project.title)}
                  </WorkspaceBreadcrumbText>
                </span>
              </WorkspaceBreadcrumbItem>
              <WorkspaceBreadcrumbSeparator>
                <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
              </WorkspaceBreadcrumbSeparator>
            </>
          ) : null}
          <WorkspaceBreadcrumbItem className="shrink">
            <button
              type="button"
              aria-label={`Open parent chat: ${leadTitle}`}
              onClick={openLead}
              className="inline-flex min-w-0 max-w-full cursor-pointer items-center rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <WorkspaceBreadcrumbText>{leadTitle}</WorkspaceBreadcrumbText>
            </button>
          </WorkspaceBreadcrumbItem>
          <WorkspaceBreadcrumbSeparator>
            <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
          </WorkspaceBreadcrumbSeparator>
          <WorkspaceBreadcrumbItem current className="min-w-10 flex-1 gap-2 whitespace-nowrap">
            {/* The room the chat's own title keeps for its menu arrow. */}
            <h2 className="min-w-0 pe-4.5">
              <WorkspaceBreadcrumbText>{title}</WorkspaceBreadcrumbText>
            </h2>
            {starting ? (
              <SubagentChatStateText label="Starting" tone="plain" since={null} at={null} />
            ) : (
              <SubagentChatStateText
                label={agent.status === "failed" ? "Didn’t start" : "Stopped"}
                tone={agent.status === "failed" ? "failed" : "plain"}
                since={null}
                at={agent.completedAt === null ? null : DateTime.formatIso(agent.completedAt)}
              />
            )}
          </WorkspaceBreadcrumbItem>
        </WorkspaceBreadcrumb>
      </header>
      <div className="relative flex min-h-0 flex-1 flex-col">
        <MessagesTimeline
          listRef={listRef}
          timelineEntries={entries}
          routeThreadKey={`${child.environmentId}:${child.threadId}`}
          activeThreadEnvironmentId={lead.environmentId}
          parentThreadLink={parentThreadLink}
          onOpenThread={openLead}
          footer={
            <div className="chat-content-lane">
              {starting ? (
                <div
                  role="status"
                  className="flex items-center gap-2.5 px-1 py-1 text-sm text-muted-foreground"
                >
                  <ThreadRelationshipIcon
                    model={agent.model}
                    driver={agent.driver}
                    provider={provider}
                    status="running"
                  />
                  <span className="min-w-0 truncate" data-subagent-start-step>
                    {startStep(agent.progress, agent.status)}
                  </span>
                  {startedAt === null ? null : (
                    <span aria-hidden className="shrink-0 text-xs">
                      <AgentElapsed agent={{ status: "running", startedAt, completedAt: null }} />
                    </span>
                  )}
                </div>
              ) : (
                <SubagentStartFailure
                  lead={lead}
                  subagentId={agent.id}
                  title={title}
                  reason={agent.result?.trim() || null}
                  stopped={agent.status !== "failed"}
                  onDone={openLead}
                />
              )}
            </div>
          }
          isWorking={false}
          activeTurnInProgress={false}
          latestRun={null}
          runs={NONE}
          turnDiffSummaries={NONE}
          providerStatuses={providers}
          onOpenTurnDiff={NOOP}
          onForkFromRun={NOOP_ASYNC}
          onRollbackCheckpoint={NOOP}
          supportsConversationRollback={false}
          onRevertToTurnCount={NOOP}
          isRevertingCheckpoint={false}
          onImageExpand={NOOP}
          markdownCwd={undefined}
          workspaceRoot={undefined}
          resolvedTheme={resolvedTheme}
          timestampFormat={timestampFormat}
          anchorMessageId={null}
          onAnchorReady={NOOP}
          onAnchorSizeChanged={NOOP}
          contentInsetEndAdjustment={0}
          onIsAtEndChange={NOOP}
          liveFollowEnabled={false}
          onManualNavigation={NOOP}
          topFadeEnabled
        />
        {/* The composer's place, so the chat's own one lands on it. */}
        <div className="pointer-events-none absolute inset-x-0 bottom-0 z-20 pt-1.5 pb-5 sm:pt-2">
          <div className="chat-composer-lane w-full">
            <ComposerSurface.Shell>
              <ComposerSurface.Host>
                <ComposerSurface.Main>
                  <div className="flex min-h-35.5 flex-col justify-between px-4 pt-3.5 pb-4 text-sm text-muted-foreground">
                    <span>
                      {starting
                        ? "You can message it as soon as it starts"
                        : "This chat never opened"}
                    </span>
                    <span className="flex min-w-0 items-center gap-2 ps-1">
                      <ProviderInstanceIcon
                        model={agent.model}
                        driverKind={agent.driver}
                        displayName={provider?.displayName ?? agent.driver}
                        acpRegistryIconUrl={provider?.iconUrl}
                        iconClassName="size-4"
                      />
                      <span className="truncate">
                        {[agent.model?.trim() ? modelLabel : null, computer]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    </span>
                  </div>
                </ComposerSurface.Main>
              </ComposerSurface.Host>
            </ComposerSurface.Shell>
          </div>
        </div>
      </div>
    </div>
  );
}

/** The step a start is on. Its first run has begun by the time the lead stops calling it pending. */
function startStep(progress: string | undefined, status: string): string {
  const step = progress?.trim();
  return status === "pending" && step ? step : "Starting";
}

function SubagentStartFailure(props: {
  readonly lead: ScopedThreadRef;
  readonly subagentId: string;
  readonly title: string;
  readonly reason: string | null;
  readonly stopped: boolean;
  readonly onDone: () => void;
}) {
  const leadShell = useThreadShell(props.lead);
  const { remove } = useRemovedSubagents();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  // The lead owns the task: it starts it again with the same brief and gets the result.
  const tryAgain = async () => {
    if (leadShell === null || sending) return;
    setSending(true);
    setError(null);
    const result = await sendOnce(["start again", props.subagentId], (id) => {
      const { commandId, messageId } = sentMessageIds(id);
      return startTurn({
        environmentId: props.lead.environmentId,
        input: {
          commandId,
          threadId: props.lead.threadId,
          message: {
            messageId,
            role: "user",
            text: `The subagent “${props.title}” didn’t start. Start it again with the same brief.`,
            attachments: [],
          },
          runtimeMode: leadShell.runtimeMode,
          interactionMode: leadShell.interactionMode,
          dispatchMode: "auto",
        },
      });
    });
    setSending(false);
    if (result._tag === "Success") {
      props.onDone();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const cause = squashAtomCommandFailure(result);
    setError(
      cause instanceof Error && cause.message.length > 0
        ? cause.message
        : "The lead could not be asked. Try again.",
    );
  };
  return (
    <div role="alert" className="flex flex-col gap-3 px-1 py-1 text-sm">
      <div className="flex flex-col gap-1">
        <p className={cn("font-medium", props.stopped ? "text-foreground" : "text-destructive")}>
          {props.stopped ? "Stopped before it started" : "It didn’t start"}
        </p>
        {props.reason ? (
          <p className="max-h-40 overflow-y-auto break-words whitespace-pre-wrap text-muted-foreground">
            {props.reason}
          </p>
        ) : null}
      </div>
      <div className="flex items-center gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={sending || leadShell === null}
          onClick={() => void tryAgain()}
        >
          {sending ? "Asking the lead…" : "Try again"}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            remove(props.subagentId);
            props.onDone();
          }}
        >
          Remove
        </Button>
      </div>
      {error === null ? null : <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
}
