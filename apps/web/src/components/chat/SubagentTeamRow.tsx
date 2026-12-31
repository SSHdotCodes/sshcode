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
 * The name and live progress share a column. A change of state never changes
 * the row's height or moves another member while the team works.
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
  const errorInPanel =
    opensInPlace && open && line.tone === "failed" && line.detail === props.inline?.output;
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
      {/* Each line has its own room: a long model name below never cuts the name above it. */}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex items-center gap-3">
          <span
            className="min-w-0 flex-1 truncate font-medium text-foreground/90"
            {...threadFindEntryProps(props.titleEntryId)}
          >
            {props.title}
          </span>
          <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
            {props.elapsed}
          </span>
        </span>
        <span className="flex items-center gap-3 text-2xs leading-3.5 text-muted-foreground">
          <span className="min-w-0 flex-1 truncate" data-subagent-line>
            {line.lead === null ? null : (
              <span
                className={cn(
                  "font-medium",
                  line.tone === "needs-you" && "text-warning-foreground",
                  line.tone === "failed" && "text-destructive",
                )}
              >
                {line.lead}
                {errorInPanel || line.detail === null ? null : " · "}
              </span>
            )}
            {errorInPanel ? null : (
              <span {...threadFindEntryProps(props.detailEntryId)}>{line.detail}</span>
            )}
          </span>
          <span className="max-w-3/10 shrink-0 truncate @max-2xs/team:hidden">{props.facts}</span>
        </span>
      </span>
    </>
  );
  const className = "flex h-9 w-full min-w-0 items-center gap-3 rounded-lg px-3 text-left text-xs";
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
          <SubagentInlinePanel
            details={props.inline!}
            status={props.status}
            detailEntryId={errorInPanel ? props.detailEntryId : undefined}
          />
        </div>
      ) : null}
    </div>
  );
}
