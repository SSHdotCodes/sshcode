// @vitest-environment jsdom
import { __setClientSettingsForTests, persistClientSettingsPatch } from "../../hooks/useSettings";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  ChatAttachmentId,
  EnvironmentId,
  RuntimeRequestId,
  ThreadId,
  type AssetResource,
} from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { PendingUserInput } from "../../session-logic";
import type { PendingUserInputDraftAnswer } from "../../pendingUserInput";

vi.mock("../ChatMarkdown", () => ({ default: ({ text }: { text: string }) => <p>{text}</p> }));
vi.mock("../../assets/assetUrls", () => ({
  useAssetUrls: (_environmentId: string, resources: ReadonlyArray<AssetResource>) =>
    resources.map((resource) =>
      resource._tag === "attachment" ? `blob:${resource.attachmentId}` : null,
    ),
}));
import { ComposerPendingUserInputPanel } from "./ComposerPendingUserInputPanel";

const image = (name: string) => ({
  attachmentId: ChatAttachmentId.make(`thread-${name.replace(".", "-")}`),
  name,
  mimeType: "image/png",
  width: 1600,
  height: 1000,
});

const pictures: PendingUserInput = {
  requestId: RuntimeRequestId.make("request"),
  createdAt: "2026-12-19T00:00:00.000Z",
  dismissible: true,
  responseCapability: "message",
  responseMode: "message",
  questions: [
    {
      id: "q1",
      header: "Design",
      question: "Which looks better?",
      image: image("current.png"),
      options: [
        { label: "A (Recommended)", description: "Dense layout", image: image("a.png") },
        { label: "B", description: "Airy layout", image: image("b.png") },
      ],
      multiSelect: false,
    },
  ],
};

let root: Root;
let container: HTMLDivElement;
const onToggleOption = vi.fn();
const onExpandImage = vi.fn();

function render(prompt: PendingUserInput, answers: Record<string, PendingUserInputDraftAnswer>) {
  act(() =>
    root.render(
      <ComposerPendingUserInputPanel
        pendingUserInputs={[prompt]}
        cwd="/repo"
        threadRef={{ environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") }}
        respondingRequestIds={[]}
        answers={answers}
        questionIndex={0}
        onToggleOption={onToggleOption}
        onAdvance={vi.fn()}
        onDismiss={vi.fn()}
        onExpandImage={onExpandImage}
      />,
    ),
  );
}
const tiles = () => Array.from(container.querySelectorAll("[data-question-image-tile]"));
const tileButton = (index: number) =>
  tiles()[index]!.querySelector<HTMLButtonElement>("[data-question-option]")!;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("redraws the reference and tile labels while preserving original filenames for downloads", async () => {
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  render(pictures, {});
  const labels = () =>
    Array.from(container.querySelectorAll("[aria-label]"), (node) =>
      node.getAttribute("aria-label"),
    ).join(" ");
  expect(labels()).toContain("Enlarge current.png");
  try {
    await act(async () =>
      persistClientSettingsPatch({ screenRecordingPrivacy: true }, async () => {}),
    );
    expect(labels()).not.toMatch(/current\.png|a\.png|b\.png/);
    expect(labels().match(/Enlarge File /g)).toHaveLength(3);
    act(() =>
      tiles()[1]!.querySelector<HTMLButtonElement>("[data-question-image-expand]")!.click(),
    );
    expect(onExpandImage.mock.calls[0]![0].images[2].actionsSource.name).toBe("b.png");
  } finally {
    await act(async () =>
      persistClientSettingsPatch({ screenRecordingPrivacy: false }, async () => {}),
    );
  }
});

it("shows options with pictures as tiles under the question's own picture", () => {
  render(pictures, {});
  expect(tiles()).toHaveLength(2);
  expect(tiles().map((tile) => tile.querySelector("img")?.getAttribute("src"))).toEqual([
    "blob:thread-a-png",
    "blob:thread-b-png",
  ]);
  expect(tileButton(0).textContent).toContain("A");
  expect(tileButton(0).textContent).toContain("Recommended");
  expect(tileButton(0).textContent).toContain("Dense layout");
  const reference = container.querySelector("[data-question-reference-image] img");
  expect(reference?.getAttribute("src")).toBe("blob:thread-current-png");
});

it("picks an option from its tile and marks only that tile", () => {
  render(pictures, {});
  act(() => tileButton(1).click());
  expect(onToggleOption).toHaveBeenCalledWith("q1", "B");
  render(pictures, { q1: { selectedOptionValues: ["B"] } });
  expect(tileButton(0).getAttribute("aria-pressed")).toBe("false");
  expect(tileButton(1).getAttribute("aria-pressed")).toBe("true");
  expect(tiles()[1]!.querySelector("[data-question-image-check]")).not.toBeNull();
  expect(tiles()[0]!.querySelector("[data-question-image-check]")).toBeNull();
});

it("still picks a tile with its number key", () => {
  render(pictures, {});
  act(() => vi.advanceTimersByTime(1_000));
  act(() => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "2", cancelable: true }));
  });
  expect(onToggleOption).toHaveBeenCalledWith("q1", "B");
});

it("enlarges a tile's picture without picking it, paging through the card's pictures", () => {
  render(pictures, {});
  act(() => tiles()[1]!.querySelector<HTMLButtonElement>("[data-question-image-expand]")!.click());
  act(() => vi.advanceTimersByTime(500));
  expect(onToggleOption).not.toHaveBeenCalled();
  expect(onExpandImage).toHaveBeenCalledOnce();
  const preview = onExpandImage.mock.calls[0]![0];
  expect(preview.index).toBe(2);
  expect(preview.images.map((item: { name: string }) => item.name)).toEqual([
    "current.png",
    "a.png",
    "b.png",
  ]);
  expect(preview.images[2].src).toBe("blob:thread-b-png");
});

it("keeps a question without pictures as a plain list", () => {
  const { image: _image, ...question } = pictures.questions[0]!;
  render(
    {
      ...pictures,
      questions: [
        {
          ...question,
          options: question.options.map(({ image: _optionImage, ...option }) => option),
        },
      ],
    },
    {},
  );
  expect(tiles()).toHaveLength(0);
  expect(container.querySelector("[data-question-reference-image]")).toBeNull();
  expect(container.querySelectorAll("[data-question-option]")).toHaveLength(2);
  expect(container.querySelector("img")).toBeNull();
});
