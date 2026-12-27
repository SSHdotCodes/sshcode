import { useEffect, useRef } from "react";
import { DiffFileHeaderSkeleton } from "../DiffPanelShell";
import { Button } from "../ui/button";

const LOADING_ROW_WIDTHS = ["medium", "short", "long", "medium"] as const;

/** Load the next batch before the reader reaches the end of the current files. */
export function DiffFileLoadingBoundary({
  load,
  count,
  paused = false,
  onResume,
}: {
  load: () => void;
  count: number;
  paused?: boolean;
  onResume?: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (paused || !ref.current) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) load();
      },
      { rootMargin: "600px" },
    );
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [load, paused]);
  if (paused) {
    return (
      <div
        ref={ref}
        className="flex items-center justify-center border-t border-border/40 px-3 py-2"
      >
        <Button
          type="button"
          variant="ghost"
          size="xs"
          onClick={() => {
            onResume?.();
            load();
          }}
        >
          Load more files ({count.toLocaleString()} remaining)
        </Button>
      </div>
    );
  }
  const rows = LOADING_ROW_WIDTHS.slice(0, Math.min(count, LOADING_ROW_WIDTHS.length));
  return (
    <div ref={ref} role="status" aria-label="Loading diff…">
      {rows.map((titleWidth, index) => (
        <div
          key={`${titleWidth}-${index === 3 ? "tail" : "head"}`}
          aria-hidden
          className="border-b border-border/40"
        >
          <DiffFileHeaderSkeleton titleWidth={titleWidth} />
        </div>
      ))}
    </div>
  );
}
