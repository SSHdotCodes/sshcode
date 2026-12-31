import {
  ASSISTANT_CITATION_MAX_COMMENT_LENGTH,
  EnvironmentId,
  MessageId,
  ThreadId,
} from "@t3tools/contracts";
import { act, useState, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import { privacyLabel } from "@t3tools/client-runtime/privacy";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";

const mocks = vi.hoisted(() => ({ observeSource: vi.fn(), dispose: vi.fn(), hidden: false }));
vi.mock("~/hooks/usePrivacyMode", () => ({ usePrivacyMode: () => mocks.hidden }));
vi.mock("./AssistantCitationSource", () => ({
  observeAssistantCitationCommentSource: mocks.observeSource,
}));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
  Link: ({ children }: { children: ReactNode }) => <a>{children}</a>,
}));
// Keep the real chip/editor lifecycle while replacing DOM positioning and floating layers.
vi.mock("../ui/popover", () => ({
  Popover: ({ children }: { children: ReactNode }) => <>{children}</>,
  PopoverTrigger: ({ children }: { children: ReactNode }) => <button>{children}</button>,
  PopoverPopup: ({ children }: { children: ReactNode }) => <>{children}</>,
  PopoverTitle: ({ children }: { children: ReactNode }) => <>{children}</>,
  PopoverClose: () => null,
}));
vi.mock("../ui/button", () => ({
  Button: (props: React.ComponentProps<"button">) => <button {...props} />,
}));

import { PopoverPopup } from "../ui/popover";
import { AssistantCitationChip } from "./AssistantCitationChip";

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
// The observer owns DOM access; these identities let us check which anchor survives.
const sourceAnchor = {
  source: {},
  range: {},
  viewport: {},
} as AssistantCitationSourceAnchor;

let renderer: ReactTestRenderer;

function mount(onSave = vi.fn(() => true)) {
  function Composer() {
    const [open, setOpen] = useState(true);
    return (
      <AssistantCitationChip
        citation={citation}
        composer
        commentEditor={{ open, sourceAnchor, onOpenChange: setOpen, onSave }}
      />
    );
  }
  act(() => {
    renderer = create(<Composer />);
  });
  return onSave;
}

function typeComment(value: string) {
  act(() => renderer.root.findByType("textarea").props.onChange({ currentTarget: { value } }));
}

function removeSource() {
  const { onUnavailable } = mocks.observeSource.mock.lastCall![0];
  act(() => onUnavailable());
}

function clickButton(label: string) {
  act(() =>
    renderer.root
      .findAllByType("button")
      .find((button) => button.props.children === label)!
      .props.onClick(),
  );
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.observeSource.mockReset().mockReturnValue(mocks.dispose);
  mocks.dispose.mockClear();
});

afterEach(() => {
  act(() => renderer?.unmount());
  mocks.hidden = false;
  vi.unstubAllGlobals();
});

it("shows the answer's file alias in draft and sent quotes while preserving the quoted path", () => {
  const text = "Check src/almond.ts:12-18 for the list.";
  const quote = { ...citation, text, end: text.length };
  const shown = `Check ${privacyLabel(true, "File", "/project/src/almond.ts", "")} for the list.`;
  mocks.hidden = true;
  act(() => {
    renderer = create(<AssistantCitationChip citation={quote} cwd="/project" composer />);
  });
  expect(renderer.root.findByType("a").findAllByType("span").at(-1)?.children).toEqual([shown]);
  const copy = renderer.root.findByProps({ "data-assistant-citation-chip": "true" }).props[
    "data-markdown-copy"
  ];
  expect(collectAssistantCitations(copy)[0]?.citation).toEqual(quote);
  act(() => renderer.update(<AssistantCitationChip citation={quote} cwd="/project" />));
  expect(renderer.root.findByType("blockquote").children).toEqual([shown]);
  expect(renderer.root.findByType("button").findAllByType("span").at(-1)?.children).toEqual([
    shown,
  ]);
  mocks.hidden = false;
  act(() => renderer.update(<AssistantCitationChip citation={quote} cwd="/project" />));
  expect(renderer.root.findByType("blockquote").children).toEqual([text]);
});

it("masks inline files alongside ranges and quoted names with spaces", () => {
  const text = 'Try src/cinnamon.ts and src/apple.ts:8-10 with "src/red plum.ts:3".';
  const quote = { ...citation, text, end: text.length };
  const file = (name: string) => privacyLabel(true, "File", `/project/src/${name}.ts`, "");
  mocks.hidden = true;
  act(() => {
    renderer = create(<AssistantCitationChip citation={quote} cwd="/project" />);
  });
  expect(renderer.root.findByType("blockquote").children).toEqual([
    `Try ${file("cinnamon")} and ${file("apple")} with "${file("red plum")}".`,
  ]);
});

it("masks route paths, root files, punctuated paths, and quoted spaced paths while leaving prose intact", () => {
  const text =
    'In src/secret-colon.ts: see root-secret.ts, app/(auth)/[id]/page.tsx, [src/bracket.ts], (src/paren.ts), and "src/my secret.ts" on node.js v1.2 at example.com.';
  const quote = { ...citation, text, end: text.length };
  const alias = (rel: string) => privacyLabel(true, "File", `/project/${rel}`, "");
  mocks.hidden = true;
  act(() => {
    renderer = create(<AssistantCitationChip citation={quote} cwd="/project" />);
  });
  expect(renderer.root.findByType("blockquote").children).toEqual([
    `In ${alias("src/secret-colon.ts")}: see ${alias("root-secret.ts")}, ${alias("app/(auth)/[id]/page.tsx")}, [${alias("src/bracket.ts")}], (${alias("src/paren.ts")}), and "${alias("src/my secret.ts")}" on node.js v1.2 at example.com.`,
  ]);
});

describe("citation comment source disappearance", () => {
  it("preserves an over-length draft at the composer until it can be shortened and saved", () => {
    const onSave = mount();
    const draft = "x".repeat(ASSISTANT_CITATION_MAX_COMMENT_LENGTH + 1);
    typeComment(draft);
    removeSource();

    expect(renderer.root.findByType("textarea").props.value).toBe(draft);
    expect(renderer.root.findByType("textarea").props["aria-invalid"]).toBe(true);
    expect(renderer.root.findByType(PopoverPopup).props.anchor).toBeUndefined();
    expect(renderer.root.findByType(PopoverPopup).props.side).toBe("top");
    expect(onSave).not.toHaveBeenCalled();
    expect(mocks.dispose).toHaveBeenCalled();
    expect(mocks.observeSource).toHaveBeenCalledTimes(1);

    typeComment("shortened comment");
    clickButton("Save");
    expect(onSave).toHaveBeenCalledWith("shortened comment");
    expect(renderer.root.findAllByType("textarea")).toHaveLength(0);
  });

  it("preserves a rejected save and allows a later retry", () => {
    const onSave = mount(vi.fn(() => false));
    typeComment("keep this draft");
    removeSource();

    expect(onSave).toHaveBeenCalledWith("keep this draft");
    expect(renderer.root.findByType("textarea").props.value).toBe("keep this draft");
    expect(renderer.root.findByType(PopoverPopup).props.anchor).toBeUndefined();
    onSave.mockReturnValue(true);
    clickButton("Save");
    expect(onSave).toHaveBeenLastCalledWith("keep this draft");
    expect(renderer.root.findAllByType("textarea")).toHaveLength(0);
  });

  it("still allows explicit cancellation after source disappearance", () => {
    const onSave = mount(vi.fn(() => false));
    typeComment("discard this draft");
    removeSource();
    onSave.mockClear();
    clickButton("Cancel");
    expect(onSave).not.toHaveBeenCalled();
    expect(renderer.root.findAllByType("textarea")).toHaveLength(0);
  });

  it("saves and closes when the source disappears with a valid draft", () => {
    const onSave = mount();
    typeComment("saved comment");
    removeSource();
    expect(onSave).toHaveBeenCalledWith("saved comment");
    expect(renderer.root.findAllByType("textarea")).toHaveLength(0);
  });
});
