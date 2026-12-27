import { FileDiff } from "@pierre/diffs/react";
import type { HighlighterTypes } from "@pierre/diffs";
import type { FileDiffMetadata } from "@pierre/diffs/types";

import { resolveDiffThemeName, resolveFileDiffPath } from "../../lib/diffRendering";
import { DiffWorkerPoolProvider } from "../DiffWorkerPoolProvider";

export interface InlineDiffProps {
  readonly files: ReadonlyArray<FileDiffMetadata>;
  readonly theme: "light" | "dark";
  readonly preferredHighlighter?: HighlighterTypes;
}

/** The patches inside review comments and expanded file changes. */
export function InlineDiff({ files, theme, preferredHighlighter }: InlineDiffProps) {
  return (
    <DiffWorkerPoolProvider>
      {files.map((fileDiff) => (
        <FileDiff
          key={resolveFileDiffPath(fileDiff)}
          fileDiff={fileDiff}
          options={{
            collapsed: false,
            diffStyle: "unified",
            theme: resolveDiffThemeName(theme),
            ...(preferredHighlighter ? { preferredHighlighter } : {}),
          }}
        />
      ))}
    </DiffWorkerPoolProvider>
  );
}
