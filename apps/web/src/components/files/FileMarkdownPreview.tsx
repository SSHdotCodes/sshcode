import type { ScopedThreadRef } from "@t3tools/contracts";
import { frontMatterAsCode } from "@t3tools/shared/markdownFrontMatter";

import ChatMarkdown, { FilesChangedContext } from "~/components/ChatMarkdown";
import { resolveFileMarkdownBaseDir } from "./FileMarkdownPreview.logic";

export function FileMarkdownPreview(props: {
  readonly cwd: string;
  readonly relativePath: string;
  readonly text: string;
  readonly threadRef: ScopedThreadRef;
  /** Names the last change to the project's files, among them maybe a picture shown here. */
  readonly filesChanged: string | null;
  readonly onTaskListChange?:
    | ((input: { readonly markerOffset: number; readonly checked: boolean }) => void)
    | undefined;
}) {
  return (
    <FilesChangedContext value={props.filesChanged}>
      <ChatMarkdown
        text={frontMatterAsCode(props.text)}
        cwd={props.cwd}
        imageBaseDir={resolveFileMarkdownBaseDir(props.relativePath, props.cwd)}
        threadRef={props.threadRef}
        className="mx-auto max-w-4xl px-6 py-5"
        onTaskListChange={props.onTaskListChange}
      />
    </FilesChangedContext>
  );
}
