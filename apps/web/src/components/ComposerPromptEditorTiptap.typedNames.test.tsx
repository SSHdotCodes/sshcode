// @vitest-environment jsdom
import { EnvironmentId } from "@t3tools/contracts";
import type { Editor } from "@tiptap/core";
import { act, createRef, useState, type ContextType, type RefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { collapseExpandedComposerCursor } from "~/composer-logic";
import { serializeEditorDoc } from "~/composer-rich-text-doc";
import { ComposerPromptEditor, type ComposerPromptEditorHandle } from "./ComposerPromptEditor";
import { ComposerContextActionsContext } from "./composerContextPresentation";

// Each computer has its own models: `here` only Opus, `there` only Qwen.
vi.mock("./chat/ModelMentionChip", async () => {
  const { Atom } = await import("effect/reactivity");
  const modelMentionKey = (instanceId: string, model: string) => `${instanceId}/${model}`;
  return {
    modelMentionKey,
    modelMentionKeysAtom: Atom.family((environmentId: string) =>
      Atom.make(new Set([environmentId === "here" ? "claude/opus" : "tower/qwen"])),
    ),
    ModelMentionChip: ({ source }: { source: string }) => source,
  };
});

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // jsdom has no layout, and scrolling to the caret measures it.
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

type Draft = { value: string; cursor: number };
let setDraft: (draft: Draft) => void;

function Composer(props: {
  computer: string;
  editorRef: RefObject<ComposerPromptEditorHandle | null>;
}) {
  const [draft, update] = useState<Draft>({ value: "", cursor: 0 });
  setDraft = update;
  const actions = {
    environmentId: EnvironmentId.make(props.computer),
    cwd: null,
    openMention: () => {},
  } as unknown as ContextType<typeof ComposerContextActionsContext>;
  return (
    <ComposerContextActionsContext value={actions}>
      <ComposerPromptEditor
        editorRef={props.editorRef}
        historyKey="draft"
        {...draft}
        richTextEnabled
        contextRecords={new Map()}
        skills={[]}
        disabled={false}
        placeholder=""
        onChange={(value, cursor) => update({ value, cursor })}
        onPaste={() => {}}
      />
    </ComposerContextActionsContext>
  );
}

const editorRef = createRef<ComposerPromptEditorHandle>();
const show = (computer: string) =>
  act(async () => root.render(<Composer computer={computer} editorRef={editorRef} />));
const editorOf = () => container.querySelector<HTMLElement & { editor: Editor }>(".tiptap")!.editor;
const chips = () => {
  const found: string[] = [];
  editorOf().state.doc.descendants((node) => {
    if (node.type.name === "composer-model") found.push(String(node.attrs.source));
  });
  return found;
};

it.each(["- [X] done", "* [X] done", "+ [x] done"])(
  "sends %j as typed, including after a checkbox toggle",
  async (text) => {
    await show("here");
    const editor = editorOf();
    for (const char of text) {
      await act(async () => {
        const { from, to } = editor.state.selection;
        const insert = () => editor.state.tr.insertText(char, from, to);
        const handled = editor.view.someProp("handleTextInput", (handle) =>
          handle(editor.view, from, to, char, insert),
        );
        if (!handled) editor.view.dispatch(insert());
      });
    }
    const sent = () => serializeEditorDoc(editor.state.doc).value;
    expect(sent()).toBe(text);
    const toggle = () =>
      act(async () => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    await toggle();
    expect(sent()).toBe(text.replace(/\[[xX]\]/, "[ ]"));
    await toggle();
    expect(sent()).toBe(text);
  },
);

it("shows the models of the computer a new chat moved to", async () => {
  await show("here");
  await act(async () => setDraft({ value: "ask model:claude/opus now", cursor: 0 }));
  expect(chips()).toEqual(["model:claude/opus"]);

  await show("there");
  expect(chips()).toEqual([]);
  await act(async () => setDraft({ value: "ask model:tower/qwen now", cursor: 0 }));
  expect(chips()).toEqual(["model:tower/qwen"]);
});

it("puts the caret behind what was picked, also after a model this computer does not have", async () => {
  await show("here");
  const before = "ask model:tower/qwen about [Code](src/a.ts:3) ";
  const value = `${before}and more`;
  await act(async () =>
    setDraft({ value, cursor: collapseExpandedComposerCursor(value, before.length) }),
  );
  await act(async () => editorOf().view.dispatch(editorOf().state.tr.insertText("X")));
  expect(serializeEditorDoc(editorOf().state.doc).value).toBe(`${before}Xand more`);
});

it.each(["$HOME is wrong", "ask @someone about it", "see model:tower/qwen again", "plain words"])(
  "types on at the end when the message box gets the focus back: %s",
  async (typed) => {
    await show("here");
    for (const char of typed) {
      await act(async () => editorOf().view.dispatch(editorOf().state.tr.insertText(char)));
    }
    await act(async () => editorRef.current?.focus());
    await act(async () => editorOf().view.dispatch(editorOf().state.tr.insertText("!")));
    expect(serializeEditorDoc(editorOf().state.doc).value).toBe(`${typed}!`);
    await act(async () => editorRef.current?.focusAtEnd());
    await act(async () => editorOf().view.dispatch(editorOf().state.tr.insertText("?")));
    expect(serializeEditorDoc(editorOf().state.doc).value).toBe(`${typed}!?`);
  },
);
