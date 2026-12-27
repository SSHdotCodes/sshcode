import type { OrchestrationThreadSearchMatch } from "@t3tools/contracts";
import type { ThreadSearchResultsState } from "@t3tools/client-runtime/state/thread-search";
import { focusThreadSearchSnippet, splitThreadSearchExcerpt } from "@t3tools/shared/threadSearch";
import { ChevronDownIcon, RotateCwIcon } from "lucide-react";

import { useNowMinuteValue } from "../hooks/useNowMinute";
import { formatRelativeTimeLabel } from "../timestampFormat";
import { Spinner } from "~/components/ui/spinner";
import { cn } from "~/lib/utils";

type SearchDetails = Pick<
  OrchestrationThreadSearchMatch,
  "archived" | "activityAt" | "messageCreatedAt"
>;

/** A result outside the loaded list has no chat row to give its time and computer. */
export function threadSearchDetails(
  match: SearchDetails,
  computer: string | undefined,
  now: number,
) {
  const time = match.messageCreatedAt ?? match.activityAt;
  return [match.archived ? "Archived" : null, computer, time && formatRelativeTimeLabel(time, now)]
    .filter(Boolean)
    .join(" · ");
}

export function ThreadSearchMatchDetails(props: {
  readonly match: SearchDetails;
  readonly computer: string | undefined;
  readonly inline?: boolean;
}) {
  const details = useNowMinuteValue((now) => threadSearchDetails(props.match, props.computer, now));
  return props.inline && details ? ` · ${details}` : details;
}

export function HighlightedSearchText(props: {
  readonly text: string;
  readonly query: string;
  readonly correction?: string | undefined;
}) {
  return splitThreadSearchExcerpt(props.text, props.query, props.correction).map((part) =>
    part.highlighted ? (
      <mark
        className="rounded-sm bg-primary/14 px-0.5 font-medium text-foreground dark:bg-primary/22"
        key={part.start}
      >
        {part.text}
      </mark>
    ) : (
      part.text
    ),
  );
}

/** A title-only match has no words to show under the chat's title. */
export function threadSearchMatchHasExcerpt(match: {
  readonly messageId?: string | null;
  readonly matchedModel?: string;
  readonly matchedHarness?: string;
}): boolean {
  return match.messageId !== null || Boolean(match.matchedModel) || Boolean(match.matchedHarness);
}

export function ThreadSearchMatchExcerpt(props: {
  readonly match: Pick<OrchestrationThreadSearchMatch, "source" | "snippet"> & {
    readonly query: string;
    readonly messageId?: string | null;
    readonly matchedModel?: string;
    readonly matchedHarness?: string;
    readonly titleCorrection?: string;
  };
  /** A sidebar row has room for a few words, so the match comes first. */
  readonly compact?: boolean;
}) {
  const { matchedModel, matchedHarness, query, snippet, source, titleCorrection } = props.match;
  if (!threadSearchMatchHasExcerpt(props.match)) return null;
  const context = [matchedHarness, matchedModel].filter(Boolean).join(" · ");
  return (
    <span className="truncate text-xs text-muted-foreground">
      {matchedHarness
        ? "Harness:"
        : matchedModel
          ? "Model:"
          : source === "user"
            ? "You:"
            : props.compact
              ? null
              : "Agent:"}{" "}
      <HighlightedSearchText
        text={
          context ||
          focusThreadSearchSnippet(
            // A heading's marks say nothing in one line of plain text.
            snippet.replace(/(^|\s)#{1,6}\s+/gu, "$1"),
            titleCorrection ?? query,
            props.compact ? 6 : undefined,
          )
        }
        query={query}
        correction={titleCorrection}
      />
    </span>
  );
}

export function ThreadSearchMoreButton(props: {
  readonly pagination: ThreadSearchResultsState["pagination"];
  readonly className?: string;
}) {
  const { pagination, className } = props;
  if (!pagination) return null;
  return (
    <button
      type="button"
      disabled={pagination.isLoading}
      onClick={pagination.loadMore}
      className={cn(
        "mt-0.5 flex h-9 w-full shrink-0 cursor-pointer items-center gap-2 rounded-lg px-2.5 text-left text-xs font-medium text-sidebar-muted-foreground outline-none transition-[background-color,color,scale] duration-120 ease-out motion-reduce:transition-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground active:scale-[0.99] active:bg-sidebar-row-active motion-reduce:active:scale-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:opacity-60",
        className,
      )}
    >
      {pagination.isLoading ? (
        <Spinner size="xs" aria-hidden className="shrink-0" />
      ) : pagination.failed ? (
        <RotateCwIcon aria-hidden className="size-3.5 shrink-0 opacity-75" />
      ) : (
        <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 opacity-75" />
      )}
      <span className="truncate">
        {pagination.isLoading
          ? "Searching more…"
          : pagination.failed
            ? "Could not load more. Try again"
            : "More results"}
      </span>
    </button>
  );
}
