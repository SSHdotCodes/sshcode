import type { ResizableWidthHandlers } from "~/hooks/useResizableWidth";
import { cn } from "~/lib/utils";

interface Props {
  handlers: ResizableWidthHandlers;
  /** -1 while the panel is closed. */
  tabIndex: 0 | -1;
  className?: string;
}

/** Fine pointers stay inside the panel so the chat scrollbar remains reachable. */
export function RightPanelResizeHandle({ handlers, tabIndex, className }: Props) {
  return (
    <div
      role="separator"
      tabIndex={tabIndex}
      aria-label="Resize side panel"
      aria-orientation="vertical"
      className={cn(
        "group absolute inset-y-0 left-0 z-40 w-1 cursor-col-resize touch-none select-none outline-none any-pointer-coarse:w-2",
        className,
      )}
      {...handlers}
    >
      <span
        aria-hidden
        className="pointer-events-none absolute inset-y-0 left-0 w-px -translate-x-1/2 bg-transparent transition-colors duration-150 group-hover:bg-border group-focus-visible:w-1 group-focus-visible:translate-x-0 group-focus-visible:bg-ring group-active:bg-primary/60"
      />
    </div>
  );
}
