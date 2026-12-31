import { useLayoutEffect, useState } from "react";
import { privacyLabel } from "@t3tools/client-runtime/privacy";
import { usePrivacyMode } from "./usePrivacyMode";
import { FileTree, type FileTreeOptions } from "@pierre/trees";

/**
 * The tree behind a `<FileTree>`, for as long as its panel exists.
 *
 * The library's own hook takes the tree apart as soon as its effects stop. In a chat that is kept
 * behind another one they stop too (`Activity`), so the list that came back still drew its rows,
 * but opened no file and threw once the folders changed. `<FileTree>` lets go of the page by
 * itself, and nothing else outside holds the tree, so it needs no end of its own.
 */
export function useFileTreeModel(options: FileTreeOptions): FileTree {
  const hidden = usePrivacyMode();
  const [tree] = useState(() => createTree(options, hidden));
  useLayoutEffect(() => tree.setHideNames(hidden), [tree, hidden]);
  return tree.model;
}

function createTree(options: FileTreeOptions, initialPrivacy: boolean) {
  let hideNames = initialPrivacy;
  const model = new FileTree({
    ...options,
    renderRowDecoration(context) {
      const decoration = options.renderRowDecoration?.(context) ?? null;
      if (!hideNames) return decoration;
      // Pierre gives us a fresh display row before it builds both the visual name
      // and the accessible one. Leave its path (selection, search, opening) alone.
      const { row } = context;
      const kind = row.kind === "directory" ? "Folder" : "File";
      row.name = privacyLabel(true, kind, row.path.replace(/\/$/, ""), row.name);
      if (row.flattenedSegments) {
        row.flattenedSegments = row.flattenedSegments.map((segment) => ({
          ...segment,
          name: privacyLabel(true, "Folder", segment.path.replace(/\/$/, ""), segment.name),
        }));
      }
      return decoration;
    },
  });
  return {
    model,
    // The mounted tree outlives React renders. Refresh even a stationary row before paint.
    setHideNames(hidden: boolean) {
      if (hideNames === hidden) return;
      hideNames = hidden;
      model.setComposition(model.getComposition());
    },
  };
}
