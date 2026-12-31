import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { privacyLabel } from "@t3tools/client-runtime/privacy";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import {
  formatComposerContextReference,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { describe, expect, it } from "vite-plus/test";

import { stashEntrySnippet, stashEntryText } from "./ComposerStashMenu";

const entry = (prompt: string) => ({
  id: "stash-1",
  createdAt: "2026-10-01T00:00:00.000Z",
  prompt,
  attachments: [],
  droppedImageNames: [],
});

describe("stashEntrySnippet", () => {
  it("cuts a long prompt on a whole character with no space before the ellipsis", () => {
    expect(stashEntrySnippet(entry(`${"a".repeat(89)}😀 and more`))).toBe(`${"a".repeat(89)}…`);
    expect(stashEntrySnippet(entry(`${"a".repeat(88)}😀 and more`))).toBe(`${"a".repeat(88)}😀…`);
    expect(stashEntrySnippet(entry(`${"a".repeat(89)} word`))).toBe(`${"a".repeat(89)}…`);
  });

  it("shows context chips by their label", () => {
    const file = formatComposerContextReference({
      kind: "file",
      contextId: toComposerContextId("readme"),
      label: "README.md",
    });
    expect(stashEntrySnippet(entry(`Summarize ${file} please`))).toBe("Summarize README.md please");
  });

  it("counts unreadable and still-saving images in an image-only prompt", () => {
    expect(stashEntrySnippet({ ...entry(""), unreadableImageNames: ["shot.png"] })).toBe(
      "(1 image)",
    );
    expect(
      stashEntrySnippet({
        ...entry(""),
        droppedImageNames: ["big.png"],
        unreadableImageNames: ["shot.png"],
      }),
    ).toBe("(2 images)");
    expect(stashEntrySnippet({ ...entry(""), pendingImageCount: 1 })).toBe("(1 image)");
  });

  it("shows quote words and masks quoted paths while Screen recording privacy is on", () => {
    const quote = serializeAssistantCitation({
      version: 1,
      environmentId: EnvironmentId.make("local"),
      threadId: ThreadId.make("t1"),
      messageId: MessageId.make("m1"),
      text: "Check src/almond.ts:12-18 here.",
      start: 0,
      end: 31,
      prefix: "",
      suffix: "",
    });
    expect(stashEntryText(entry(quote), false)).toBe("Check src/almond.ts:12-18 here.");
    const hidden = stashEntryText(entry(quote), true);
    expect(hidden).not.toContain("almond");
    expect(hidden).not.toContain("t3-citation://");
    expect(hidden).toBe(`Check ${privacyLabel(true, "File", "src/almond.ts", "")} here.`);
  });
});
