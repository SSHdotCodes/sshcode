// @vitest-environment jsdom
// @effect-diagnostics nodeBuiltinImport:off - Reads the app's own stylesheet.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { ComposerPromptEditor, type ComposerPromptEditorHandle } from "./ComposerPromptEditor";

it("hides the hint while the words just sent fade in its place", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const styles = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "../index.css"), "utf8");
  const rule = /^(\[data-send-clearing="true"\][^{]*)\{\s*opacity: 0;/mu.exec(styles)!;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <div data-send-clearing="true">
        <ComposerPromptEditor
          editorRef={createRef<ComposerPromptEditorHandle>()}
          value=""
          cursor={0}
          richTextEnabled
          contextRecords={new Map()}
          skills={[]}
          disabled={false}
          placeholder="Ask anything"
          onChange={() => {}}
          onPaste={() => {}}
        />
      </div>,
    ),
  );
  expect(container.querySelector(rule[1]!.trim())?.textContent).toBe("Ask anything");
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
