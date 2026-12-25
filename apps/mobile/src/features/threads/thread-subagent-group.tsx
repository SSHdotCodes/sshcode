import { modelIconSource } from "@t3tools/client-runtime/model-makers";
import { SubagentGradeBadge } from "./SubagentGradeBadge";
import { useAtomValue } from "@effect/atom-react";
import { connectionWorkLabel, connectionWorkStatus } from "@t3tools/client-runtime/connection";
import { useShownConnectionPhase } from "../../state/presentation";
import { StackActions, useNavigation } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  formatSubagentDisplayTitle,
  SUBAGENT_GROUP_MIN_SIZE,
  subagentChatsNeedingYou,
  subagentGroupKeepsShown,
  subagentGroupName,
  subagentGroupState,
  summarizeSubagentGroup,
  type SubagentGroupState,
  isResearchSubagent,
  researchReport,
  researchReportPreview,
  researchSources,
} from "@t3tools/client-runtime/state/subagent-display";
import { isActiveSubagentStatus } from "@t3tools/client-runtime/state/subagentRuntime";
import type { EnvironmentId, OrchestrationV2Subagent, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useMemo, type ReactNode } from "react";
import { Pressable, View, type ColorValue } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { SymbolView } from "../../components/AppSymbol";
import { cn } from "../../lib/cn";
import type { ThreadFeedActivity } from "../../lib/threadActivity";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import {
  subagentCardDetail,
  subagentCardElapsed,
  subagentInlineDetails,
  subagentInlineExpansionKey,
} from "./subagent-card-presentation";
import { SubagentInlinePanel } from "./SubagentInlinePanel";
import { SubagentTeamRing } from "./SubagentTeamRing";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { liveSubagentThreadId, shouldOverlaySubagentStatus } from "./subagentLiveStatus";
import {
  SubagentCardMenu,
  IMAGE_GENERATOR_NATIVE_TYPE,
  ImageGenerationPictures,
  ImageGenerationRow,
  ResearchReport,
  ResearchRow,
  SUBAGENT_TRANSCRIPT_CARD_CLASS_NAME,
  SubagentRow,
} from "./SubagentRow";
import { WorkLogBlock } from "./work-log-layout";
import { useVisibleSecondClock } from "./use-visible-second-clock";

const EMPTY_LIVE_SUBAGENTS = Atom.make<ReadonlyArray<OrchestrationV2Subagent> | undefined>(
  undefined,
).pipe(Atom.withLabel("mobile-subagent-group:no-live"));

function subagentRosterAtom(environmentId: EnvironmentId, threadId: ThreadId | null) {
  if (threadId === null) return EMPTY_LIVE_SUBAGENTS;
  return environmentThreadDetails
    .threadAtom(scopeThreadRef(environmentId, threadId))
    .pipe(Atom.map((thread) => thread?.projection.subagents));
}

function useSubagentRosterAtom(environmentId: EnvironmentId, threadId: ThreadId | null) {
  return useMemo(() => subagentRosterAtom(environmentId, threadId), [environmentId, threadId]);
}

const NO_PARENT_SHELL = Atom.make<EnvironmentThreadShell | null>(null).pipe(
  Atom.withLabel("mobile-subagent-group:no-parent"),
);
const NO_CHILD_INPUTS = Atom.make<ReadonlyArray<EnvironmentThreadShell>>([]).pipe(
  Atom.withLabel("mobile-subagent-group:no-inputs"),
);

/** The parent chat's shell (its open first-subagent ask) and the subagent chats waiting on the owner. */
function useSubagentAttentionAtoms(environmentId: EnvironmentId, threadId: ThreadId | null) {
  return useMemo(() => {
    if (threadId === null) return { shell: NO_PARENT_SHELL, inputs: NO_CHILD_INPUTS };
    const ref = scopeThreadRef(environmentId, threadId);
    return {
      shell: environmentThreadShells.threadShellAtom(ref),
      inputs: environmentThreadShells.childThreadInputsAtom(ref),
    };
  }, [environmentId, threadId]);
}

/** A settled member's share of the group's compact progress mark, by outcome. */
const SUBAGENT_GROUP_PROGRESS: ReadonlyArray<{
  readonly states: ReadonlyArray<SubagentGroupState>;
  readonly className: string;
}> = [
  { states: ["done"], className: "bg-foreground-muted" },
  { states: ["failed"], className: "bg-adaptive-rose-600-400" },
  { states: ["stopped", "idle"], className: "bg-foreground-tertiary" },
];

type AgentTiming = Pick<
  OrchestrationV2Subagent,
  "status" | "startedAt" | "completedAt" | "usageLimitPause"
>;

export function SubagentElapsed({ agents }: { readonly agents: ReadonlyArray<AgentTiming> }) {
  const live = agents.some(
    (agent) => agent.usageLimitPause === undefined && isActiveSubagentStatus(agent.status),
  );
  const nowMs = useVisibleSecondClock(live);
  const elapsed = subagentCardElapsed(agents, nowMs);
  return elapsed ? <Text className="shrink-0 text-xs text-foreground-muted">{elapsed}</Text> : null;
}

export function ThreadSubagentGroup(props: {
  readonly activities: ReadonlyArray<ThreadFeedActivity>;
  readonly environmentId: EnvironmentId;
  readonly anchorKey: string;
  readonly expandedRows: Readonly<Record<string, boolean>>;
  readonly iconSubtleColor: ColorValue;
  readonly onToggleRow: (rowId: string, anchorKey: string) => void;
  /** Shows a picture a subagent made, the way the feed shows pictures an agent opened. */
  readonly renderImage?: (image: {
    href: string;
    alt: string | null;
    title: string | null;
  }) => ReactNode;
}) {
  const navigation = useNavigation();
  const openLink = useOpenPullRequest();
  const members = props.activities.flatMap(({ id, projectedItem }) =>
    projectedItem.item.type === "subagent"
      ? [
          {
            rowId: id,
            item: projectedItem.item,
            visibility: projectedItem.visibility,
            threadId: projectedItem.item.threadId,
          },
        ]
      : [],
  );
  const liveThreadId = liveSubagentThreadId(members);
  // Inherited cards keep the source thread id. Subscribing to it would paint
  // that chat's live agents into this one.
  const rosterAtom = useSubagentRosterAtom(props.environmentId, liveThreadId);
  const liveAgents = useAtomValue(rosterAtom);
  const attention = useSubagentAttentionAtoms(props.environmentId, liveThreadId);
  const needingYou = subagentChatsNeedingYou(useAtomValue(attention.inputs));
  const agents = members.map((member) => {
    const item = member.item;
    const live = shouldOverlaySubagentStatus(member, liveThreadId)
      ? liveAgents?.find((agent) => agent.id === item.subagentId)
      : undefined;
    const usageLimitPause = live === undefined ? item.usageLimitPause : live.usageLimitPause;
    const status = live?.status ?? item.status;
    const state = subagentGroupState(
      status,
      item.childThreadId !== null && needingYou.has(item.childThreadId),
      usageLimitPause,
    );
    return {
      ...item,
      id: item.subagentId,
      item,
      rowId: member.rowId,
      prompt: live?.prompt ?? item.prompt,
      status,
      usageLimitPause,
      state,
      keepsShown: subagentGroupKeepsShown(state),
      startedAt: live?.startedAt ?? item.startedAt,
      completedAt: live?.completedAt ?? item.completedAt,
      result: live?.result ?? item.result,
      progress: live?.progress ?? item.progress,
      model: live?.model ?? live?.modelSelection?.model ?? null,
      modelSelection: live?.modelSelection,
      remote: live?.remote,
      nativeType: live?.nativeType,
      role: live?.role,
      imagePaths: live?.imagePaths,
    };
  });
  const connectionPhase = useShownConnectionPhase(props.environmentId);
  const config = useEnvironmentServerConfig(props.environmentId);
  const summary = summarizeSubagentGroup(agents);
  const working = summary.tally.working > 0;
  const needsYou = summary.tally["needs-you"] > 0;
  const connectionStatus = working || needsYou ? connectionWorkStatus(connectionPhase) : null;
  // A pair stays as its two cards; a burst folds under one row.
  const grouped = agents.length >= SUBAGENT_GROUP_MIN_SIZE;
  const label = `${agents.length} subagents`;
  const name = grouped
    ? subagentGroupName(
        agents.map((agent) => formatSubagentDisplayTitle(agent.title ?? "Subagent")),
      )
    : null;
  const expanded = props.expandedRows[props.anchorKey] ?? false;
  const shown = !grouped || expanded ? agents : agents.filter((agent) => agent.keepsShown);
  return (
    <WorkLogBlock>
      {grouped ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={[
            label,
            name,
            connectionStatus ? connectionWorkLabel(connectionStatus) : summary.label,
          ]
            .filter(Boolean)
            .join(", ")}
          accessibilityState={{ expanded }}
          accessibilityHint={expanded ? "Folds the subagents into one row" : "Shows every subagent"}
          onPress={() => props.onToggleRow(props.anchorKey, props.anchorKey)}
          // The card's own frame and avatar size, so the mark lines up with the members' avatars.
          className="min-h-[44px] flex-row items-center gap-[10px] rounded-xl border-continuous border border-transparent px-2.5 py-1.5 active:bg-subtle"
        >
          <SubagentTeamRing
            members={agents.map((agent) => {
              const provider = config?.providers.find(
                (provider) => provider.instanceId === agent.item.providerInstanceId,
              );
              return {
                key: agent.item.id,
                driver: agent.item.driver,
                model: modelIconSource(agent.model, provider),
                iconUrl: provider?.iconUrl,
                settled: agent.state !== "working" && agent.state !== "needs-you",
              };
            })}
            working={connectionStatus === null && working}
            needsYou={connectionStatus === null && needsYou}
          />
          <View className="min-w-0 flex-1 gap-0.5">
            <View className="min-w-0 flex-row items-baseline gap-2">
              <Text numberOfLines={1} className="min-w-0 flex-1 text-sm text-foreground-muted">
                <Text className="font-t3-medium text-sm text-foreground">{label}</Text>
                {name ? ` · ${name}` : null}
              </Text>
              {connectionStatus === null ? <SubagentElapsed agents={agents} /> : null}
            </View>
            <View className="min-w-0 flex-row items-center gap-2">
              <Text numberOfLines={1} className="min-w-0 flex-1 text-xs text-foreground-muted">
                {connectionStatus
                  ? connectionWorkLabel(connectionStatus)
                  : summary.counts.map(({ state, label: count }, index) => (
                      <Text
                        key={state}
                        className={cn(
                          "text-xs",
                          state === "needs-you" && "font-t3-medium text-adaptive-amber-700-400",
                          state === "working" && "text-adaptive-sky-600-400",
                          state === "failed" && "text-adaptive-rose-600-400",
                        )}
                      >
                        {index > 0 ? <Text className="text-foreground-tertiary"> · </Text> : null}
                        {count}
                      </Text>
                    ))}
              </Text>
              <View className="h-1 w-10 shrink-0 flex-row overflow-hidden rounded-full bg-subtle-strong">
                {SUBAGENT_GROUP_PROGRESS.map(({ states, className }) => {
                  const count = states.reduce((total, state) => total + summary.tally[state], 0);
                  return count === 0 ? null : (
                    <View
                      key={className}
                      className={className}
                      style={{ width: `${(count / agents.length) * 100}%` }}
                    />
                  );
                })}
              </View>
            </View>
          </View>
          <SymbolView
            name={expanded ? "chevron.up" : "chevron.down"}
            size={12}
            tintColor={props.iconSubtleColor}
          />
        </Pressable>
      ) : null}
      {shown.length > 0 ? (
        // Nested cards hang from a rule under the team mark.
        <View className={cn("mb-1 gap-1.5", grouped && "ml-6 border-l border-border-subtle pl-2")}>
          {shown.map((agent) => {
            const threadId = agent.childThreadId;
            const report = isResearchSubagent(agent)
              ? researchReport(agent.status, agent.result)
              : null;
            const research = isResearchSubagent(agent)
              ? { sources: researchSources(report), preview: researchReportPreview(report) }
              : null;
            const isImageGenerator = agent.nativeType === IMAGE_GENERATOR_NATIVE_TYPE;
            const inline = research || isImageGenerator ? null : subagentInlineDetails(agent);
            const inlineKey = subagentInlineExpansionKey(agent.rowId);
            const inlineExpanded =
              inline === null ? undefined : props.expandedRows[inlineKey] === true;
            return (
              <View
                key={agent.item.id}
                className={inline ? SUBAGENT_TRANSCRIPT_CARD_CLASS_NAME : undefined}
              >
                <SubagentCardMenu
                  environmentId={props.environmentId}
                  taskId={agent.id}
                  origin={agent.origin}
                >
                  <Pressable
                    accessible
                    accessibilityRole={threadId !== null ? "link" : inline ? "button" : undefined}
                    accessibilityState={inline === null ? undefined : { expanded: inlineExpanded }}
                    accessibilityHint={
                      threadId !== null
                        ? "Opens this subagent's chat"
                        : inline
                          ? "Shows the subagent's task and output"
                          : "Provider-managed subagent"
                    }
                    disabled={threadId === null && inline === null}
                    onPress={() => {
                      // Push, not navigate: navigate reuses this Thread route, so back
                      // would skip the parent thread.
                      if (threadId !== null)
                        navigation.dispatch(
                          StackActions.push("Thread", {
                            environmentId: String(
                              agent.remote?.environmentId ?? props.environmentId,
                            ),
                            threadId: String(threadId),
                          }),
                        );
                      else if (inline !== null) props.onToggleRow(inlineKey, props.anchorKey);
                    }}
                    className={inline ? undefined : SUBAGENT_TRANSCRIPT_CARD_CLASS_NAME}
                  >
                    {research && agent.usageLimitPause === undefined ? (
                      <ResearchRow
                        environmentId={props.environmentId}
                        subagent={agent}
                        title={agent.title ?? "Research"}
                        status={agent.status}
                        pages={research.sources.pages}
                        elapsed={<SubagentElapsed agents={[agent]} />}
                        canOpenThread={threadId !== null}
                      />
                    ) : isImageGenerator && agent.usageLimitPause === undefined ? (
                      <ImageGenerationRow
                        environmentId={props.environmentId}
                        subagent={agent}
                        title={agent.title ?? "Image generation"}
                        status={agent.status}
                        imageCount={agent.imagePaths?.length ?? 0}
                        elapsed={<SubagentElapsed agents={[agent]} />}
                        canOpenThread={threadId !== null}
                      />
                    ) : (
                      <SubagentRow
                        needsYou={agent.state === "needs-you"}
                        environmentId={props.environmentId}
                        subagent={agent}
                        inlineExpanded={inlineExpanded}
                        elapsed={<SubagentElapsed agents={[agent]} />}
                        grade={
                          <>
                            <SubagentGradeBadge
                              environmentId={props.environmentId}
                              taskId={agent.id}
                              origin={agent.origin}
                              status={agent.status}
                            />
                          </>
                        }
                      />
                    )}
                  </Pressable>
                </SubagentCardMenu>
                {inline && inlineExpanded ? <SubagentInlinePanel details={inline} /> : null}
                {research && agent.usageLimitPause === undefined ? (
                  <ResearchReport
                    working={isActiveSubagentStatus(agent.status)}
                    progress={subagentCardDetail(agent.progress ?? null)}
                    preview={research.preview}
                    failure={
                      agent.status === "failed"
                        ? subagentCardDetail(agent.result || agent.progress || null)
                        : null
                    }
                    sites={research.sources.sites}
                    onOpenSite={(url) => void openLink(url)}
                  />
                ) : null}
                {isImageGenerator ? (
                  <ImageGenerationPictures
                    imagePaths={agent.imagePaths ?? []}
                    working={isActiveSubagentStatus(agent.status)}
                    renderImage={props.renderImage}
                  />
                ) : null}
              </View>
            );
          })}
        </View>
      ) : null}
    </WorkLogBlock>
  );
}
