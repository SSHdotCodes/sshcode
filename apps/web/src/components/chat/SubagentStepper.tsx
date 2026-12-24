import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { subagentSteps, type WorkingSubagent } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { memo } from "react";

import { usePrivacyLabel } from "../../hooks/usePrivacyMode";
import { openQuestThread } from "../../questBridge";
import { useThreadShellPart, useWorkingSubagents } from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

const placeOf = ({ createdAt, environmentId, source, title }: EnvironmentThreadShell) => ({
  title,
  createdAt,
  leadId: source.lineage.relationshipToParent === "subagent" ? source.lineage.parentThreadId : null,
  leadEnvironmentId: source.lineage.parentEnvironmentId ?? environmentId,
});

/** From one working subagent's chat to the next, without a trip through the lead. */
export const SubagentStepper = memo(function SubagentStepper({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const navigate = useNavigate();
  const privateLabel = usePrivacyLabel();
  const place = useThreadShellPart(scopeThreadRef(environmentId, threadId), placeOf);
  const working = useWorkingSubagents(
    place === null || place.leadId === null
      ? null
      : scopeThreadRef(place.leadEnvironmentId, place.leadId),
  );
  const steps =
    place === null
      ? null
      : subagentSteps(working, {
          environmentId,
          threadId,
          title: place.title,
          createdAtMs: Date.parse(place.createdAt),
        });
  if (steps === null) return null;
  const step = (to: WorkingSubagent, direction: "Previous" | "Next") => {
    const title = privateLabel("Chat", to.threadId, to.title);
    const Icon = direction === "Next" ? ChevronRightIcon : ChevronLeftIcon;
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="ghost-muted"
              size="icon-micro"
              aria-label={`${direction} working subagent: ${title}`}
              onClick={() => {
                if (openQuestThread({ ...scopeThreadRef(to.environmentId, to.threadId), title }))
                  return;
                // Back still leads to where the first one was opened from.
                void navigate({
                  to: "/$environmentId/$threadId",
                  params: buildThreadRouteParams(to),
                  replace: true,
                });
              }}
            />
          }
        >
          <Icon />
        </TooltipTrigger>
        <TooltipPopup side="bottom">{title}</TooltipPopup>
      </Tooltip>
    );
  };
  return (
    <span
      data-subagent-steps
      role="group"
      aria-label="Working subagents of this lead"
      className="inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap text-xs text-muted-foreground tabular-nums [-webkit-app-region:no-drag] @max-md/chat-heading:hidden"
    >
      {step(steps.previous, "Previous")}
      <span>
        {steps.position} of {steps.count}
      </span>
      {step(steps.next, "Next")}
    </span>
  );
});
