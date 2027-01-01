import {
  IMAGE_GENERATOR_NATIVE_TYPE,
  ImageGenerationCard,
  ResearchCard,
  SubagentCard,
  plainDetail,
} from "./SubagentCard";
import { AUTO_MODEL_LABEL, currentAutoPick } from "@t3tools/client-runtime/auto-model";
import { notificationSubagent } from "@t3tools/client-runtime/state/thread-execution";
import { findProjectedSubagent } from "@t3tools/client-runtime/state/orchestration-v2-projection";
import { SubagentGradeBadge } from "./SubagentGradeBadge";
import { SubagentTeamRow } from "./SubagentTeamRow";
import { AgentElapsed } from "./AgentElapsed";
import { usePersistentDisclosure } from "./usePersistentDisclosure";
import {
  isActiveSubagentStatus,
  projectedSubagentsToRuntime,
} from "@t3tools/client-runtime/state/subagentRuntime";
import type { ReactNode } from "react";
import {
  useChildThreadInputs,
  useLinkedThreadShell,
  useProject,
  useThreadShell,
} from "../../state/entities";
import { useEnvironment } from "../../state/environments";
import { useNowMinuteValue } from "../../hooks/useNowMinute";
import { useClockTimeFormatter } from "../../hooks/useClockTimeFormatter";
import { usePrivacyLabel } from "../../hooks/usePrivacyMode";
import { SubagentTooltipContent } from "./SubagentTooltipContent";
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef, scopeProjectRef } from "@t3tools/client-runtime/environment";
import { environmentThreadDetails, createdChatShellAtom } from "../../state/threads";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import {
  resolveHandoffEndpoints,
  type HandoffEndpoints,
  type HandoffTimelineRun,
} from "@t3tools/client-runtime/handoff";
import {
  forkPresentation,
  handoffModelLabel,
  handoffSideLabel,
  interruptMarkerPresentation,
  modelSwitchLabel,
} from "@t3tools/client-runtime/state/chat-dividers";
import {
  createdChatPresentation,
  resolveSubagentMetadata,
  subagentSeenLine,
  subagentStatusLabel,
  subagentActivityLine,
  subagentAwayLabel,
  subagentChatsNeedingYou,
  subagentLine,
  subagentOutcome,
  formatSubagentDisplayTitle,
  subagentCardDetail,
  SUBAGENT_SPEED_LABELS,
  subagentSpeed,
  isResearchSubagent,
  researchReport,
  researchReportPreview,
  researchSources,
  subagentSilence,
  subagentWaitLine,
  subagentNeedsYou,
} from "@t3tools/client-runtime/state/subagent-display";
import { resultRefsAt } from "@t3tools/client-runtime/state/subagent-results";
import { subagentWaitsOn } from "@t3tools/client-runtime/state/threads";
import { useOpenLink } from "../../browser/useOpenLink";
import {
  ProviderDriverKind,
  type OrchestrationV2HandoffBriefSource,
  type OrchestrationV2ModelSwitch,
  type OrchestrationV2Notification,
  type OrchestrationV2TurnItem,
  type OrchestrationV2Subagent,
  type ProviderInstanceId,
  type ServerProvider,
  type ThreadId,
  type EnvironmentId,
  type NodeId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { ArrowRightLeftIcon, ArrowRightIcon, GitForkIcon, MinusIcon, XIcon } from "lucide-react";

import { getExplicitModelEffortLabel, resolveSelectableModel } from "@t3tools/shared/model";
import { InlineButton } from "../ui/button";
import { Tooltip, TooltipTrigger, TooltipPopup } from "../ui/tooltip";
import { getProviderInstanceEntry } from "../../providerInstances";
import { formatShortTimestamp } from "../../timestampFormat";
import { ProviderInstanceIcon, providerTextColor } from "./ProviderInstanceIcon";
import { cn } from "~/lib/utils";
import { TimelineSystemDivider } from "./TimelineSystemDivider";
import { HandoffBriefMenu } from "./HandoffBriefMenu";
import { AGENTS_SETTINGS_EXTENSIONS } from "../settings/agentsExtensions";

const LIFECYCLE_TYPES = new Set<OrchestrationV2TurnItem["type"]>([
  "run_interrupt_request",
  "run_interrupt_result",
  "compaction",
  "handoff",
  "fork",
  "subagent",
  "thread_created",
]);

export function isV2LifecycleItem(item: OrchestrationV2TurnItem): boolean {
  return LIFECYCLE_TYPES.has(item.type);
}

export type { HandoffTimelineRun } from "@t3tools/client-runtime/handoff";

export function V2LifecycleRow(props: {
  readonly item: OrchestrationV2TurnItem;
  readonly environmentId: EnvironmentId;
  readonly resourceSummary?: boolean | undefined;
  readonly createdAt: string;
  readonly timestampFormat: TimestampFormat;
  readonly providerStatuses: ReadonlyArray<ServerProvider>;
  readonly runs: ReadonlyArray<HandoffTimelineRun>;
  readonly onOpenThread: (threadId: ThreadId) => void;
  /** On an interrupt marker a Stop asked for: that Stop's reason. */
  readonly stopReason?: string | undefined;
  /** That interrupt only moved the work to another account. */
  readonly stopForAccountMove?: boolean | undefined;
  /** Pictures a painting subagent made: the final one large, earlier tries small. */
  readonly renderSubagentImages?: (paths: ReadonlyArray<string>) => ReactNode;
  /** A member of an opened team: one line instead of a card. */
  readonly subagentLayout?: "card" | "line" | undefined;
  readonly inherited?: boolean;
}) {
  const { item } = props;
  if (item.type === "run_interrupt_request") {
    return (
      <div className="flex justify-end px-1 py-1" data-v2-item-type={item.type}>
        <div className="flex max-w-[80%] items-center gap-2 text-xs text-destructive">
          <span aria-hidden="true" className="font-mono">
            ■
          </span>
          <span className="font-medium">Interrupt requested</span>
          <span aria-hidden="true" className="opacity-50">
            ·
          </span>
          <span className="font-medium">{item.message}</span>
          <span className="text-3xs text-muted-foreground">
            {formatShortTimestamp(props.createdAt, props.timestampFormat)}
          </span>
        </div>
      </div>
    );
  }
  if (item.type === "run_interrupt_result") {
    const marker = interruptMarkerPresentation(props.stopReason, props.stopForAccountMove);
    return (
      <TimelineSystemDivider
        label={marker.label}
        detail={marker.detail}
        tone={marker.tone}
        {...(marker.tone === "danger" ? { icon: XIcon } : {})}
      />
    );
  }
  if (item.type === "compaction") {
    const tokenDetail =
      item.beforeTokenCount === undefined && item.afterTokenCount === undefined
        ? null
        : `${item.beforeTokenCount ?? "?"} → ${item.afterTokenCount ?? "?"} tokens`;
    const label =
      item.status === "failed"
        ? "Context compaction failed"
        : item.status === "cancelled" || item.status === "interrupted"
          ? "Context compaction stopped"
          : item.status === "pending" || item.status === "running" || item.status === "waiting"
            ? "Compacting context"
            : "Context compacted";
    return (
      <TimelineSystemDivider label={label} detail={item.summary ?? tokenDetail} icon={MinusIcon} />
    );
  }
  if (item.type === "handoff") {
    return (
      <HandoffRow
        endpoints={resolveHandoffEndpoints(item, props.runs)}
        providers={props.providerStatuses}
        failed={item.status === "failed"}
        brief={item.brief}
      />
    );
  }
  if (item.type === "fork") {
    const fork = forkPresentation(item);
    return (
      <TimelineSystemDivider
        label={fork.label}
        icon={GitForkIcon}
        actionLabel={fork.actionLabel}
        onAction={() => props.onOpenThread(fork.threadId)}
      />
    );
  }
  if (item.type === "thread_created") {
    return (
      <CreatedChatTimelineLink
        item={item}
        environmentId={props.environmentId}
        providers={props.providerStatuses}
        onOpenThread={props.onOpenThread}
      />
    );
  }
  if (item.type === "subagent") {
    return (
      <SubagentTimelineLink
        parentRef={scopeThreadRef(props.environmentId, item.threadId)}
        findEntryId={item.id}
        subagentId={item.subagentId}
        inherited={props.inherited}
        providerInstanceId={item.providerInstanceId}
        origin={item.origin}
        status={item.status}
        usageLimitPause={item.usageLimitPause}
        driver={item.driver}
        provider={props.providerStatuses.find(
          (provider) => provider.instanceId === item.providerInstanceId,
        )}
        providers={props.providerStatuses}
        title={formatSubagentDisplayTitle(item.title ?? "Subagent")}
        result={item.result}
        progress={item.progress}
        startedAt={item.startedAt}
        completedAt={item.completedAt}
        threadId={item.childThreadId}
        onOpenThread={props.onOpenThread}
        renderImages={props.renderSubagentImages}
        layout={props.subagentLayout}
      />
    );
  }
  return null;
}

/**
 * In-flight states all present as Working, the way the agents fleet view did:
 * detail belongs in the activity line, and a waiting or queued subagent is
 * still the fleet doing its job. Only settled states differentiate. Idle reads
 * as settled rather than in progress, since a resting child looks done unless
 * resumed.
 */
const SETTLED_SUBAGENT_STATUSES = new Set<OrchestrationV2TurnItem["status"]>([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

function isoOrNull(value: DateTime.Utc | null | undefined): string | null {
  return value ? DateTime.formatIso(value) : null;
}

export function SubagentElapsed({ agent }: { agent: Parameters<typeof AgentElapsed>[0]["agent"] }) {
  return <AgentElapsed agent={agent} />;
}

/** The status a notification reported, frozen at the time it arrived. */
const NOTIFICATION_OUTCOME_STATUS: Record<
  OrchestrationV2Notification["outcome"],
  OrchestrationV2TurnItem["status"] | null
> = {
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled",
  updated: null,
  unknown: null,
};

const NOTIFICATION_OUTCOME_LABEL: Record<OrchestrationV2Notification["outcome"], string> = {
  completed: "Finished",
  failed: "Failed",
  cancelled: "Stopped",
  updated: "Updated",
  unknown: "Finished",
};

/**
 * A notification about one subagent, drawn as that subagent's card, or as its team
 * line when its card already shows earlier in the turn. Renders `fallback`
 * when the parent has no record of it.
 */
export function SubagentNotificationLink(props: {
  readonly parentRef: ScopedThreadRef;
  readonly childThreadId: ThreadId;
  readonly source: OrchestrationV2Notification["source"];
  readonly outcome: OrchestrationV2Notification["outcome"];
  readonly createdAt: string;
  readonly timestampFormat: TimestampFormat;
  readonly providerStatuses: ReadonlyArray<ServerProvider>;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly repeatsCard: boolean;
  readonly fallback: ReactNode;
}) {
  const agent = useAtomValue(
    environmentThreadDetails.threadAtom(props.parentRef),
    (thread) => notificationSubagent(thread?.projection.subagents ?? [], props.source) ?? null,
  );
  if (agent === null) return props.fallback;
  return (
    <SubagentTimelineLink
      parentRef={props.parentRef}
      subagentId={agent.id}
      providerInstanceId={agent.providerInstanceId}
      origin={agent.origin}
      status={agent.status}
      driver={agent.driver}
      provider={props.providerStatuses.find(
        (provider) => provider.instanceId === agent.providerInstanceId,
      )}
      providers={props.providerStatuses}
      title={formatSubagentDisplayTitle(agent.title ?? "Subagent")}
      result={agent.result}
      progress={agent.progress}
      startedAt={agent.startedAt}
      completedAt={agent.completedAt}
      threadId={props.childThreadId}
      onOpenThread={props.onOpenThread}
      layout={props.repeatsCard ? "line" : "card"}
      event={{
        status: NOTIFICATION_OUTCOME_STATUS[props.outcome],
        label: NOTIFICATION_OUTCOME_LABEL[props.outcome],
        timestamp: formatShortTimestamp(props.createdAt, props.timestampFormat),
      }}
    />
  );
}

/** Several subagents that reported in one wake: a line each, with what came of it. */
export function SubagentReports(props: {
  readonly parentRef: ScopedThreadRef;
  readonly taskIds: ReadonlyArray<NodeId>;
  readonly providerStatuses: ReadonlyArray<ServerProvider>;
  readonly onOpenThread: (threadId: ThreadId, results?: ReadonlyArray<ScopedThreadRef>) => void;
  readonly fallback: ReactNode;
  readonly entryId: string;
  /** The chat's opened rows, so the full list is still there after scrolling away and back. */
  readonly expandedEntries: Set<string>;
  /** Called as the rest opens, so the chat holds its place instead of following its end. */
  readonly onExpand: () => void;
}) {
  const subagents = useAtomValue(
    environmentThreadDetails.threadAtom(props.parentRef),
    (thread) => thread?.projection.subagents,
  );
  const [showAll, setShowAll] = usePersistentDisclosure(
    props.expandedEntries,
    `subagent-reports:${props.entryId}`,
  );
  // What went wrong comes first, so folding the rest never hides it.
  const agents = props.taskIds
    .flatMap((id) => findProjectedSubagent(subagents, id) ?? [])
    .toSorted(
      (left, right) => Number(right.status === "failed") - Number(left.status === "failed"),
    );
  if (agents.length === 0) return props.fallback;
  const openReport = (threadId: ThreadId) => {
    props.onOpenThread(threadId, resultRefsAt(props.parentRef.environmentId, threadId, agents));
  };
  // One over the limit is quicker to show than to hide.
  const limit =
    showAll || agents.length <= SUBAGENT_REPORTS_SHOWN + 1 ? agents.length : SUBAGENT_REPORTS_SHOWN;
  return (
    <div data-subagent-reports>
      {agents.slice(0, limit).map((agent) => (
        <SubagentTimelineLink
          key={agent.id}
          layout="line"
          parentRef={props.parentRef}
          subagentId={agent.id}
          providerInstanceId={agent.providerInstanceId}
          origin={agent.origin}
          status={agent.status}
          driver={agent.driver}
          provider={props.providerStatuses.find(
            (provider) => provider.instanceId === agent.providerInstanceId,
          )}
          providers={props.providerStatuses}
          title={formatSubagentDisplayTitle(agent.title ?? "Subagent")}
          result={agent.result}
          progress={agent.progress}
          startedAt={agent.startedAt}
          completedAt={agent.completedAt}
          threadId={agent.childThreadId}
          onOpenThread={openReport}
        />
      ))}
      {limit < agents.length ? (
        <div className="flex h-8.5 items-center ps-13 text-xs">
          <InlineButton
            tone="muted"
            onClick={() => {
              props.onExpand();
              setShowAll(true);
            }}
          >
            Show {agents.length - limit} more
          </InlineButton>
        </div>
      ) : null}
    </div>
  );
}

const SUBAGENT_REPORTS_SHOWN = 6;
const NO_LIVE_PARENT = Atom.make(null);

function SubagentTimelineLink(props: {
  readonly parentRef: ScopedThreadRef;
  readonly inherited?: boolean | undefined;
  /** The item find in chat finds this card by. Notices about a subagent have none. */
  readonly findEntryId?: string | undefined;
  readonly subagentId: NodeId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly origin: OrchestrationV2Subagent["origin"];
  readonly driver: ProviderDriverKind;
  readonly provider: ServerProvider | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly title: string;
  readonly result: string | null;
  readonly progress: string | undefined;
  readonly status: OrchestrationV2TurnItem["status"];
  readonly usageLimitPause?: OrchestrationV2Subagent["usageLimitPause"];
  readonly startedAt: DateTime.Utc | null;
  readonly completedAt: DateTime.Utc | null;
  readonly threadId: ThreadId | null;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly renderImages?: ((paths: ReadonlyArray<string>) => ReactNode) | undefined;
  readonly layout?: "card" | "line" | undefined;
  /** Draws a past event about the subagent: its status then, and when it happened instead of elapsed time. */
  readonly event?: {
    readonly status: OrchestrationV2TurnItem["status"] | null;
    readonly label: string;
    readonly timestamp: string;
  };
}) {
  const agent = useAtomValue(
    props.inherited ? NO_LIVE_PARENT : environmentThreadDetails.threadAtom(props.parentRef),
    (thread) => findProjectedSubagent(thread?.projection.subagents, props.subagentId) ?? null,
  );
  const threadId = props.threadId;
  const privateLabel = usePrivacyLabel();
  // The name its chat has in the sidebar and in the list beside the chat.
  const title = threadId === null ? props.title : privateLabel("Chat", threadId, props.title);
  const openLink = useOpenLink(props.parentRef);
  const liveStatus = agent?.status ?? props.status;
  const pause = props.event
    ? undefined
    : agent === null
      ? props.usageLimitPause
      : agent.usageLimitPause;
  const status = props.event ? props.event.status : liveStatus;
  // A subagent whose turn ended with jobs still out reads as plain "Running"
  // otherwise, which looks like a result that never arrived. Its live progress
  // (token use High) also rides on its chat's shell.
  const childShell = useThreadShell(
    threadId &&
      !props.inherited &&
      props.event === undefined &&
      pause === undefined &&
      isActiveSubagentStatus(liveStatus)
      ? // A subagent on the other computer reports from there.
        scopeThreadRef(agent?.remote?.environmentId ?? props.parentRef.environmentId, threadId)
      : null,
  );
  const canAsk = !props.inherited && props.event === undefined && liveStatus !== "completed";
  const asking = useChildThreadInputs(canAsk ? props.parentRef : null);
  const waitsOn = childShell === null ? null : subagentWaitsOn(childShell.source);
  // Its own question, or one from a subagent under it.
  const needsYou =
    threadId === null || !canAsk
      ? null
      : subagentNeedsYou(childShell?.source, {
          approval: asking.some((child) => child.id === threadId && child.hasPendingApprovals),
          any: subagentChatsNeedingYou(asking).has(threadId),
        });
  const awayOn =
    agent?.remote !== undefined && agent.remote.environmentId !== props.parentRef.environmentId
      ? agent.remote.environmentId
      : null;
  const otherComputer = useEnvironment(awayOn);
  const away =
    props.event === undefined && pause === undefined && needsYou === null
      ? subagentAwayLabel(liveStatus, otherComputer?.connection.phase)
      : null;
  const computer =
    otherComputer && privateLabel("Computer", otherComputer.environmentId, otherComputer.label);
  // The accounts and models of the computer it runs on: ids repeat from one computer to the next.
  const awayProviders = awayOn === null ? null : (otherComputer?.serverConfig?.providers ?? []);
  const providers = awayProviders ?? props.providers;
  const provider =
    awayProviders?.find((candidate) => candidate.instanceId === props.providerInstanceId) ??
    props.provider;
  const liveProgress = childShell?.source.liveProgress;
  const waitingLabel =
    childShell !== null && (waitsOn === "lead" || liveStatus === "running")
      ? subagentWaitLine(childShell)
      : null;
  const result = (agent?.result ?? props.result)?.trim();
  const progress = (agent?.progress ?? props.progress)?.trim();
  const working = isActiveSubagentStatus(liveStatus);
  const formatClockTime = useClockTimeFormatter();
  const silence = useNowMinuteValue((now) =>
    working ? (subagentSilence(childShell?.source, now, formatClockTime) ?? "") : "",
  );
  const line = subagentLine({
    status: status ?? liveStatus,
    needsYou,
    usageLimitPause: pause,
    away,
    waitLabel: waitingLabel,
    activity: working ? silence || subagentActivityLine(childShell?.source) : null,
    progress,
    result,
  });
  const statusLabel =
    props.event?.label ??
    (needsYou === null ? null : line.lead) ??
    away ??
    waitingLabel ??
    subagentStatusLabel(liveStatus);
  // A running subagent leading its own subagents says so; otherwise they show only in its chat.
  const nestedRunning =
    props.event || waitingLabel !== null || liveStatus !== "running"
      ? 0
      : (childShell?.longRunningWork?.runningSubagentCount ?? 0);
  const nestedLabel =
    nestedRunning > 0 ? `${nestedRunning} ${nestedRunning === 1 ? "subagent" : "subagents"}` : null;
  const settled = SETTLED_SUBAGENT_STATUSES.has(status ?? liveStatus);
  const rawDetail = settled ? result || progress : progress || result;
  // Its words under the status, in every state, so the card keeps its height from start to finish.
  const detail =
    props.event !== undefined || pause !== undefined
      ? subagentCardDetail(rawDetail)
      : waitingLabel !== null || needsYou !== null || away !== null
        ? (subagentActivityLine(childShell?.source) ?? subagentCardDetail(rawDetail))
        : line.detail;
  const outcome = subagentOutcome({ status: liveStatus, progress, result });
  const detailEntryId = detail !== null && detail === outcome ? props.findEntryId : undefined;
  const timing = {
    status: liveStatus,
    startedAt: isoOrNull(agent?.startedAt ?? props.startedAt),
    completedAt: isoOrNull(agent?.completedAt ?? props.completedAt),
  };
  const model = agent?.model ?? agent?.modelSelection?.model ?? null;
  const { modelLabel } = resolveSubagentMetadata({
    model,
    modelOptions: agent?.modelSelection?.options,
    provider,
  });
  const speed = subagentSpeed(agent?.modelSelection);
  const autoModel = currentAutoPick(agent?.autoModel, model);
  if (
    props.event === undefined &&
    pause === undefined &&
    // Its card has no words for a question or an approval; the plain one does.
    needsYou === null &&
    agent?.nativeType === IMAGE_GENERATOR_NATIVE_TYPE
  ) {
    const imagePaths = agent.imagePaths ?? [];
    return (
      <ImageGenerationCard
        model={model}
        driver={props.driver}
        provider={provider}
        title={title}
        titleEntryId={props.findEntryId}
        status={liveStatus}
        imageCount={imagePaths.length}
        elapsed={<SubagentElapsed agent={timing} />}
        threadId={threadId}
        onOpenThread={props.onOpenThread}
        images={imagePaths.length > 0 ? props.renderImages?.(imagePaths) : null}
      />
    );
  }
  const trailing = (
    <>
      <SubagentGradeBadge
        environmentId={props.parentRef.environmentId}
        taskId={props.subagentId}
        origin={agent?.origin ?? props.origin}
        status={liveStatus}
      />
      {(agent?.origin ?? props.origin) === "app_owned"
        ? AGENTS_SETTINGS_EXTENSIONS.map((ext) =>
            ext.SubagentCardMenu ? (
              <ext.SubagentCardMenu
                key={ext.id}
                environmentId={props.parentRef.environmentId}
                taskId={props.subagentId}
              />
            ) : null,
          )
        : null}
    </>
  );
  const facts = [
    // An unknown model says nothing; "Not reported" read as the subagent not reporting.
    agent?.model?.trim() ? modelLabel : null,
    speed ? SUBAGENT_SPEED_LABELS[speed] : null,
    computer ?? null,
  ];
  const tooltip = (
    <SubagentTimelineTooltip
      {...props}
      provider={provider}
      providers={providers}
      childEnvironmentId={agent?.remote?.environmentId ?? props.parentRef.environmentId}
      elapsed={
        agent && !pause && away === null ? (
          <AgentElapsed agent={projectedSubagentsToRuntime([agent])[0]!} />
        ) : null
      }
      model={agent?.model ?? null}
      modelSelection={agent?.modelSelection}
      autoModel={autoModel}
      status={liveStatus}
      result={agent?.result ?? props.result}
      progress={agent?.progress ?? props.progress}
    />
  );
  // A harness's own subagent has no chat here: it opens in place instead.
  const inline =
    threadId === null && props.event === undefined && agent?.origin === "provider_native"
      ? { id: agent.id, prompt: agent.prompt?.trim() || null, output: rawDetail || null }
      : undefined;
  if (props.layout === "line") {
    return (
      <SubagentTeamRow
        title={title}
        line={line}
        titleEntryId={props.findEntryId}
        detailEntryId={detailEntryId}
        status={pause || away !== null ? null : (status ?? liveStatus)}
        statusLabel={statusLabel}
        model={model}
        driver={props.driver}
        provider={provider}
        facts={[...facts, autoModel ? AUTO_MODEL_LABEL : null].filter(Boolean).join(" · ")}
        elapsed={
          // It may work again by now, and that clock is not the report's.
          props.event && isActiveSubagentStatus(liveStatus) ? (
            props.event.timestamp
          ) : pause || away !== null ? null : (
            <SubagentElapsed agent={timing} />
          )
        }
        threadId={threadId}
        onOpenThread={props.onOpenThread}
        inline={inline}
        trailing={trailing}
      >
        {tooltip}
      </SubagentTeamRow>
    );
  }
  if (
    props.event === undefined &&
    pause === undefined &&
    agent !== null &&
    needsYou === null &&
    isResearchSubagent(agent)
  ) {
    const done = SETTLED_SUBAGENT_STATUSES.has(liveStatus);
    const report = researchReport(liveStatus, result);
    return (
      <div className="min-w-0">
        <div className="group/subagent-row flex min-w-0 items-center">
          <div className="min-w-0 flex-1">
            <ResearchCard
              model={model}
              driver={props.driver}
              provider={provider}
              title={title}
              titleEntryId={props.findEntryId}
              status={liveStatus}
              statusLabel={away ?? waitingLabel ?? subagentStatusLabel(liveStatus, true)}
              modelLabel={[
                agent.model?.trim() ? modelLabel : null,
                speed ? SUBAGENT_SPEED_LABELS[speed] : null,
                nestedLabel,
              ]
                .filter(Boolean)
                .join(" · ")}
              autoPicked={autoModel !== undefined}
              elapsed={away === null ? <SubagentElapsed agent={timing} /> : null}
              threadId={threadId}
              onOpenThread={props.onOpenThread}
              progress={done ? null : subagentCardDetail(progress)}
              preview={researchReportPreview(report)}
              failure={liveStatus === "failed" ? subagentCardDetail(result || progress) : null}
              sources={researchSources(report)}
              onOpenSource={(url, event) => {
                event.preventDefault();
                void openLink(url, { event }).catch((error: unknown) => console.error(error));
              }}
            />
          </div>
          {trailing}
        </div>
      </div>
    );
  }
  return (
    <div className="min-w-0">
      <div className="group/subagent-row flex min-w-0 items-center">
        <div className="min-w-0 flex-1">
          <SubagentCard
            model={model}
            title={title}
            titleEntryId={props.findEntryId}
            status={away === null ? status : null}
            statusLabel={statusLabel}
            usageLimitPause={pause}
            formatClockTime={formatClockTime}
            needsYou={needsYou !== null}
            detail={detail}
            detailEntryId={detailEntryId}
            driver={props.driver}
            provider={provider}
            modelLabel={
              // A past event keeps its own moment; only the live card reads what the app saw.
              [
                ...facts,
                props.event || agent === null ? null : subagentSeenLine(agent),
                nestedLabel,
              ]
                .filter(Boolean)
                .join(" · ")
            }
            autoPicked={autoModel !== undefined}
            speed={speed}
            elapsed={
              props.event ? (
                props.event.timestamp
              ) : pause || away !== null ? null : (
                <SubagentElapsed agent={timing} />
              )
            }
            threadId={threadId}
            onOpenThread={props.onOpenThread}
            itemType="subagent"
            liveProgress={liveProgress}
            inline={inline}
          >
            {tooltip}
          </SubagentCard>
        </div>
        {trailing}
      </div>
    </div>
  );
}

export function CreatedChatTimelineLink(props: {
  readonly item: Extract<OrchestrationV2TurnItem, { type: "thread_created" }>;
  readonly environmentId: EnvironmentId;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  const shell = useAtomValue(
    createdChatShellAtom(scopeThreadRef(props.environmentId, props.item.targetThreadId)),
  );
  const chat = createdChatPresentation(props.item, shell);
  const title = usePrivacyLabel()("Chat", props.item.targetThreadId, chat.title);
  const provider = props.providers.find(
    (candidate) => candidate.instanceId === chat.providerInstanceId,
  );
  const { modelLabel } = resolveSubagentMetadata({ model: chat.model, provider });
  const modelSlug = provider
    ? resolveSelectableModel(provider.driver, chat.model, provider.models)
    : chat.model;
  const providerModel = provider?.models.find((candidate) => candidate.slug === modelSlug);
  const effort = getExplicitModelEffortLabel(shell?.modelSelection, providerModel?.capabilities);
  const speed = subagentSpeed(shell?.modelSelection);
  return (
    <SubagentCard
      model={chat.model}
      title={title}
      status={chat.status}
      statusLabel={chat.statusLabel}
      detail={chat.detail ? plainDetail(chat.detail) : null}
      preview={chat.preview}
      driver={provider?.driver}
      provider={provider}
      modelLabel={[
        chat.model?.trim() ? modelLabel : null,
        effort ?? null,
        speed ? SUBAGENT_SPEED_LABELS[speed] : null,
      ]
        .filter(Boolean)
        .join(" · ")}
      speed={speed}
      elapsed={
        <SubagentElapsed
          agent={{
            status: chat.status,
            startedAt: isoOrNull(chat.startedAt),
            completedAt: isoOrNull(chat.completedAt),
          }}
        />
      }
      threadId={chat.canOpenThread ? props.item.targetThreadId : null}
      onOpenThread={props.onOpenThread}
      itemType="thread_created"
    >
      <SubagentTooltipContent
        title={title}
        model={chat.model}
        providerInstanceId={chat.providerInstanceId}
        origin="app_owned"
        modelSelection={shell?.modelSelection}
        childThread={shell ?? undefined}
        provider={provider}
        providers={props.providers}
        status={chat.status}
        result={chat.detail}
        progress={chat.detail ?? undefined}
      />
    </SubagentCard>
  );
}

function SubagentTimelineTooltip(
  props: Parameters<typeof SubagentTimelineLink>[0] & {
    /** The computer the subagent's own chat is on. */
    childEnvironmentId: EnvironmentId;
    model: string | null;
    modelSelection: OrchestrationV2Subagent["modelSelection"];
    elapsed: ReactNode;
    autoModel: OrchestrationV2Subagent["autoModel"];
  },
) {
  const { parentRef, childEnvironmentId } = props;
  const privateLabel = usePrivacyLabel();
  const parent = useThreadShell(parentRef)?.source;
  const child = useLinkedThreadShell(
    !props.inherited && props.threadId ? scopeThreadRef(childEnvironmentId, props.threadId) : null,
  )?.source;
  const parentProject = useProject(
    parent ? scopeProjectRef(parentRef.environmentId, parent.projectId) : null,
  );
  const childProject = useProject(
    child ? scopeProjectRef(childEnvironmentId, child.projectId) : null,
  );
  return (
    <SubagentTooltipContent
      title={
        props.threadId === null
          ? props.title
          : privateLabel(
              "Chat",
              props.threadId,
              formatSubagentDisplayTitle(child?.title ?? props.title),
            )
      }
      model={props.model}
      providerInstanceId={props.providerInstanceId}
      origin={props.origin}
      modelSelection={props.modelSelection}
      autoModel={props.autoModel}
      provider={props.provider}
      providers={props.providers}
      driver={props.driver}
      elapsed={props.elapsed}
      status={props.status}
      result={props.result}
      progress={props.progress}
      parentThread={parent}
      childThread={child}
      parentProject={parentProject ?? undefined}
      childProject={childProject ?? undefined}
    />
  );
}

/** A same-harness model or effort change. Shows only what changed. */
export function ModelSwitchRow(props: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly modelSwitch: OrchestrationV2ModelSwitch;
}) {
  const label = modelSwitchLabel(props.modelSwitch, props.providers);
  return label === null ? null : <TimelineSystemDivider label={label} />;
}

export function HandoffRow(props: {
  readonly endpoints: HandoffEndpoints;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly pending?: boolean;
  readonly failed?: boolean;
  /** Who wrote the brief that came along, once delivered. */
  readonly brief?: OrchestrationV2HandoffBriefSource | undefined;
  /** A pending handoff names its brief writer here and lets it change before the send. */
  readonly briefEnvironmentId?: EnvironmentId | undefined;
}) {
  const { from: fromEndpoints, to } = props.endpoints;
  const leaving = fromEndpoints.at(-1);
  return (
    <TimelineSystemDivider
      label={props.pending ? "Context handoff pending" : "Context handoff"}
      icon={ArrowRightLeftIcon}
      showDetailSeparator={false}
      tone={props.failed ? "danger" : "neutral"}
      detail={
        <span className="inline-flex min-w-0 flex-wrap items-center justify-center gap-1.5">
          {fromEndpoints.map((endpoint, index) => (
            <span
              key={`${endpoint.instanceId}:${endpoint.model ?? ""}`}
              className="inline-flex min-w-0 items-center"
            >
              <HandoffEndpoint
                providers={props.providers}
                side={endpoint}
                endpoints={props.endpoints}
              />
              {index < fromEndpoints.length - 1 ? (
                <span aria-hidden="true" className="ml-0.5">
                  ,
                </span>
              ) : null}
            </span>
          ))}
          {fromEndpoints.length > 0 ? (
            <ArrowRightIcon aria-hidden="true" className="size-3 shrink-0" />
          ) : null}
          <HandoffEndpoint providers={props.providers} side={to} endpoints={props.endpoints} />
          {props.pending && props.briefEnvironmentId !== undefined && leaving !== undefined ? (
            <HandoffBriefMenu
              environmentId={props.briefEnvironmentId}
              providers={props.providers}
              leaving={leaving}
            />
          ) : null}
          {props.brief === undefined ? null : (
            <span className="truncate">
              with a brief from{" "}
              {handoffModelLabel(
                props.providers,
                props.brief.providerInstanceId,
                props.brief.model,
              )}
            </span>
          )}
        </span>
      }
    />
  );
}

function HandoffEndpoint(props: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly side: HandoffEndpoints["from"][number];
  readonly endpoints: HandoffEndpoints;
}) {
  const { instanceId, model } = props.side;
  const entry = getProviderInstanceEntry(props.providers, instanceId);
  const label = handoffSideLabel(props.providers, props.side, props.endpoints);
  const labelColor = providerTextColor(entry?.driverKind ?? ProviderDriverKind.make(instanceId));
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            tabIndex={0}
            className="inline-flex min-w-0 items-center gap-1 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <ProviderInstanceIcon
              model={model}
              driverKind={entry?.driverKind ?? ProviderDriverKind.make(instanceId)}
              displayName={entry?.displayName ?? instanceId}
              acpRegistryAgentId={entry?.acpRegistryAgentId}
              acpRegistryIconUrl={entry?.acpRegistryIconUrl}
              iconClassName="size-3"
            />
            <span
              className={cn("truncate font-medium", labelColor.className)}
              style={labelColor.style}
            >
              {label}
            </span>
          </span>
        }
      />
      <TooltipPopup>
        {entry?.displayName ?? instanceId} · {handoffModelLabel(props.providers, instanceId, model)}
      </TooltipPopup>
    </Tooltip>
  );
}
