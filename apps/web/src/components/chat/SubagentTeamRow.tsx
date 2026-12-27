import type { SubagentLine } from "@t3tools/client-runtime/state/subagent-display";
import type {
  OrchestrationV2TurnItemStatus,
  ProviderDriverKind,
  ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import { ThreadHoverCardPopup } from "../ThreadHoverCard";
import { Tooltip, TooltipTrigger } from "../ui/tooltip";
import {
  hasSubagentInlineDetails,
  type SubagentInlineDetails,
  SubagentInlinePanel,
  useSubagentInlineOpen,
} from "./SubagentCard";
import { threadFindEntryProps } from "./threadFindHighlights";
import { ThreadRelationshipIcon } from "./ThreadRelationshipIcon";

/**
 * One member of a team as a plain line: its logo, name, what it is doing or what came of it,
 * model and time. Names line up under the team's own, and every member is one line in every
 * state, so an opened team reads as a table and never moves while they work.
 */
export function SubagentTeamRow(props: {
  readonly title: string;
  readonly line: SubagentLine;
  /** What find in chat counts the title for, and the line's detail once that is the result. */
  readonly titleEntryId?: string | undefined;
  readonly detailEntryId?: string | undefined;
  readonly status: OrchestrationV2TurnItemStatus | null;
  readonly statusLabel: string;
  readonly model: string | null;
  readonly driver: ProviderDriverKind;
  readonly provider: ServerProvider | undefined;
  /** The model, and the computer when it is not this one. */
  readonly facts: string;
  readonly elapsed: ReactNode;
  readonly threadId: ThreadId | null;
  readonly onOpenThread: (threadId: ThreadId) => void;
  /** A harness's own subagent has no chat: its row opens in place to its task and words. */
  readonly inline?: SubagentInlineDetails | undefined;
  readonly trailing: ReactNode;
  /** The hover card. */
  readonly children: ReactNode;
}) {
  const { line, threadId } = props;
  const [open, setOpen] = useSubagentInlineOpen(props.inline);
  const opensInPlace = threadId === null && hasSubagentInlineDetails(props.inline);
  const content = (
    <>
      {/* As wide as the team mark above, so the logos and names line up with it. */}
      <span className="flex w-7 shrink-0 justify-center">
        <ThreadRelationshipIcon
          model={props.model}
          driver={props.driver}
          provider={props.provider}
          status={props.status}
          needsYou={line.tone === "needs-you"}
        />
      </span>
      {/* A narrow row keeps the name whole and one word of state; its card has the rest. */}
      <span
        className="w-2/5 min-w-0 shrink-0 truncate font-medium text-foreground/90 @max-sm/team:w-auto @max-sm/team:flex-1"
        {...threadFindEntryProps(props.titleEntryId)}
      >
        {props.title}
      </span>
      <span
        className="min-w-0 flex-1 truncate text-muted-foreground @max-sm/team:flex-none"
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
            {line.detail === null ? null : <span className="@max-sm/team:hidden"> · </span>}
          </span>
        )}
        <span className="@max-sm/team:hidden" {...threadFindEntryProps(props.detailEntryId)}>
          {line.detail}
        </span>
      </span>
      <span className="hidden max-w-40 shrink-0 truncate text-2xs text-muted-foreground @lg/team:inline">
        {props.facts}
      </span>
      <span className="w-14 shrink-0 text-end text-2xs text-muted-foreground tabular-nums @max-sm/team:w-auto">
        {props.elapsed}
      </span>
    </>
  );
  const className =
    "flex h-8.5 w-full min-w-0 items-center gap-3 rounded-lg px-3 text-left text-xs";
  const pressable =
    "cursor-pointer transition-colors duration-120 ease-out hover:bg-accent/45 active:bg-accent/60 motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70";
  const row = (
    <div
      className="@container/team group/subagent-row flex min-w-0 items-center"
      data-subagent-team-row
    >
      <Tooltip>
        <TooltipTrigger
          delay={400}
          render={
            opensInPlace ? (
              <button
                type="button"
                data-scroll-anchor-ignore
                aria-expanded={open}
                aria-label={`${open ? "Hide" : "Show"} ${props.title}'s task and output`}
                aria-description={props.statusLabel}
                onClick={() => setOpen(!open)}
                className={cn(className, pressable)}
              />
            ) : threadId === null ? (
              <div aria-description={props.statusLabel} className={className} />
            ) : (
              <button
                type="button"
                aria-label={`Open ${props.title}`}
                aria-description={props.statusLabel}
                onClick={() => props.onOpenThread(threadId)}
                className={cn(className, pressable)}
              />
            )
          }
        >
          {content}
        </TooltipTrigger>
        <ThreadHoverCardPopup>{props.children}</ThreadHoverCardPopup>
      </Tooltip>
      {props.trailing}
    </div>
  );
  if (!opensInPlace) return row;
  return (
    <div className="min-w-0">
      {row}
      {open ? (
        <div className="px-3 pb-2.5">
          <SubagentInlinePanel details={props.inline!} status={props.status} />
        </div>
      ) : null}
    </div>
  );
}
