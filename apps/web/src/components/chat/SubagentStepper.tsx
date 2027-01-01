import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { nextResult } from "@t3tools/client-runtime/state/subagent-results";
import { subagentSteps } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { memo, type ReactNode, useLayoutEffect, useRef } from "react";

import { usePrivacyLabel } from "../../hooks/usePrivacyMode";
import { openQuestThread } from "../../questBridge";
import { useThreadShellPart, useWorkingSubagents } from "../../state/entities";
import {
  isDeletedResult,
  useSubagentResults,
  placeResultInPane,
  resultWalkState,
} from "../../subagentResults";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

const placeOf = ({ createdAt, environmentId, source, title }: EnvironmentThreadShell) => ({
  title,
  createdAt,
  leadId: source.lineage.relationshipToParent === "subagent" ? source.lineage.parentThreadId : null,
  leadEnvironmentId: source.lineage.parentEnvironmentId ?? environmentId,
});

/** From one result to the next, or around the subagents that are still working. */
export const SubagentStepper = memo(function SubagentStepper({
  environmentId,
  threadId,
  children,
  resultsOnly,
  deleted,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly children?: ReactNode;
  readonly resultsOnly?: boolean;
  readonly deleted?: boolean;
}) {
  const navigate = useNavigate();
  const privateLabel = usePrivacyLabel();
  const results = useSubagentResults({ environmentId, threadId });
  const lead = useLocation({ select: ({ state }) => state.subagentLead });
  const threadKey = scopedThreadKey({ environmentId, threadId });
  const focus = useLocation({
    select: ({ state }) =>
      state.subagentStep?.target === threadKey ? state.subagentStep : undefined,
  });
  const pressed = useRef<HTMLButtonElement>(null);
  const pending = useRef<ScopedThreadRef | null>(null);
  const index =
    results?.findIndex((row) => row.environmentId === environmentId && row.threadId === threadId) ??
    -1;
  // A deletion can leave just this result. Keep the pressed arrow focusable,
  // so another Enter cannot switch to working chats or send a draft.
  const reading = results && index >= 0;
  const place = useThreadShellPart(
    reading || resultsOnly ? null : scopeThreadRef(environmentId, threadId),
    placeOf,
  );
  const working = useWorkingSubagents(
    place === null || place.leadId === null
      ? null
      : scopeThreadRef(place.leadEnvironmentId, place.leadId),
  );
  const steps = reading
    ? {
        position: index + 1,
        count: results.length,
        previous: results.at(index - 1)!,
        next: results[index + 1] ?? results[0]!,
      }
    : place === null
      ? null
      : subagentSteps(working, {
          environmentId,
          threadId,
          title: place.title,
          createdAtMs: Date.parse(place.createdAt),
        });
  const hasSteps = steps !== null;
  useLayoutEffect(() => {
    if (focus && hasSteps) pressed.current?.focus({ preventScroll: true });
  }, [focus, hasSteps]);
  if (steps === null) return children ?? null;
  const step = (
    to: ScopedThreadRef & { readonly title?: string },
    direction: "Previous" | "Next",
  ) => {
    const label = `${direction} ${reading ? "result" : "working subagent"}`;
    const title = privateLabel("Chat", to.threadId, to.title ?? label);
    const Icon = direction === "Next" ? ChevronRightIcon : ChevronLeftIcon;
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              ref={focus?.direction === direction ? pressed : undefined}
              variant="ghost-muted"
              size={reading ? "icon-xs" : "icon-micro"}
              aria-label={title === label ? label : `${label}: ${title}`}
              aria-disabled={steps.count === 1 || undefined}
              onClick={() => {
                // Another click can arrive before the next header mounts.
                const last = pending.current;
                const cursor = reading && last ? results.indexOf(last) : -1;
                const next = reading
                  ? nextResult(
                      results,
                      cursor < 0 ? index : cursor,
                      direction === "Previous" ? -1 : 1,
                      {
                        wrap: true,
                        deleted: isDeletedResult,
                        removed: deleted ? results[index] : undefined,
                      },
                    )
                  : undefined;
                const started =
                  !reading && last
                    ? working.find(
                        (row) =>
                          row.threadId === last.threadId &&
                          row.environmentId === last.environmentId,
                      )
                    : undefined;
                const target = reading
                  ? next?.row
                  : started
                    ? subagentSteps(working, started)?.[direction === "Next" ? "next" : "previous"]
                    : to;
                if (!target) return;
                if (
                  openQuestThread({
                    ...scopeThreadRef(target.environmentId, target.threadId),
                    title: target === to ? title : privateLabel("Chat", target.threadId, label),
                  })
                )
                  return;
                // Back still leads to where the first one was opened from.
                placeResultInPane(last ?? { environmentId, threadId }, target);
                pending.current = target;
                void navigate({
                  to: "/$environmentId/$threadId",
                  params: buildThreadRouteParams(target),
                  state: {
                    ...(next ? resultWalkState(target, next.rows, lead) : {}),
                    subagentStep: { target: scopedThreadKey(target), direction },
                  },
                  replace: true,
                }).finally(() => {
                  if (pending.current === target) pending.current = null;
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
  // A finished chat keeps its place between working siblings for navigation only.
  const betweenWorkers = !reading && steps.count > working.length;
  const controls = (
    <span
      data-subagent-steps
      role="group"
      aria-label={reading ? "Subagent results" : "Working subagents of this lead"}
      className="inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap text-xs text-muted-foreground tabular-nums [-webkit-app-region:no-drag]"
    >
      {step(steps.previous, "Previous")}
      <span className="@max-[16rem]/trail:sr-only">
        {betweenWorkers ? working.length : `${steps.position} of ${steps.count}`}
        {reading ? "" : " working"}
      </span>
      <span
        aria-hidden
        className={
          steps.count >= 100
            ? "hidden @min-[9rem]/trail:@max-[16rem]/trail:inline"
            : "hidden @min-[7rem]/trail:@max-[16rem]/trail:inline"
        }
      >
        {betweenWorkers ? working.length : `${steps.position}/${steps.count}`}
      </span>
      {step(steps.next, "Next")}
    </span>
  );
  if (resultsOnly) return controls;
  return (
    <span
      data-result-steps
      className="ml-auto flex items-center gap-2 @max-[45rem]/trail:absolute @max-[45rem]/trail:inset-x-0 @max-[45rem]/trail:bottom-0 @max-[45rem]/trail:h-6 @max-[45rem]/trail:justify-between @max-[45rem]/trail:gap-0 @max-[3.75rem]/trail:hidden"
    >
      <span className="min-w-0 truncate @min-[45rem]/trail:@max-[62rem]/trail:group-has-data-parent-breadcrumb-ellipsis/trail:sr-only @max-[13rem]/trail:sr-only">
        {children}
      </span>
      {controls}
    </span>
  );
});
