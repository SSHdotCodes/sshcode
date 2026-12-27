import { Extension } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin } from "@tiptap/pm/state";

type Direction = "left" | "right" | "either";

const FIRST_LETTER = /\p{L}/u;
const READS_FROM_RIGHT =
  /[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Adlam}]/u;

/** By line: nodes never change, so only the line being typed in is read again. */
const directions = new WeakMap<ProseMirrorNode, Direction>();

function lineDirection(line: ProseMirrorNode): Direction {
  if (line.type.spec.code) return "left";
  let direction = directions.get(line);
  if (direction) return direction;
  let isPlain = true;
  line.forEach((node) => {
    isPlain &&= node.isText && node.marks.length === 0;
  });
  const letter = FIRST_LETTER.exec(line.textContent)?.[0];
  if (!isPlain) direction = "left";
  else if (letter === undefined) direction = "either";
  else direction = READS_FROM_RIGHT.test(letter) ? "right" : "left";
  directions.set(line, direction);
  return direction;
}

/**
 * Whether every line of a message reads from the right. An arrow key means the opposite in such a
 * line, so between lines of both kinds the caret turns back and never gets past. The editor also
 * steps the caret over chips and styled words itself, from left to right. A message with any of
 * those reads from the left as a whole, and the arrow keys walk through all of it.
 */
export function readsFromRight(doc: ProseMirrorNode): boolean {
  let sawRight = false;
  let sawLeft = false;
  doc.descendants((node) => {
    if (sawLeft) return false;
    if (!node.isTextblock) return true;
    const direction = lineDirection(node);
    sawRight ||= direction === "right";
    sawLeft = direction === "left";
    return false;
  });
  return sawRight && !sawLeft;
}

export const ComposerReadingDirectionExtension = Extension.create({
  name: "composer-reading-direction",
  addProseMirrorPlugins() {
    return [
      new Plugin({
        props: {
          attributes: (state): Record<string, string> =>
            readsFromRight(state.doc) ? { "data-reads-from-right": "" } : {},
        },
      }),
    ];
  },
});
