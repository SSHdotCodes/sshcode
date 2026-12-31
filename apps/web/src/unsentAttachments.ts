import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  awaitedPictures,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  DraftId,
  flushComposerDrafts,
  forgetAwaitedPictures,
  isChangeOfOtherWindow,
  isDraftLeaving,
  onSentDraftSettled,
  restoreDraftAttachments,
  useComposerDraftStore,
} from "./composerDraftStore";
import { browserStore } from "./lib/browserStore";
import { withPendingDraftWork } from "./components/chat/pendingDraftWork";

/**
 * The pictures and files of unsent messages. `localStorage`, where the rest of a draft lies, holds
 * only about 5 MB, and Chrome writes at most 10 MB of it to the disk in an hour, so a few
 * screenshots there would also keep what is typed off the disk. So the draft only names its
 * attachments, and they are kept in the browser's database until the message has arrived or they
 * are taken out. All windows share both.
 */
interface UnsentAttachment {
  /** The id of the attachment. */
  readonly key: string;
  readonly draftKey: string;
  readonly attachment:
    | Omit<ComposerImageAttachment, "file" | "previewUrl">
    | Omit<ComposerFileAttachment, "file">;
  readonly file: File;
  readonly keptAt: number;
}

export interface UnsentAttachmentStorage {
  readonly list: () => Promise<ReadonlyArray<UnsentAttachment>>;
  readonly read: (key: string) => Promise<UnsentAttachment | undefined>;
  readonly put: (attachment: UnsentAttachment) => Promise<unknown>;
  readonly remove: (key: string) => Promise<unknown>;
}

const GONE = "t3code:unsent-attachment-gone:";
/** A larger file would be a second large copy on the disk. It has to be attached again. */
const MAX_FILE_BYTES = 50 * 1024 * 1024;

type Drafts = ReturnType<typeof useComposerDraftStore.getState>["draftsByThreadKey"];
const isIn = (draft: Drafts[string] | undefined, id: string) =>
  draft !== undefined &&
  [draft.images, draft.persistedAttachments, draft.files].some((all) =>
    all.some((attachment) => attachment.id === id),
  );
const draftWith = (drafts: Drafts, id: string) =>
  Object.keys(drafts).find((draftKey) => isIn(drafts[draftKey], id));

export function makeUnsentAttachments(input: {
  readonly storage: UnsentAttachmentStorage;
  /** Marks an attachment as gone at once. A page that ends takes a removal under way along. */
  readonly marks: Storage;
}) {
  const { storage, marks } = input;
  /** What this window's drafts name, with the bytes as far as this window has them. */
  const held = new Map<string, { readonly draftKey: string; readonly file: File | null }>();
  const stored = new Set<string>();
  // One after another, so that no removal overtakes the write before it.
  let last: Promise<unknown> = Promise.resolve();
  const next = (step: () => Promise<unknown>) =>
    (last = last.then(step).catch((error: unknown) => {
      console.error("[composer-draft] could not keep an attachment", error);
    }));

  const keep = (
    draftKey: string,
    attachment: UnsentAttachment["attachment"],
    bytes: File | null,
  ) => {
    const { id } = attachment;
    const before = held.get(id);
    const file = bytes ?? before?.file ?? null;
    if (before?.file === file && before.draftKey === draftKey) return;
    // Marking up a picture can keep its id while replacing all its bytes.
    if (before?.file !== file) stored.delete(id);
    held.set(id, { draftKey, file });
    if (!file || file.size > MAX_FILE_BYTES || isChangeOfOtherWindow()) return;
    // Undo brings back what was just taken out.
    marks.removeItem(GONE + id);
    void next(async () => {
      if (held.get(id)?.file !== file) return;
      await storage.put({ key: id, draftKey, attachment, file, keptAt: Date.now() });
      if (held.get(id)?.file === file) stored.add(id);
    });
  };

  const drop = (id: string) => {
    held.delete(id);
    // That window may still have a message on its way with it.
    if (isChangeOfOtherWindow()) return;
    try {
      marks.setItem(GONE + id, "");
    } catch (error) {
      console.error("[composer-draft] could not mark an attachment as gone", error);
    }
    void next(async () => {
      if (held.has(id)) return;
      await storage.remove(id);
      stored.delete(id);
      // The draft can still name an uploaded file after its bytes are gone.
      flushComposerDrafts();
      marks.removeItem(GONE + id);
    });
  };

  /** Sent, or taken out. */
  const dropTheRest = (drafts = useComposerDraftStore.getState().draftsByThreadKey) => {
    for (const [id, { draftKey }] of held)
      if (!isIn(drafts[draftKey], id) && !isDraftLeaving(draftKey) && !draftWith(drafts, id))
        drop(id);
  };

  const show = (
    all: ReadonlyArray<UnsentAttachment>,
    placeOf: (one: UnsentAttachment) => string | undefined,
  ) => {
    const byDraft = new Map<string, Array<ComposerImageAttachment | ComposerFileAttachment>>();
    for (const one of all) {
      const draftKey = placeOf(one);
      if (draftKey === undefined) continue;
      const { key, attachment, file } = one;
      // If the chat moved during this read, follow() still has to save its new home.
      held.set(key, { draftKey: one.draftKey, file });
      stored.add(key);
      byDraft.set(draftKey, [
        ...(byDraft.get(draftKey) ?? []),
        attachment.type === "image"
          ? { ...attachment, file, previewUrl: URL.createObjectURL(file) }
          : { ...attachment, file },
      ]);
    }
    for (const [draftKey, attachments] of byDraft) restoreDraftAttachments(draftKey, attachments);
  };

  /** Another window attached these pictures or files. */
  const read = async (draftKey: string, ids: ReadonlyArray<string>) => {
    const missing = ids.filter((id) => !held.get(id)?.file);
    const found = (await Promise.all(missing.map(storage.read))).filter((one) => one !== undefined);
    const { draftsByThreadKey: drafts } = useComposerDraftStore.getState();
    show(found, ({ key }) => draftWith(drafts, key));
    forgetAwaitedPictures(
      draftKey,
      missing.filter((id) => !found.some(({ key }) => key === id)),
    );
  };

  // Sending, queuing or stashing before this read would take only the words.
  const recover = (draftKey: string, missing: string[]) => {
    if (missing.length > 0)
      void withPendingDraftWork(draftKey, () => next(() => read(draftKey, missing)));
  };

  let before: Drafts = {};
  const follow = ({ draftsByThreadKey: drafts } = useComposerDraftStore.getState()) => {
    if (drafts === before) return;
    for (const [draftKey, draft] of Object.entries(drafts)) {
      const was = before[draftKey];
      if (was?.images !== draft.images)
        for (const { type, id, name, mimeType, sizeBytes, source, file } of draft.images)
          keep(draftKey, { type, id, name, mimeType, sizeBytes, ...(source && { source }) }, file);
      if (was?.files !== draft.files) {
        const missing: string[] = [];
        for (const { file, ...attachment } of draft.files) {
          if (!file && held.get(attachment.id)?.draftKey !== draftKey) missing.push(attachment.id);
          keep(draftKey, attachment, file);
        }
        recover(draftKey, missing);
      }
      if (was?.persistedAttachments !== draft.persistedAttachments) {
        const missing = awaitedPictures(draft).flatMap(({ id }) =>
          held.get(id)?.draftKey === draftKey ? [] : [id],
        );
        for (const id of missing) held.set(id, { draftKey, file: null });
        recover(draftKey, missing);
      }
    }
    before = drafts;
    dropTheRest(drafts);
  };

  const begin = () => {
    // A window may have closed before saving the removal in the draft itself.
    // Clear the chips and upload ids before reading any bytes back.
    const gone = new Set(
      Array.from({ length: marks.length }, (_, index) => marks.key(index)).flatMap((key) =>
        key?.startsWith(GONE) ? [key.slice(GONE.length)] : [],
      ),
    );
    if (gone.size > 0) {
      const { draftsByThreadKey, removeAttachments } = useComposerDraftStore.getState();
      for (const [key, draft] of Object.entries(draftsByThreadKey)) {
        const imageIds = [...draft.images, ...awaitedPictures(draft)]
          .map(({ id }) => id)
          .filter((id) => gone.has(id));
        const fileIds = draft.files.map(({ id }) => id).filter((id) => gone.has(id));
        if (imageIds.length || fileIds.length)
          removeAttachments(parseScopedThreadKey(key) ?? DraftId.make(key), { imageIds, fileIds });
      }
      flushComposerDrafts();
    }
    useComposerDraftStore.subscribe(follow);
    onSentDraftSettled(dropTheRest);
    const opening = useComposerDraftStore.getState().draftsByThreadKey;
    const starting = next(async () => {
      const found: UnsentAttachment[] = [];
      for (const one of await storage.list()) {
        if (marks.getItem(GONE + one.key) === null && !held.get(one.key)?.file) found.push(one);
      }
      const { draftsByThreadKey: drafts } = useComposerDraftStore.getState();
      // A missing name at startup can mean the draft was not saved in time.
      // One that disappeared during the read was cleared, possibly in another window.
      show(
        found.toSorted((left, right) => left.keptAt - right.keptAt),
        ({ key, draftKey }) =>
          draftWith(drafts, key) ?? (draftWith(opening, key) ? undefined : draftKey),
      );
      // Leave later removals to their writer. Undo may already have taken one back.
      for (const id of gone) {
        if (marks.getItem(GONE + id) === null) continue;
        await storage.remove(id);
        marks.removeItem(GONE + id);
      }
    });
    // Track the names immediately. Clear during the first read must also mark
    // these attachments as gone, or they look like the survivors of a crash.
    follow();
    return starting;
  };
  let started: Promise<unknown> | undefined;
  /** Puts back what is kept, and keeps what is added for as long as the window lives. */
  const start = () => (started ??= begin());

  return {
    start,
    /** Whether a picture is safe here, so that its draft need only name it. */
    async isPictureKept(id: string): Promise<boolean> {
      await start();
      await last;
      return stored.has(id);
    },
  };
}

function databaseStorage(): UnsentAttachmentStorage {
  const run = browserStore("t3code:unsent-attachments", "attachments");
  return {
    list: () => run<UnsentAttachment[]>("readonly", (all) => all.getAll()),
    read: (key) => run<UnsentAttachment | undefined>("readonly", (all) => all.get(key)),
    put: (attachment) => run("readwrite", (all) => all.put(attachment)),
    remove: (key) => run("readwrite", (all) => all.delete(key)),
  };
}

const unsent =
  typeof indexedDB === "undefined" || typeof localStorage === "undefined"
    ? { start: async () => {}, isPictureKept: async () => false }
    : makeUnsentAttachments({ storage: databaseStorage(), marks: localStorage });
export const { start: startUnsentAttachments, isPictureKept } = unsent;
