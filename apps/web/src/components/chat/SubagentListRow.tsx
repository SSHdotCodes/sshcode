import { AUTO_MODEL_LABEL, currentAutoPick } from "@t3tools/client-runtime/auto-model";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  resolveSubagentMetadata,
  subagentActivityLine,
  subagentAwayLabel,
  subagentLine,
  subagentSilence,
  subagentWaitLine,
  type SubagentNeed,
} from "@t3tools/client-runtime/state/subagent-display";
import type { RuntimeSubagent } from "@t3tools/client-runtime/state/subagentRuntime";
import { isActiveSubagentStatus } from "@t3tools/client-runtime/state/subagentRuntime";
import type {
  EnvironmentId,
  OrchestrationProjectShell,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
  ProviderDriverKind,
  ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import { SquareIcon } from "lucide-react";
import { memo, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import { useProject, useThreadShell } from "../../state/entities";
import { useEnvironment } from "../../state/environments";
import { useNowMinuteValue } from "../../hooks/useNowMinute";
import { useClockTimeFormatter } from "../../hooks/useClockTimeFormatter";
import { usePrivacyLabel } from "../../hooks/usePrivacyMode";
import { RelativeTimeLabel } from "../RelativeTimeLabel";
import { ThreadHoverCardPopup } from "../ThreadHoverCard";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { Spinner } from "../ui/spinner";
import { AgentElapsed } from "./AgentElapsed";
import { SubagentGradeBadge } from "./SubagentGradeBadge";
import { SubagentTooltipContent } from "./SubagentTooltipContent";
import { TellSubagentButton } from "./TellSubagentButton";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadRelationshipIcon } from "./ThreadRelationshipIcon";

/** Two lines in every state, so a row never changes height while its subagent works. */
export const SUBAGENT_LIST_ROW_HEIGHT = 40;

/** A subagent as its lead records it, with what the list needs to reach and stop it. */
export type SubagentListAgent = RuntimeSubagent &
  Pick<
    OrchestrationV2Subagent,
    "threadId" | "origin" | "remote" | "modelSelection" | "autoModel"
  > & {
    readonly driver: ProviderDriverKind;
    readonly providerInstanceId: OrchestrationV2Subagent["providerInstanceId"];
  };

export interface SubagentListRowProps {
  /** The lead's own computer; a subagent elsewhere names its computer. */
  readonly environmentId: EnvironmentId;
  readonly rowEnvironmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly agent: SubagentListAgent | undefined;
  readonly needsYou: SubagentNeed | null;
  /** The status of the row, for the mark on its logo. */
  readonly status: string | null;
  readonly provider: ServerProvider | undefined;
  readonly providers: ReadonlyArray<ServerProvider> | undefined;
  readonly parentThread: Pick<OrchestrationV2ThreadShell, "projectId" | "worktreePath"> | undefined;
  readonly parentProject: Pick<OrchestrationProjectShell, "workspaceRoot"> | undefined;
  readonly missing: boolean;
  readonly onOpen: (threadId: ThreadId) => void;
  /** Absent when it can't be stopped from here. */
  readonly onStop?: ((agent: SubagentListAgent, title: string) => void) | undefined;
  readonly stopping: boolean;
  readonly stopDisabled: boolean;
  /** Its message box opened or closed. */
  readonly onMessagingChange: (open: boolean) => void;
  /** A workflow shares the row with its disclosure, which wraps this one's button. */
  readonly part?: "row" | "primary";
}

const RECORDLESS_STATUSES = new Set(["pending", "running", "waiting", "completed", "failed"]);

function recordlessStatus(status: string | null): RuntimeSubagent["status"] {
  if (status === "cancelled" || status === "interrupted") return status;
  return status !== null && RECORDLESS_STATUSES.has(status)
    ? (status as RuntimeSubagent["status"])
    : "idle";
}

const TRAILING_HIDDEN =
  "group-hover:opacity-0 group-focus-within:opacity-0 pointer-coarse:opacity-0 [@media(hover:none)]:opacity-0 group-has-data-popup-open:opacity-0";

/** The row's button: logo, name and time on one line, model and what it is doing on the next. */
export function SubagentListRowLink(
  props: SubagentListRowProps & { readonly hasActions: boolean },
) {
  const { agent, rowEnvironmentId, title } = props;
  const elsewhere = rowEnvironmentId !== props.environmentId;
  const otherComputer = useEnvironment(elsewhere ? rowEnvironmentId : null);
  const label = otherComputer?.label;
  const privateLabel = usePrivacyLabel();
  const computer = label && privateLabel("Computer", rowEnvironmentId, label);
  const childRef = scopeThreadRef(rowEnvironmentId, props.threadId);
  const shell = useThreadShell(childRef);
  // A subagent the lead kept no record of still has its own chat's state and words.
  const status = agent?.status ?? recordlessStatus(props.status);
  const working = isActiveSubagentStatus(status);
  // The lead's own computer being away is said once, above the message box.
  const away =
    props.needsYou === null && agent?.usageLimitPause === undefined
      ? subagentAwayLabel(status, otherComputer?.connection.phase)
      : null;
  const childProject = useProject(
    shell === null ? null : { environmentId: rowEnvironmentId, projectId: shell.source.projectId },
  );
  const model =
    agent?.model ?? agent?.modelSelection?.model ?? shell?.source.modelSelection?.model ?? null;
  const { modelLabel } = resolveSubagentMetadata({
    model,
    modelOptions: agent?.modelSelection?.options,
    provider: props.provider,
  });
  const formatClockTime = useClockTimeFormatter();
  const silence = useNowMinuteValue((now) =>
    working ? (subagentSilence(shell?.source, now, formatClockTime) ?? "") : "",
  );
  const line = subagentLine({
    status,
    needsYou: props.needsYou,
    usageLimitPause: agent?.usageLimitPause,
    away,
    waitLabel: working && shell !== null ? subagentWaitLine(shell) : null,
    activity: working ? silence || subagentActivityLine(shell?.source) : null,
    progress: agent?.progress,
    result: agent?.result ?? agent?.error ?? (working ? null : shell?.source.replyPreview),
  });
  const autoModel = currentAutoPick(agent?.autoModel, model);
  const facts = [model ? modelLabel : null, autoModel ? AUTO_MODEL_LABEL : null, computer ?? null]
    .filter(Boolean)
    .join(" · ");
  const finishedAt = agent?.completedAt ?? shell?.latestRun?.completedAt ?? null;
  const time: ReactNode =
    agent?.usageLimitPause !== undefined || away !== null ? null : working ? (
      agent === undefined ? null : (
        <AgentElapsed agent={agent} compact />
      )
    ) : finishedAt !== null ? (
      <RelativeTimeLabel at={finishedAt} />
    ) : null;
  const content = (
    <>
      <ThreadRelationshipIcon
        model={model}
        driver={agent?.driver ?? props.provider?.driver}
        provider={props.provider}
        status={agent?.usageLimitPause === undefined && away === null ? props.status : null}
        needsYou={props.needsYou !== null}
      />
      <span className="min-w-0 flex-1 text-left">
        <span className="flex min-w-0 items-baseline gap-2">
          <span className="min-w-0 flex-1 truncate leading-4 text-foreground/90">{title}</span>
          {time === null ? null : (
            <span
              className={cn(
                "shrink-0 text-2xs font-normal text-muted-foreground tabular-nums",
                props.hasActions && TRAILING_HIDDEN,
              )}
            >
              {time}
            </span>
          )}
        </span>
        <span
          className="block truncate text-2xs leading-4 font-normal text-muted-foreground"
          data-subagent-line
        >
          {line.lead === null ? null : (
            <span
              className={cn(
                "font-medium",
                line.tone === "needs-you" && "text-warning-foreground",
                line.tone === "failed" && "text-destructive",
              )}
            >
              {line.lead}
            </span>
          )}
          {line.lead !== null && (facts !== "" || line.detail !== null) ? " · " : null}
          {facts}
          {facts !== "" && line.detail !== null ? " · " : null}
          {line.detail === null ? null : (
            <span className="text-muted-foreground">{line.detail}</span>
          )}
        </span>
      </span>
    </>
  );
  const button = (
    <ThreadDetailsControl
      part={props.part ?? "row"}
      className="h-10"
      disabled={props.missing}
      onClick={(event) => {
        // Expanding the finished list can put a different chat under the pointer.
        if (event.detail > 1) return;
        props.onOpen(props.threadId);
      }}
    />
  );
  return (
    <Tooltip>
      <TooltipTrigger delay={400} render={button}>
        {content}
      </TooltipTrigger>
      {agent === undefined ? (
        <TooltipPopup side="left">
          {props.missing ? "This chat is unavailable" : "Open subagent"}
        </TooltipPopup>
      ) : (
        <ThreadHoverCardPopup side="left">
          <SubagentTooltipContent
            title={title}
            model={agent.model}
            providerInstanceId={agent.providerInstanceId}
            origin={agent.origin}
            modelSelection={agent.modelSelection}
            autoModel={autoModel}
            provider={props.provider}
            providers={props.providers}
            driver={agent.driver}
            elapsed={agent.usageLimitPause || away !== null ? null : <AgentElapsed agent={agent} />}
            status={agent.status}
            result={agent.result}
            progress={agent.progress}
            parentThread={props.parentThread}
            childThread={shell?.source}
            parentProject={props.parentProject}
            childProject={childProject ?? undefined}
          />
        </ThreadHoverCardPopup>
      )}
    </Tooltip>
  );
}

/** One subagent in the list: opens its chat, and says or stops something without opening it. */
export const SubagentListRow = memo(function SubagentListRow(props: SubagentListRowProps) {
  const { agent, onStop, title } = props;
  const shell = useThreadShell(scopeThreadRef(props.rowEnvironmentId, props.threadId));
  // A harness's own subagent hears only through its parent, and its chat has a box for that.
  const canTell = agent?.origin === "app_owned" && shell !== null && !props.missing;
  const hasActions = canTell || onStop !== undefined;
  return (
    <li className="group relative flex h-10 items-center rounded-lg" data-subagent-row>
      <div className="min-w-0 flex-1">
        <SubagentListRowLink {...props} hasActions={hasActions} />
      </div>
      {agent ? (
        <SubagentGradeBadge
          environmentId={props.environmentId}
          taskId={agent.id as OrchestrationV2Subagent["id"]}
          origin={agent.origin}
          status={agent.status}
        />
      ) : null}
      {hasActions && agent ? (
        <div className="pointer-events-none absolute top-1 right-1 flex opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-has-data-popup-open:pointer-events-auto group-has-data-popup-open:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100">
          {canTell && shell ? (
            <TellSubagentButton
              child={shell}
              title={title}
              working={isActiveSubagentStatus(agent.status)}
              onOpenChange={props.onMessagingChange}
            />
          ) : null}
          {onStop ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <ThreadDetailsControl
                    size="icon-xs"
                    variant="ghost"
                    part="icon"
                    tone="destructive-hover"
                    aria-label={`Stop subagent ${title}`}
                    disabled={props.stopDisabled}
                    onClick={() => onStop(agent, title)}
                  />
                }
              >
                {props.stopping ? (
                  <Spinner aria-hidden size="xs" />
                ) : (
                  <SquareIcon aria-hidden className="size-3 fill-current" />
                )}
              </TooltipTrigger>
              <TooltipPopup side="left">Stop subagent</TooltipPopup>
            </Tooltip>
          ) : null}
        </div>
      ) : null}
    </li>
  );
});
