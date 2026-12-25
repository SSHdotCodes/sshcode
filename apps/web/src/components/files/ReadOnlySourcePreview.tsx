import { File, type FileOptions, Virtualizer } from "@pierre/diffs/react";
import type { ClipboardEvent } from "react";

import { DiffWorkerPoolProvider } from "~/components/DiffWorkerPoolProvider";
import { useClientSettings } from "~/hooks/useSettings";
import { useResolvedTheme } from "~/hooks/useTheme";
import { resolveDiffThemeName } from "~/lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "~/lib/syntaxHighlighting";

import { FILE_LINK_REVEAL_UNSAFE_CSS } from "./fileSurfaceChrome";
import { selectsEveryMountedRow } from "./mountedRows";
import { useFileLineReveal } from "./useFileLineReveal";

/**
 * Highlighted source for files that cannot be edited: captured attachments,
 * host files outside the workspace and truncated reads. Same surface theme,
 * word-wrap preference and virtualization as the editable workspace file.
 */
export default function ReadOnlySourcePreview(props: {
  readonly name: string;
  readonly text: string;
  readonly cacheKey?: string;
  /** Where to remember the reader's place, for a view without an `onPostRender` that does. */
  readonly placeKey?: string | null;
  readonly onPostRender?: FileOptions<unknown, undefined>["onPostRender"];
}) {
  const resolvedTheme = useResolvedTheme();
  const wordWrap = useClientSettings((settings) => settings.wordWrap);
  const keepPlace = useFileLineReveal(props.name, props.placeKey ?? "", null, 0);
  const onPostRender = props.onPostRender ?? (props.placeKey ? keepPlace : undefined);
  const copyWholeFile = (event: ClipboardEvent<HTMLDivElement>) => {
    const root = event.currentTarget.querySelector("diffs-container")?.shadowRoot;
    if (!root || !selectsEveryMountedRow(root)) return;
    event.clipboardData.setData("text/plain", props.text);
    event.preventDefault();
  };
  return (
    <DiffWorkerPoolProvider>
      <div className="contents" onCopy={copyWholeFile}>
        <Virtualizer
          // Not by its text: a file that grows, such as a log, would start over at its first line.
          key={`${props.name}:${resolvedTheme}`}
          className="file-preview-virtualizer min-h-0 flex-1 overflow-auto"
          config={{ overscrollSize: 600, intersectionObserverMargin: 1200 }}
        >
          <File
            file={{
              name: props.name,
              contents: props.text,
              ...(props.cacheKey ? { cacheKey: props.cacheKey } : {}),
            }}
            options={{
              disableFileHeader: true,
              overflow: wordWrap ? "wrap" : "scroll",
              theme: resolveDiffThemeName(resolvedTheme),
              preferredHighlighter: PREFERRED_HIGHLIGHTER,
              themeType: resolvedTheme,
              unsafeCSS: FILE_LINK_REVEAL_UNSAFE_CSS,
              ...(onPostRender ? { onPostRender } : {}),
            }}
            className="min-h-full"
          />
        </Virtualizer>
      </div>
    </DiffWorkerPoolProvider>
  );
}
