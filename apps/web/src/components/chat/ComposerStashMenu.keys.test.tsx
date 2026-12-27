// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { privacyLabel } from "@t3tools/client-runtime/privacy";

import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { threadContextRecord, threadContextReference } from "../../lib/composerContextRecords";
import { formatInlineContextReference } from "../../lib/composerContextReferences";
import { ComposerStashMenu } from "./ComposerStashMenu";

it("distinguishes similar drafts and file-only prompts before restoring one", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const onRestore = vi.fn();
  const common = {
    createdAt: "2026-10-01T00:00:00.000Z",
    attachments: [],
    droppedImageNames: [],
  };
  const drafts = ["totals", "taxes"].map((id) => ({
    ...common,
    id,
    prompt: `Compare the signed-out checkout flow on the same account and report all changes to the invoice ${id}.`,
  }));
  const uploads = ["orders", "returns"].map((id) => ({
    ...common,
    id,
    prompt: "",
    files: [
      {
        id,
        name: `${id}.pdf`,
        mimeType: "application/pdf",
        sizeBytes: 72,
        attachmentId: `upload-${id}`,
        environmentId: EnvironmentId.make("local"),
      },
    ],
  }));
  try {
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    await act(() =>
      root.render(
        <ComposerStashMenu
          entries={[...drafts, ...uploads]}
          stashShortcutLabel={null}
          onRestore={onRestore}
          onDelete={vi.fn()}
          onClose={vi.fn()}
        />,
      ),
    );
    const rows = [...container.querySelectorAll<HTMLButtonElement>("[data-stash-restore]")];
    expect(rows.map((row) => row.textContent)).toEqual([
      ...drafts.map((draft) => draft.prompt),
      "orders.pdf",
      "returns.pdf",
    ]);
    rows.find((row) => row.textContent === "returns.pdf")!.click();
    expect(onRestore).toHaveBeenCalledExactlyOnceWith(uploads[1]);
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("leaves the keys that confirm a half-typed Japanese word to the message", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const onRestore = vi.fn();
  const onClose = vi.fn();
  const entry = {
    id: "stash-1",
    createdAt: "2026-10-01T00:00:00.000Z",
    prompt: "kept words",
    attachments: [],
    droppedImageNames: [],
  };
  await act(() =>
    root.render(
      <ComposerStashMenu
        entries={[entry]}
        stashShortcutLabel={null}
        onRestore={onRestore}
        onDelete={vi.fn()}
        onClose={onClose}
      />,
    ),
  );
  const press = (key: string, isComposing: boolean) =>
    act(() => void window.dispatchEvent(new KeyboardEvent("keydown", { key, isComposing })));

  await press("Enter", true);
  await press("Escape", true);
  expect(onRestore).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();

  await press("Enter", false);
  expect(onRestore).toHaveBeenCalledExactlyOnceWith(entry);
  await press("Escape", false);
  expect(onClose).toHaveBeenCalledOnce();
  await act(() => root.unmount());
  vi.unstubAllGlobals();
});

it("searches the whole stash without restoring a hidden row or deleting while editing a search", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const previous = document.createElement("textarea");
  document.body.append(previous, container);
  previous.focus();
  const root = createRoot(container);
  const onRestore = vi.fn();
  const onDelete = vi.fn();
  const first = {
    id: "first",
    createdAt: "2026-10-01T00:00:00.000Z",
    prompt: "Review notes",
    attachments: [],
    droppedImageNames: [],
  };
  const last = {
    ...first,
    id: "last",
    prompt: "Check " + "the logs ".repeat(20) + "Parser errors",
  };
  // A search shows once the list is longer than a glance.
  const chat = threadContextRecord(
    { environmentId: EnvironmentId.make("local"), threadId: ThreadId.make("gates") },
    "Transfer notes",
  );
  const mention = {
    ...first,
    id: "mention",
    prompt: `Read ${formatInlineContextReference(threadContextReference(chat))}`,
    records: [chat],
  };
  const others = [1, 2].map((n) => ({ ...first, id: `other-${n}`, prompt: `Note ${n}` }));
  const image = {
    ...first,
    id: "image",
    attachments: [
      {
        id: "shot",
        name: "parser.png",
        mimeType: "image/png",
        sizeBytes: 1,
        dataUrl: "data:image/png;base64,AA==",
      },
    ],
  };
  const imageOnly = {
    ...image,
    id: "attachment",
    prompt: "",
    attachments: image.attachments.map((file) => ({ ...file, name: "invoice.png" })),
  };
  const setQuery = (value: string) =>
    act(() => {
      const input = container.querySelector("input")!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const key = (key: string, ctrlKey = false) =>
    act(
      () =>
        void document.activeElement!.dispatchEvent(
          new KeyboardEvent("keydown", { key, ctrlKey, bubbles: true, cancelable: true }),
        ),
    );
  try {
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: true });
    await act(() =>
      root.render(
        <ComposerStashMenu
          entries={[first, image, mention, ...others, last, imageOnly]}
          stashShortcutLabel={null}
          onRestore={onRestore}
          onDelete={onDelete}
          onClose={vi.fn()}
        />,
      ),
    );
    expect(document.activeElement).toBe(container.querySelector("input"));
    expect(container.textContent).not.toContain(chat.title);
    expect(container.textContent).not.toContain("invoice.png");
    expect(container.textContent).toContain("(1 image)");
    const alias = privacyLabel(true, "Chat", chat.threadId, chat.title);
    expect(container.textContent).toContain(alias);
    const viewport = container.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    viewport.scrollTop = 336;
    await setQuery("e");
    expect(viewport.scrollTop).toBe(0);
    expect(container.querySelector("[data-highlighted]")?.textContent).toContain(first.prompt);
    await setQuery("unmatched");
    await key("Enter");
    expect(onRestore).not.toHaveBeenCalled();
    await setQuery("PARSER");
    expect(container.querySelectorAll("[data-stash-restore]")).toHaveLength(2);
    await key("Backspace", true);
    expect(onDelete).not.toHaveBeenCalled();
    await key("Enter");
    expect(onRestore).toHaveBeenLastCalledWith(image);
    await setQuery("errors");
    await key("Enter");
    expect(onRestore).toHaveBeenLastCalledWith(last);
    await setQuery(alias);
    await key("Enter");
    expect(onRestore).toHaveBeenLastCalledWith(mention);
  } finally {
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    await act(() => root.unmount());
    const focused = document.activeElement;
    previous.remove();
    container.remove();
    vi.unstubAllGlobals();
    expect(focused).toBe(previous);
  }
});
