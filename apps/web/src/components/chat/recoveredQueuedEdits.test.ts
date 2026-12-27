import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import { describe, expect, it } from "vite-plus/test";
import { createEmptyThreadDraft, DraftId } from "../../composerDraftStore";
import {
  queuedEditFromNewerMessage,
  useRecoveredQueuedEdits,
  type RecoveredQueuedEdit,
} from "./recoveredQueuedEdits";

describe("recovered queued edit metadata", () => {
  it("survives reload with original attachments and context", async () => {
    const id = DraftId.make("queued-edit:persist");
    const entry = {
      draftId: id,
      threadKey: "env:thread",
      threadId: ThreadId.make("thread"),
      runId: RunId.make("run"),
      messageId: MessageId.make("message"),
      originalText: "original",
      existingAttachments: [
        {
          type: "file" as const,
          id: "saved" as never,
          name: "file.txt",
          mimeType: "text/plain",
          sizeBytes: 4,
        },
      ],
      context: {
        version: 1 as const,
        records: [
          {
            version: 1 as const,
            kind: "thread" as const,
            contextId: "thread_other" as never,
            label: "other",
            environmentId: EnvironmentId.make("env"),
            threadId: ThreadId.make("other"),
            title: "other",
          },
        ],
      },
    };
    const store = useRecoveredQueuedEdits;
    store.getState().put(entry);
    const { storage, name } = store.persist.getOptions();
    const snapshot = await storage!.getItem(name!);
    store.setState({ entries: {} });
    await storage!.setItem(name!, snapshot!);
    await store.persist.rehydrate();
    expect(store.getState().entries[id]).toEqual(entry);
    store.getState().remove(id);
  });
});

describe("an edit whose message another device changed", () => {
  const file = (id: string) => ({
    type: "file" as const,
    id: id as never,
    name: `${id}.txt`,
    mimeType: "text/plain",
    sizeBytes: 4,
  });
  const entry: RecoveredQueuedEdit = {
    draftId: DraftId.make("queued-edit:newer"),
    threadKey: "env:thread",
    threadId: ThreadId.make("thread"),
    runId: RunId.make("run"),
    messageId: MessageId.make("message"),
    originalText: "older words",
    existingAttachments: [file("a"), file("b")],
    originalAttachmentIds: ["a", "b"],
  };
  const typed = (prompt: string) => ({ ...createEmptyThreadDraft(), prompt });
  const newer = { text: "newer words", attachments: [file("b"), file("c")] };

  it("starts again from the newer words and files when nothing was changed here", () => {
    expect(queuedEditFromNewerMessage(entry, typed("older words"), newer)).toEqual({
      ...entry,
      originalText: "newer words",
      existingAttachments: newer.attachments,
      originalAttachmentIds: ["b", "c"],
      context: undefined,
    });
  });

  it.each([
    ["older words", "\tolder words\t"],
    ["if ready:\n    go()", "    if ready:\n    go()"],
  ])(
    "keeps an edit to the outer cells or indentation of %j when another device saves",
    (originalText, edited) => {
      expect(
        queuedEditFromNewerMessage({ ...entry, originalText }, typed(edited), newer),
      ).toBeNull();
    },
  );

  it("takes the newer words when only blank space around the older ones changed", () => {
    expect(queuedEditFromNewerMessage(entry, typed("older words \n\n"), newer)).not.toBeNull();
  });

  it("keeps an edit that was typed in, lost a file, or still matches", () => {
    expect(queuedEditFromNewerMessage(entry, typed("older words, mine"), newer)).toBeNull();
    const removed = { ...entry, existingAttachments: [file("a")] };
    expect(queuedEditFromNewerMessage(removed, typed("older words"), newer)).toBeNull();
    const same = { text: "older words", attachments: entry.existingAttachments };
    expect(queuedEditFromNewerMessage(entry, typed("older words"), same)).toBeNull();
    // Files without words: the sentence for the agent is not a change.
    const wordless = { ...same, text: ATTACHMENT_ONLY_BOOTSTRAP_PROMPT };
    expect(
      queuedEditFromNewerMessage({ ...entry, originalText: "" }, typed(""), wordless),
    ).toBeNull();
  });
});
