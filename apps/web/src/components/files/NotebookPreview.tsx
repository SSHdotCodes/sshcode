/* oxlint-disable react/no-array-index-key -- Cells, outputs and table cells have stable positions and may be identical. */
import type { ScopedThreadRef } from "@t3tools/contracts";
import {
  type NotebookCell,
  type NotebookOutput,
  parseNotebook,
} from "@t3tools/shared/notebookPreview";
import { memo, type ReactNode, useEffect, useMemo, useRef, useState } from "react";

import ChatMarkdown from "~/components/ChatMarkdown";
import { Button } from "~/components/ui/button";
import { ScrollArea } from "~/components/ui/scroll-area";
import { useKeptScrollTop } from "~/hooks/useKeptScrollTop";
import { useKeptState } from "~/hooks/useKeptState";
import { cn } from "~/lib/utils";

import { FileSurfaceNotice } from "./fileSurfaceChrome";
import { readNotebookHtml } from "./notebookHtml";

/** Cells are drawn in groups as somebody scrolls. */
const CELLS_IN_GROUP = 20;
/** How close to the last drawn cell the next group is drawn. */
const DRAW_AHEAD = "0px 0px 2000px 0px";
/** A longer output starts folded: a training log must not bury the next cell. */
const FOLDED_LINES = 24;
const FOLDED_CHARACTERS = 6_000;
/** Wide output scrolls by itself, with the quiet bar wide tables in a chat have. */
const SCROLLS_SIDEWAYS =
  "max-w-full overflow-x-auto scrollbar-thumb-border/78 scrollbar-track-transparent [scrollbar-width:thin] [&::-webkit-scrollbar]:h-1.5 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-border/78 [&::-webkit-scrollbar-track]:bg-transparent";

/** Fenced with more backticks than the code itself has anywhere. */
function fencedCode(code: string, language: string): string {
  const longest = Math.max(2, ...(code.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${/^[\w+#.-]+$/.test(language) ? language : "text"}\n${code}\n${fence}`;
}

function TextOutput(props: { readonly text: string; readonly failed?: boolean }) {
  const [whole, setWhole] = useState(false);
  const text = props.text.replace(/^\n+|\s+$/g, "");
  const lines = text.split("\n");
  const long = lines.length > FOLDED_LINES + 6 || text.length > FOLDED_CHARACTERS * 1.2;
  // The end of a traceback names the error; of a log, people read the start.
  const folded = props.failed
    ? lines.slice(-FOLDED_LINES).join("\n").slice(-FOLDED_CHARACTERS)
    : lines.slice(0, FOLDED_LINES).join("\n").slice(0, FOLDED_CHARACTERS);
  return (
    <div className="flex min-w-0 flex-col items-start gap-1">
      <pre
        className={cn(
          "font-mono text-xs leading-relaxed",
          props.failed
            ? "max-w-full break-words whitespace-pre-wrap text-destructive"
            : cn(SCROLLS_SIDEWAYS, "text-muted-foreground"),
        )}
      >
        {long && !whole ? folded : text}
      </pre>
      {long ? (
        <Button
          type="button"
          variant="ghost-muted"
          size="xs"
          className="-ml-2"
          aria-expanded={whole}
          onClick={() => setWhole(!whole)}
        >
          {whole
            ? "Show less"
            : lines.length > FOLDED_LINES
              ? `Show all ${lines.length.toLocaleString()} lines`
              : "Show all"}
        </Button>
      ) : null}
    </div>
  );
}

function HtmlOutput(props: { readonly html: string; readonly text: string }) {
  const { tables, text } = useMemo(() => readNotebookHtml(props.html), [props.html]);
  if (tables.length === 0)
    return text || props.text ? <TextOutput text={text || props.text} /> : <InteractiveOutput />;
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      {tables.map((rows, tableIndex) => (
        <div key={tableIndex} className={SCROLLS_SIDEWAYS}>
          <table className="border-separate border-spacing-0 text-xs">
            <tbody>
              {rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {row.map((cell, cellIndex) => {
                    const Cell = cell.heading ? "th" : "td";
                    return (
                      <Cell
                        key={cellIndex}
                        colSpan={cell.colSpan}
                        rowSpan={cell.rowSpan}
                        className={cn(
                          "max-w-80 border-b border-border/60 px-3 py-1.5 text-left align-top break-words whitespace-pre-wrap tabular-nums",
                          cell.heading && "font-medium",
                        )}
                      >
                        {cell.text}
                      </Cell>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
      {text ? <p className="text-xs text-muted-foreground">{text}</p> : null}
    </div>
  );
}

function InteractiveOutput() {
  return <p className="text-xs text-muted-foreground">This output only shows in Jupyter.</p>;
}

function CellOutput(props: { readonly output: NotebookOutput }) {
  const output = props.output;
  switch (output.kind) {
    case "text":
      return <TextOutput text={output.text} />;
    case "error":
      return <TextOutput text={output.text} failed />;
    case "markdown":
      return <ChatMarkdown text={output.text} cwd={undefined} />;
    case "image":
      return <img src={output.src} alt="Output" className="max-w-full self-start rounded-md" />;
    case "html":
      return <HtmlOutput html={output.html} text={output.text} />;
    case "interactive":
      return <InteractiveOutput />;
  }
}

interface NotebookPlace {
  readonly cwd: string | undefined;
  /** Where the pictures a cell's words name are found. */
  readonly imageBaseDir?: string | undefined;
  readonly threadRef?: ScopedThreadRef | undefined;
}

const CellView = memo(function CellView(props: NotebookPlace & { readonly cell: NotebookCell }) {
  const { cell } = props;
  const code = useMemo(
    () => (cell.kind === "code" ? fencedCode(cell.source, cell.language) : ""),
    [cell],
  );
  if (cell.kind === "markdown")
    return (
      <div className="@min-[36rem]/notebook:pl-12">
        <ChatMarkdown
          text={cell.source}
          cwd={props.cwd}
          imageBaseDir={props.imageBaseDir}
          threadRef={props.threadRef}
        />
      </div>
    );
  if (cell.kind === "raw")
    return (
      <div className="@min-[36rem]/notebook:pl-12">
        <TextOutput text={cell.source} />
      </div>
    );
  return (
    <div className="flex min-w-0 gap-3">
      <div
        aria-label={cell.count === null ? "Not run" : `Run ${cell.count}`}
        className="hidden w-9 shrink-0 pt-3 text-right font-mono text-2xs text-muted-foreground tabular-nums @min-[36rem]/notebook:block"
      >
        {cell.count ?? ""}
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        {cell.source.trim() ? <ChatMarkdown text={code} cwd={undefined} /> : null}
        {cell.outputs.length > 0 ? (
          <div className="flex min-w-0 flex-col gap-3 px-3.5 pb-1">
            {cell.outputs.map((output, index) => (
              <CellOutput key={index} output={output} />
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
});

/** Stands after the last drawn cell. A new one per group also fills a view the first cells don't. */
function DrawMore(props: { readonly next: number; readonly onDraw: (groups: number) => unknown }) {
  const { next, onDraw } = props;
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = ref.current!;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) onDraw(next);
      },
      { root: element.closest('[data-slot="scroll-area-viewport"]'), rootMargin: DRAW_AHEAD },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [next, onDraw]);
  return <div ref={ref} aria-hidden className="h-px" />;
}

/** A Jupyter notebook to read: its words, code and what the code showed. Nothing in it runs. */
export function NotebookPreview(
  props: NotebookPlace & {
    readonly name: string;
    readonly text: string;
    readonly placeKey: string | null;
    /** Shown instead when the file is not a notebook after all. */
    readonly source: ReactNode;
  },
) {
  const keptScrollTop = useKeptScrollTop(props.placeKey);
  const notebook = useMemo(() => parseNotebook(props.text), [props.text]);
  // Kept like the scroll position, which needs the cells it was left at.
  const [drawn, setDrawn] = useKeptState(`notebook-cells:${props.placeKey}`, 1);
  if (notebook === null)
    return (
      <>
        <FileSurfaceNotice>
          This can&apos;t be read as a notebook. Here is its source.
        </FileSurfaceNotice>
        {props.source}
      </>
    );
  const { cells, complete } = notebook;
  const shown = drawn * CELLS_IN_GROUP;
  return (
    <ScrollArea ref={keptScrollTop} className="min-h-0 flex-1">
      <article aria-label={props.name} className="@container/notebook mx-auto max-w-4xl px-6 py-5">
        <div className="flex min-w-0 flex-col gap-4">
          {cells.slice(0, shown).map((cell, index) => (
            <CellView
              key={index}
              cell={cell}
              cwd={props.cwd}
              imageBaseDir={props.imageBaseDir}
              threadRef={props.threadRef}
            />
          ))}
          {cells.length === 0 ? (
            <p className="text-sm text-muted-foreground">This notebook is empty.</p>
          ) : null}
          {shown < cells.length ? (
            <DrawMore key={drawn} next={drawn + 1} onDraw={setDrawn} />
          ) : complete ? null : (
            <p className="text-xs text-muted-foreground">
              The rest doesn&apos;t fit in this preview.
            </p>
          )}
        </div>
      </article>
    </ScrollArea>
  );
}
