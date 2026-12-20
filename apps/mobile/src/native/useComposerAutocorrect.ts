import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

import {
  createComposerAutocorrectSession,
  type ComposerAutocorrectEdit,
  type ComposerAutocorrectMark,
  type ComposerAutocorrectSession,
} from "../lib/composerAutocorrect";
import { composerAutocorrectHost } from "../lib/composerAutocorrectHost";
import type { ComposerEditorSelection } from "./T3ComposerEditor.types";

const NO_MARKS: readonly ComposerAutocorrectMark[] = [];

export interface ComposerAutocorrectEditor {
  /** Applies a fix as its own undo step, keeping the caret; false when the text moved on. */
  readonly applyAutocorrect: (edit: ComposerAutocorrectEdit) => Promise<boolean>;
}

/**
 * Fix typos as you type for one native composer. Feed it every text and caret
 * state the editor reports; it hands back the fixed words to underline.
 */
export function useComposerAutocorrect(input: {
  readonly enabled: boolean;
  readonly value: string;
  readonly selection: ComposerEditorSelection | undefined;
  readonly editor: RefObject<ComposerAutocorrectEditor | null>;
  readonly atomRanges: (text: string) => ReadonlyArray<{ start: number; end: number }>;
}) {
  const [marks, setMarks] = useState(NO_MARKS);
  const session = useRef<ComposerAutocorrectSession | null>(null);
  const latest = useRef(input);
  // Before the effect below starts a session: it reads the current text and callbacks.
  useLayoutEffect(() => {
    latest.current = input;
  });
  const { enabled, editor } = input;

  useEffect(() => {
    if (!enabled) return;
    const { value, selection } = latest.current;
    const current = createComposerAutocorrectSession(
      {
        getCorrector: composerAutocorrectHost.getCorrector,
        isEnabled: () => latest.current.enabled,
        applyFix: (edit: ComposerAutocorrectEdit) =>
          editor.current ? editor.current.applyAutocorrect(edit) : Promise.resolve(false),
        onWordLearned: composerAutocorrectHost.learnWord,
        onMarksChange: setMarks,
        atomRanges: (text) => latest.current.atomRanges(text),
      },
      { text: value, selection: selection ?? { start: value.length, end: value.length } },
    );
    session.current = current;
    return () => {
      current.dispose();
      session.current = null;
      setMarks(NO_MARKS);
    };
  }, [enabled, editor]);

  const observe = useCallback((value: string, selection: ComposerEditorSelection) => {
    session.current?.observe(value, selection);
  }, []);

  return { marks, observe };
}
