// @vitest-environment jsdom

import type { Editor } from "@tiptap/core";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { privacyLabel } from "@t3tools/client-runtime/privacy";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { serializeEditorDoc } from "../composer-rich-text-doc";
import { useComposerDraftStore } from "../composerDraftStore";
import { __setClientSettingsForTests } from "../hooks/useSettings";
import { overviewDraftTarget, returnOverviewQuestion } from "../lib/overviewComposer";
import { OverviewComposer } from "./OverviewComposer";

const env = EnvironmentId.make("env-1");
const { shells } = vi.hoisted(() => ({
  shells: [
    {
      environmentId: "env-1",
      id: "idle",
      title: "Login idle",
      updatedAt: "2026-10-19T12:00:00Z",
      archivedAt: null,
      deletedAt: null,
      runtime: null,
      latestRun: null,
    },
    {
      environmentId: "env-1",
      id: "working",
      title: "Login working",
      updatedAt: "2026-10-18T12:00:00Z",
      archivedAt: null,
      deletedAt: null,
      runtime: { status: "running" },
      latestRun: null,
    },
    {
      environmentId: "env-1",
      id: "overview-self",
      title: "Overview",
      updatedAt: "2026-10-19T12:00:00Z",
      archivedAt: null,
      deletedAt: null,
      runtime: null,
      latestRun: null,
    },
  ],
}));
vi.mock("../state/entities", () => ({ useThreadShells: () => shells }));
vi.mock("../hooks/useTheme", () => ({ useResolvedTheme: () => "dark" }));
vi.mock("./ThreadContextChip", () => ({
  ThreadContextChip: ({ record }: { record: { title: string } }) => <span>{record.title}</span>,
}));

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("CSS", { escape: (value: string) => value.replace(/[:"\\]/g, "\\$&") });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Object.defineProperty(Element.prototype, "getAnimations", {
    configurable: true,
    value: () => [],
  });
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => new DOMRect(),
  });
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  useComposerDraftStore.getState().clearComposerContent(overviewDraftTarget(env));
  container.remove();
  Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  Reflect.deleteProperty(Element.prototype, "getAnimations");
  Reflect.deleteProperty(Range.prototype, "getClientRects");
  Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function editor() {
  return container.querySelector<HTMLElement & { editor: Editor }>(".tiptap")!.editor;
}
async function type(text: string) {
  for (const char of text)
    await act(async () => editor().view.dispatch(editor().state.tr.insertText(char)));
}
async function press(key: string, options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
  await act(async () => {
    editor().view.props.handleKeyDown?.(editor().view, event);
  });
}

it("shows chat aliases in suggestions but inserts the original reference", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: true });
  await act(async () =>
    root.render(<OverviewComposer environmentId={env} onSend={vi.fn()} autoFocus={false} />),
  );
  await type("How is @");
  expect(container.textContent).not.toContain("Login");
  expect(container.textContent).toContain(privacyLabel(true, "Chat", "working", "Login working"));
  await press("Enter");
  expect(serializeEditorDoc(editor().state.doc).value).toBe(
    "How is [Login working](t3-context://v1/thread/thread_working) ",
  );
});

it("offers working chats at @, filters titles, picks with the keyboard and sends structured context", async () => {
  const onSend = vi.fn();
  await act(async () =>
    root.render(<OverviewComposer environmentId={env} onSend={onSend} autoFocus={false} />),
  );
  await type("How is @");
  expect(
    [...container.querySelectorAll("[data-composer-item-id]")].map((item) => item.textContent),
  ).toEqual(["Login workingWorking chat", "Login idleChat"]);
  await type("working");
  expect(container.querySelectorAll("[data-composer-item-id]")).toHaveLength(1);
  await press("Enter");
  expect(onSend).not.toHaveBeenCalled();
  expect(serializeEditorDoc(editor().state.doc).value).toBe(
    "How is [Login working](t3-context://v1/thread/thread_working) ",
  );
  expect(editor().state.doc.firstChild?.child(1).type.name).toBe("composer-context-reference");
  await press("Enter");
  expect(onSend).toHaveBeenCalledWith(
    "How is [Login working](t3-context://v1/thread/thread_working) ",
    {
      version: 1,
      records: [
        {
          version: 1,
          kind: "thread",
          contextId: "thread_working",
          label: "Login working",
          title: "Login working",
          environmentId: env,
          threadId: ThreadId.make("working"),
        },
      ],
    },
  );
  expect(serializeEditorDoc(editor().state.doc).value).toBe("");
});

it("dismisses suggestions with Escape and supports selecting a different chat with arrows and Tab", async () => {
  const onSend = vi.fn();
  await act(async () =>
    root.render(<OverviewComposer environmentId={env} onSend={onSend} autoFocus={false} />),
  );
  await type("@");
  await press("Escape");
  expect(container.querySelector("[data-composer-command-drawer]")).toBeNull();
  await type("log");
  expect(container.querySelector("[data-composer-command-drawer]")).toBeNull();
  await type(" @");
  await press("ArrowDown");
  await press("Tab");
  expect(serializeEditorDoc(editor().state.doc).value).toContain(
    "[Login idle](t3-context://v1/thread/thread_idle)",
  );
});

it("inserts Quest dictation at the caret and sends through the existing context path", async () => {
  sessionStorage.setItem("sshcodePanel", "overview");
  try {
    const onSend = vi.fn();
    await act(async () =>
      root.render(<OverviewComposer environmentId={env} onSend={onSend} autoFocus={false} />),
    );
    await type("Ask @working");
    await press("Enter");
    await act(async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });
    await act(async () => {
      editor().commands.setTextSelection(1);
    });
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent("sshcode-quest", { detail: { type: "insertText", text: "Please " } }),
      );
    });
    expect(serializeEditorDoc(editor().state.doc).value).toBe(
      "Please Ask [Login working](t3-context://v1/thread/thread_working) ",
    );
    await act(async () => {
      window.dispatchEvent(new CustomEvent("sshcode-quest", { detail: { type: "send" } }));
    });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0]?.[0]).toBe(
      "Please Ask [Login working](t3-context://v1/thread/thread_working) ",
    );
    expect(onSend.mock.calls[0]?.[1].records).toEqual([
      expect.objectContaining({ kind: "thread", threadId: "working" }),
    ]);
  } finally {
    sessionStorage.clear();
  }
});

const question = () => serializeEditorDoc(editor().state.doc).value;
const showOverview = (onSend = vi.fn()) =>
  act(async () =>
    root.render(<OverviewComposer environmentId={env} onSend={onSend} autoFocus={false} />),
  );

it("keeps a half-typed question while another page is open", async () => {
  await showOverview();
  await type("What is left in ");
  await act(async () => root.render(<p>Another page</p>));
  await showOverview();
  expect(question()).toBe("What is left in ");
});

it("takes one question from two submits before the editor has redrawn", async () => {
  const send = vi.fn();
  await showOverview(send);
  await type("How is it going?");
  const form = container.querySelector("form")!;
  await act(async () => {
    form.requestSubmit();
    form.requestSubmit();
  });
  expect(send).toHaveBeenCalledOnce();
  expect(question()).toBe("");
});

it("gives a question that could not be sent back, but not over a new one", async () => {
  const onSend = vi.fn();
  await showOverview(onSend);
  await type("How is @working");
  await press("Enter");
  await press("Enter");
  expect(onSend).toHaveBeenCalledOnce();
  expect(question()).toBe("");

  const [text, context] = onSend.mock.calls[0]!;
  await act(async () => returnOverviewQuestion(env, text, context));
  expect(question()).toBe(text);
  await press("Enter");
  expect(onSend).toHaveBeenLastCalledWith(text, context);

  await type("Something new");
  await act(async () => returnOverviewQuestion(env, text, context));
  expect(question()).toBe("Something new");
});

it("keeps an unfinished question in Overview while dictating", async () => {
  const send = vi.fn();
  await showOverview(send);
  await type("What is");
  const submit = () => act(async () => container.querySelector("form")!.requestSubmit());
  editor().view.dom.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  await submit();
  expect(send).not.toHaveBeenCalled();
  expect(question()).toBe("What is");
  await type(" next?");
  editor().view.dom.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  await submit();
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0]?.[0]).toBe("What is next?");
});

it("offers Stop in Send's place while an answer is at work, and keeps the next question", async () => {
  const onSend = vi.fn();
  const onStop = vi.fn();
  const render = (stop: (() => void) | null) =>
    act(async () =>
      root.render(
        <OverviewComposer
          environmentId={env}
          onSend={onSend}
          autoFocus={false}
          busy={stop !== null}
          onStop={stop}
        />,
      ),
    );
  const button = (label: string) =>
    container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  await render(onStop);
  await type("And the next one?");
  await press("Enter");
  expect(button("Send")).toBeNull();
  // The second click of a double click on Send is no wish to stop.
  await act(async () =>
    button("Stop")!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 })),
  );
  expect(onStop).not.toHaveBeenCalled();
  await act(async () => button("Stop")!.click());
  expect(onStop).toHaveBeenCalledOnce();

  await render(null);
  expect(button("Stop")).toBeNull();
  await act(async () => button("Send")!.click());
  expect(onSend).toHaveBeenCalledWith("And the next one?", undefined);
});
