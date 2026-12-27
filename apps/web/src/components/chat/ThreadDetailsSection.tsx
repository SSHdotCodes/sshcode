import { PlusIcon } from "lucide-react";
import { type ComponentProps, type ReactNode, useId } from "react";

import { cn } from "../../lib/utils";
import { THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS } from "./threadDetailsPanelStyles";

/** Sections share header and content insets in both the sidebar and popover. */
export function ThreadDetailsSection({
  headingId: headingPrefix,
  title,
  actions,
  separated = true,
  showHeading = true,
  children,
  ...props
}: Omit<ComponentProps<"section">, "className" | "style" | "title" | "aria-labelledby"> & {
  headingId: string;
  title: string;
  actions?: ReactNode;
  separated?: boolean;
  showHeading?: boolean;
}) {
  // Other chats' panels can stay mounted while this one is visible.
  const headingId = `${headingPrefix}-${useId()}`;
  return (
    <section
      {...props}
      aria-labelledby={showHeading ? headingId : undefined}
      aria-label={showHeading ? undefined : title}
      className={cn("px-2 pt-2 pb-2.5", separated && "border-t border-border/65")}
    >
      <div
        className={cn(
          // On the rows' own inset, so the heading starts where their icons do.
          "mb-1 flex min-h-8 min-w-0 items-center justify-between gap-2 px-2.5",
          !showHeading && "hidden",
        )}
      >
        <h3
          id={headingId}
          className="min-w-0 truncate text-2xs font-medium text-muted-foreground select-none"
        >
          {title}
        </h3>
        {actions ? <div className="flex shrink-0 items-center gap-1">{actions}</div> : null}
      </div>
      {children}
    </section>
  );
}

/**
 * What a section keeps behind its fold. The card leaves an opened fold out of its
 * fitting height, so asking for more never folds the rest of the card away.
 */
export function ThreadDetailsFoldBody({
  subgrid = false,
  children,
}: {
  /** Keeps the rows on the columns of the grid the fold sits in. */
  subgrid?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      data-thread-details-fold-body
      className={cn(
        "transition-[opacity,translate] duration-140 ease-drawer starting:opacity-0 starting:-translate-y-1 motion-reduce:transition-none motion-reduce:starting:opacity-100 motion-reduce:starting:translate-y-0",
        subgrid && "col-span-full grid grid-cols-subgrid",
      )}
    >
      {children}
    </div>
  );
}

/** The quiet last row of a paged list. */
export function ThreadDetailsShowMore({ count, onClick }: { count: number; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex h-8 w-full cursor-pointer items-center rounded-lg ${THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS} text-sm font-medium text-muted-foreground transition-[background-color,color,scale] duration-100 ease-out motion-reduce:transition-none hover:bg-black/[0.055] hover:text-foreground/80 active:scale-[0.99] motion-reduce:active:scale-100 dark:hover:bg-white/[0.075]`}
    >
      <PlusIcon aria-hidden className="size-4 shrink-0" />
      Show {count} more
    </button>
  );
}
