// @vitest-environment jsdom

import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import {
  serializeAssistantCitation,
  withAssistantCitationComment,
} from "@t3tools/shared/assistantCitations";
import type { Editor } from "@tiptap/core";
import { act, createRef, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";

vi.mock("./chat/AssistantCitationSource", () => ({
  observeAssistantCitationCommentSource: () => () => {},
}));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => () => {},
  Link: ({ children }: { children: ReactNode }) => <a>{children}</a>,
}));
// Keep the real chip and comment editor while replacing floating layers.
vi.mock("./ui/popover", () => ({
  Popover: ({ children }: { children: ReactNode }) => <>{children}</>,
  PopoverTrigger: ({ "aria-label": label }: { "aria-label": string }) => (
    <button aria-label={label} />
  ),
  PopoverPopup: function Popup({
    children,
    finalFocus,
  }: {
    children: ReactNode;
    finalFocus?: boolean | (() => void);
  }) {
    // The floating layer restores focus while unmounting, before the editor applies its new value.
    const restore = useRef(typeof finalFocus === "function" ? finalFocus : undefined);
    useLayoutEffect(
      () => () => {
        restore.current?.();
      },
      [],
    );
    return <>{children}</>;
  },
  PopoverClose: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

import { ComposerPromptEditor, type ComposerPromptEditorHandle } from "./ComposerPromptEditor";

const citation = {
  version: 1 as const,
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
  messageId: MessageId.make("source"),
  text: "hello",
  start: 0,
  end: 5,
  prefix: "",
  suffix: "",
};
const promptBefore = `See ${serializeAssistantCitation(citation)} `;

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

// Mirrors ChatComposer: a pending question shows its answer in the same editor.
function Composer({
  question,
  editorRef,
}: {
  question: boolean;
  editorRef: React.RefObject<ComposerPromptEditorHandle | null>;
}) {
  const [prompt, setPrompt] = useState(promptBefore);
  const [answer, setAnswer] = useState("");
  return (
    <>
      <output data-prompt={prompt} data-answer={answer} />
      <ComposerPromptEditor
        editorRef={editorRef}
        value={question ? answer : prompt}
        cursor={0}
        contextRecords={new Map()}
        skills={[]}
        disabled={false}
        placeholder=""
        onChange={(next) => (question ? setAnswer(next) : setPrompt(next))}
        onCitationSubmitAndSend={() => setPrompt("")}
        onCitationDraftSave={(replacedValue, savedValue) => {
          if (replacedValue === prompt) setPrompt(savedValue);
        }}
        onPaste={() => {}}
      />
    </>
  );
}

async function openComment() {
  const editorRef = createRef<ComposerPromptEditorHandle>();
  await act(async () => root.render(<Composer question={false} editorRef={editorRef} />));
  await act(async () =>
    editorRef.current?.requestCitationComment({
      previousValue: "See ",
      value: promptBefore,
      citationStart: "See ".length,
      sourceAnchor: {} as AssistantCitationSourceAnchor,
      insertedSpaces: { before: false, after: true },
    }),
  );
  const textarea = container.querySelector("textarea");
  if (!textarea) throw new Error("Comment editor did not open");
  return { editorRef, textarea };
}

it("does not put a quote back in the composer after sending it without a comment", async () => {
  const { editorRef, textarea } = await openComment();
  await act(async () => {
    textarea.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }),
    );
  });
  expect(container.querySelector("output")?.dataset.prompt).toBe("");
  expect(editorRef.current?.readSnapshot().value).toBe("");
});

it.each([
  [
    "keeps an unsaved citation comment",
    "check this",
    `See ${serializeAssistantCitation(withAssistantCitationComment(citation, "check this"))} `,
    "Edit citation comment",
  ],
  [
    "keeps the words of a comment that is too long as text of the message",
    `look: ${"long ".repeat(2_000)}end`,
    `See ${serializeAssistantCitation(citation)} look: ${"long ".repeat(2_000)}end `,
    "Add comment to citation",
  ],
])("%s when a question takes the composer", async (_name, comment, promptAfter, action) => {
  const { editorRef, textarea } = await openComment();
  const drafts = () => container.querySelector("output")?.dataset;
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    setValue?.call(textarea, comment);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });

  await act(async () => root.render(<Composer question editorRef={editorRef} />));
  expect(drafts()?.answer).toBe("");
  await act(async () => root.render(<Composer question={false} editorRef={editorRef} />));

  expect(drafts()?.prompt).toBe(promptAfter);
  expect(container.querySelector(`[aria-label="${action}"]`)).not.toBeNull();
});

// upstream #55797: Chromium shares one undo stack across fields, so undoing past a comment
// field's own edits reaches the composer and wiped the draft behind it.
it("ignores undo aimed at it while another field has focus", async () => {
  await act(async () =>
    root.render(<Composer question={false} editorRef={createRef<ComposerPromptEditorHandle>()} />),
  );
  const editor = container.querySelector<HTMLElement & { editor: Editor }>(".tiptap")!.editor;
  await act(async () => {
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, "typed");
  });
  const typed = container.querySelector("output")?.dataset.prompt;
  expect(typed).toContain("typed");

  const undo = new InputEvent("beforeinput", {
    inputType: "historyUndo",
    bubbles: true,
    cancelable: true,
  });
  await act(async () => {
    editor.view.dom.dispatchEvent(undo);
  });

  expect(undo.defaultPrevented).toBe(true);
  expect(container.querySelector("output")?.dataset.prompt).toBe(typed);
});
