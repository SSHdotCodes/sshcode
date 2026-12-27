import {
  Children,
  createContext,
  use,
  useLayoutEffect,
  useRef,
  type ComponentProps,
  type ReactNode,
} from "react";
import { cn } from "../../lib/utils";

const GroupedRows = createContext(false);

/** Groups may span virtualized timeline items. Each part owns its trailing space. */
export function WorkLogBlock({
  layout = "standalone",
  continues = false,
  failed = false,
  children,
}: {
  layout?: "standalone" | "group-header" | "group-content";
  continues?: boolean | undefined;
  failed?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      data-work-log-block={layout}
      data-work-log-continues={continues || undefined}
      data-work-log-failed={failed || undefined}
      className={
        continues || layout === "group-header"
          ? "pb-0"
          : layout === "group-content"
            ? "pb-1"
            : "pb-2"
      }
    >
      {children}
    </div>
  );
}

/**
 * Expanded members nest under their group header on a quiet hairline rail. The
 * rail runs under the header's icon and member icons start where its label does.
 */
export function WorkLogList({
  children,
  virtualized = false,
}: {
  children: ReactNode;
  virtualized?: boolean;
}) {
  return (
    <GroupedRows value>
      {/* A virtual list remounts in the middle of a scroll. Fading in from transparent
          leaves the space under its header blank on both expansion and return. */}
      <div
        className={cn(
          "ms-3.75 mt-0.5 flex min-w-0 flex-col border-l border-border/55 ps-2.5",
          !virtualized && "work-log-reveal",
        )}
      >
        {children}
      </div>
    </GroupedRows>
  );
}

type RowContent = {
  icon?: ReactNode;
  label: ReactNode;
  trailing?: ReactNode;
  wrapLabel?: boolean;
};

function WorkLogLine({
  icon,
  label,
  trailing,
  wrapLabel,
  hover,
  className,
  ...lineProps
}: RowContent & {
  /** The element whose hover brightens the label, when the row is interactive. */
  hover: "row" | "line" | null;
} & ComponentProps<"div">) {
  return (
    <div
      {...lineProps}
      className={cn(
        "flex min-h-6 min-w-0 gap-1.5 text-sm leading-relaxed select-none [&_*]:select-none",
        wrapLabel ? "items-start" : "items-center",
        hover === "line" && "group/work-line",
        className,
      )}
    >
      <div className="flex min-w-0 flex-1 items-baseline gap-1.5">
        {icon ? (
          // Align with the first line's capital letters. Centering line boxes drifts
          // when font ascent/descent rounding changes at fractional browser zoom.
          <span className="relative w-6 shrink-0 leading-0">
            <span className="inline-block size-6 overflow-hidden align-[calc(0.5cap_-_0.75rem)]">
              <span className="flex size-full items-center justify-center">{icon}</span>
            </span>
          </span>
        ) : null}
        <div
          className={cn(
            "min-w-0 flex-1 text-secondary-label",
            hover !== null &&
              "transition-colors duration-100 ease-out motion-reduce:transition-none",
            hover === "row" && "group-hover/timeline-row:text-foreground",
            hover === "line" && "group-hover/work-line:text-foreground",
            !wrapLabel && "truncate [&_*]:whitespace-nowrap",
          )}
        >
          {label}
        </div>
      </div>
      {wrapLabel && trailing ? (
        // A wrapping label tops the row, so center the trailing meta on its first line.
        <span className="flex h-lh shrink-0 items-center">{trailing}</span>
      ) : (
        trailing
      )}
    </div>
  );
}

const rowClassName = "group/timeline-row relative w-full min-w-0 rounded-lg text-left";
const focusClassName =
  "cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70";
const pressClassName =
  "hover:bg-accent/40 active:scale-[0.995] active:bg-accent/55 motion-reduce:active:scale-100";

function useLineFrameClassName() {
  const grouped = use(GroupedRows);
  return cn(
    "rounded-lg px-1 transition-[background-color,color,scale] duration-100 ease-out motion-reduce:transition-none",
    // Grouped rows stay 24 px: the virtualized group list estimates rows at that height.
    grouped ? "py-0" : "py-0.5",
  );
}

// No className/style escape hatch: consumers supply content and behavior, not geometry.
export function WorkLogButton({
  icon,
  label,
  trailing,
  wrapLabel = false,
  ...buttonProps
}: RowContent & Omit<ComponentProps<"button">, "className" | "style" | "children">) {
  const frameClassName = useLineFrameClassName();
  return (
    <button
      {...buttonProps}
      type="button"
      className={cn(rowClassName, frameClassName, focusClassName, pressClassName)}
    >
      <WorkLogLine
        icon={icon}
        label={label}
        trailing={trailing}
        wrapLabel={wrapLabel}
        hover="row"
      />
    </button>
  );
}

/**
 * Div-based disclosure supports selectable detail and nested actions in an entry.
 * Hover and press paint only the line, so reading or selecting open detail stays still.
 * The line alone is the control, too: a screen reader reads what is inside a button only as
 * its label, so the detail stands beside it.
 */
export function WorkLogRow({
  icon,
  label,
  trailing,
  wrapLabel = false,
  children,
  role,
  tabIndex,
  onClick,
  onKeyDown,
  "aria-label": ariaLabel,
  "aria-expanded": ariaExpanded,
  ...rowProps
}: RowContent & Omit<ComponentProps<"div">, "className" | "style">) {
  const interactive = onClick !== undefined;
  const frameClassName = useLineFrameClassName();
  return (
    <div {...rowProps} className={rowClassName}>
      <WorkLogLine
        role={role}
        tabIndex={tabIndex}
        onClick={onClick}
        onKeyDown={onKeyDown}
        aria-label={ariaLabel}
        aria-expanded={ariaExpanded}
        icon={icon}
        label={label}
        trailing={trailing}
        wrapLabel={wrapLabel}
        hover={interactive ? "line" : null}
        className={cn(frameClassName, interactive && [focusClassName, pressClassName])}
      />
      {/* Detail keeps the row's inset, so it lines up with the label column. */}
      {Children.toArray(children).length > 0 ? <div className="px-1">{children}</div> : null}
    </div>
  );
}

/** Distance from the end, in px, that still counts as reading the newest text. */
const LIVE_EDGE_PX = 4;

export function WorkLogDetails({
  children,
  kind = "text",
  followLive = false,
}: {
  children: ReactNode;
  kind?: "text" | "panel" | "media";
  /** Keep streamed text in view. Scrolling up pauses this until the reader returns to the end. */
  followLive?: boolean;
}) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const atLiveEdgeRef = useRef(true);
  // No deps: each streamed chunk re-renders this, and pinning before paint
  // shows the new text without a visible jump.
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (followLive && atLiveEdgeRef.current && scroller) {
      scroller.scrollTop = scroller.scrollHeight;
    }
  });
  return (
    <div
      ref={scrollerRef}
      onScroll={(event) => {
        const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
        atLiveEdgeRef.current = scrollHeight - scrollTop - clientHeight <= LIVE_EDGE_PX;
      }}
      className={cn(
        "work-log-reveal cursor-auto",
        kind === "text"
          ? "ms-7 flex max-h-96 flex-col gap-3 overflow-auto px-0.5 py-1 select-text"
          : kind === "panel"
            ? "ms-7.5 mt-0.5 mb-1.5 pb-2"
            : "mt-1",
      )}
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
    >
      {children}
    </div>
  );
}
