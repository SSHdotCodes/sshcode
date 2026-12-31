import type { CodeViewItem, FileDiffContentsLoader, FileDiffMetadata } from "@pierre/diffs";
import { useCallback, useEffect, useMemo, useState } from "react";
import { buildFileDiffContentVersion } from "../../lib/diffRendering";
import { canCompareCells, notebookDiff } from "../../lib/notebookDiff";
import { Button } from "../ui/button";

interface Comparison {
  file: FileDiffMetadata;
  /** Null when this file has no cells to compare, undefined until its new version is read. */
  cells: FileDiffMetadata | null | undefined;
  raw: boolean;
}

// The virtualized header is mounted only near the viewport. Opening Changes
// should not fetch the full contents of every notebook in a repository.
function ReadNotebook({
  id,
  file,
  load,
  ready,
  raw,
}: {
  id: string;
  raw: boolean;
  file: FileDiffMetadata;
  load: FileDiffContentsLoader | undefined;
  ready: (id: string, comparison: Comparison) => void;
}) {
  useEffect(() => {
    let current = true;
    void notebookDiff(file, load).then((cells) => {
      if (current) ready(id, { cells, file, raw });
    });
    return () => {
      current = false;
    };
  }, [file, load, ready, id, raw]);
  return null;
}

function NotebookToggle({
  cells,
  raw,
  onToggle,
}: {
  cells: FileDiffMetadata;
  raw: boolean;
  onToggle: () => void;
}) {
  return (
    <>
      {!raw && cells.hunks.length === 0 ? (
        <span className="text-2xs text-muted-foreground">No cell changes</span>
      ) : null}
      <Button
        size="xs"
        variant="outline"
        title={raw ? "Compare notebook cells without outputs" : "Show raw JSON and line comments"}
        onClick={(event) => {
          event.stopPropagation();
          onToggle();
        }}
      >
        {raw ? "Cells" : "Raw"}
      </Button>
    </>
  );
}

export function useNotebookDiffs<A>(
  items: readonly CodeViewItem<A>[] | undefined,
  load: FileDiffContentsLoader | undefined,
  select: ((range: null) => void) | undefined,
) {
  const [books, setBooks] = useState<ReadonlyMap<string, Comparison>>(() => new Map());
  const ready = useCallback((id: string, book: Comparison) => {
    setBooks((previous) => new Map(previous).set(id, book));
  }, []);
  // A viewer can stay mounted across refreshes and comparisons. Release the
  // old patches and never reuse source from an earlier version of this file.
  // Another file's edit or a new theme parses every file again, and the viewer
  // keeps the copy it has of one that reads the same: so do its cells.
  if (books.size) {
    const files = new Map(
      items?.flatMap((item) => (item.type === "diff" ? [[item.id, item.fileDiff] as const] : [])),
    );
    if ([...books].some(([id, book]) => files.get(id) !== book.file)) {
      setBooks(
        new Map(
          [...books].flatMap(([id, book]) => {
            const file = files.get(id);
            if (!file) return [];
            const same =
              file === book.file ||
              buildFileDiffContentVersion(file) === buildFileDiffContentVersion(book.file);
            // One that could not be read gets another try, as the connection may be back.
            const cells = same && book.cells ? book.cells : undefined;
            return [[id, { ...book, file, cells }] as const];
          }),
        ),
      );
    }
  }
  const toggle = (id: string) => {
    select?.(null);
    setBooks((previous) => {
      const book = previous.get(id);
      if (!book?.cells) return previous;
      return new Map(previous).set(id, { ...book, raw: !book.raw });
    });
  };
  const shown = useMemo(
    () =>
      books.size
        ? items?.map((item) => {
            const book = books.get(item.id);
            if (item.type !== "diff" || book?.file !== item.fileDiff || !book.cells || book.raw)
              return item;
            // Source lines are not JSON line numbers. Comments belong only to Raw.
            return {
              ...item,
              fileDiff: book.cells,
              annotations: [],
              version: -(item.version ?? 0) - 1,
            };
          })
        : items,
    [items, books],
  );
  const showingCells = (item: CodeViewItem<A>) =>
    item.type === "diff" && books.get(item.id)?.cells === item.fileDiff;
  function header(item: CodeViewItem<A>) {
    if (!items || item.type !== "diff") return null;
    const { id, fileDiff } = item;
    const book = books.get(id);
    if (book?.cells) {
      return <NotebookToggle raw={book.raw} cells={book.cells} onToggle={() => toggle(id)} />;
    }
    if (book?.cells === null) return null;
    if (item.collapsed || !canCompareCells(fileDiff)) return null;
    return (
      <ReadNotebook
        file={fileDiff}
        load={load}
        id={id}
        ready={ready}
        raw={book?.raw || !!item.annotations?.length}
      />
    );
  }
  return { shown, header, showingCells, toggle, active: books.size > 0 };
}
