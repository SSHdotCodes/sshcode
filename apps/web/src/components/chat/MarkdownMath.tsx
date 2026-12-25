import { lazyChunk } from "~/lib/lazyWithPreload";
import { memo, Suspense } from "react";
import { RenderErrorBoundary } from "../RenderErrorBoundary";

const MathTypeset = lazyChunk(() => import("./MathTypeset"));

export const MarkdownMath = memo(function MarkdownMath({
  tex,
  source,
  display,
}: {
  tex: string;
  source: string;
  display: boolean;
}) {
  const fallback = <span className="whitespace-pre-wrap">{source}</span>;
  // A grid that scrolls keeps the formula on the text's baseline, which an inline block does not.
  // KaTeX draws up to 2 px outside its own box, so that much room keeps scrollbars away.
  return (
    <span
      className={
        display
          ? "my-2 block max-w-full overflow-x-auto"
          : "-m-0.5 inline-grid max-w-full overflow-x-auto overflow-y-hidden p-0.5"
      }
      dir="ltr"
      data-markdown-math={display ? "display" : "inline"}
      data-markdown-copy={source}
      role="group"
      aria-label={display ? "Display equation" : "Inline equation"}
    >
      <RenderErrorBoundary resetKeys={[tex]} fallback={fallback}>
        <Suspense fallback={fallback}>
          <MathTypeset tex={tex} display={display} fallback={fallback} />
        </Suspense>
      </RenderErrorBoundary>
    </span>
  );
});
